export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

// 簡易セッション署名用（GOOGLE_CLIENT_SECRETを鍵として利用）
async function signToken(payload: object, secret: string): Promise<string> {
  const data = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  const sigHex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${data}.${sigHex}`;
}

async function verifyToken(token: string | undefined, secret: string): Promise<any | null> {
  if (!token || !token.includes(".")) return null;
  const [data, sigHex] = token.split(".");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const sigBytes = new Uint8Array(sigHex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)));
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(data));
  if (!valid) return null;
  try {
    return JSON.parse(decodeURIComponent(escape(atob(data))));
  } catch {
    return null;
  }
}

function getCookie(req: Request, name: string): string | undefined {
  const cookie = req.headers.get("Cookie");
  if (!cookie) return undefined;
  const match = cookie.match(new RegExp(`(^| )${name}=([^;]+)`));
  return match ? match[2] : undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // プライバシーポリシー（Google OAuth同意画面用）
    if (path === "/privacy") {
      return new Response(
        `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><title>プライバシーポリシー | 八丈太鼓やろうぜ！</title></head><body style="font-family:sans-serif;max-width:700px;margin:40px auto;padding:0 20px;line-height:1.7;"><h1>プライバシーポリシー</h1><p>「八丈太鼓やろうぜ！」（以下、本サービス）は、ユーザーのGoogleアカウント情報（メールアドレス、識別ID）および任意で入力されたプロフィール情報（ニックネーム、地域、バチ・リズム・衣装の好み、性格診断結果等）を、ユーザー認証および打ち手同士のマッチング機能の提供のみを目的として利用します。</p><p>取得した情報はCloudflare D1データベースに安全に保管され、法令に基づく場合を除き第三者へ提供することはありません。</p><p><a href="/">トップページへ戻る</a></p></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    // 1. Googleログイン開始
    if (path === "/api/auth/login") {
      const redirectUri = `${url.origin}/api/auth/callback`;
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "openid email profile");
      authUrl.searchParams.set("prompt", "select_account");
      return Response.redirect(authUrl.toString(), 302);
    }

    // 2. Googleログインコールバック
    if (path === "/api/auth/callback") {
      const code = url.searchParams.get("code");
      if (!code) return new Response("認証コードがありません", { status: 400 });

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: `${url.origin}/api/auth/callback`,
          grant_type: "authorization_code",
        }),
      });
      const tokenData: any = await tokenRes.json();
      if (!tokenData.access_token) {
        return new Response("Google認証に失敗しました: " + JSON.stringify(tokenData), { status: 400 });
      }

      const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const googleUser: any = await userRes.json();

      const sessionToken = await signToken(
        { id: googleUser.sub, email: googleUser.email, name: googleUser.name },
        env.GOOGLE_CLIENT_SECRET
      );

      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": `session=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
        },
      });
    }

    // 3. ログアウト
    if (path === "/api/auth/logout") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": "session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        },
      });
    }

    // 4. 現在のログインユーザー＆登録済みプロフィール取得
    if (path === "/api/me") {
      const session = await verifyToken(getCookie(request, "session"), env.GOOGLE_CLIENT_SECRET);
      if (!session) {
        return Response.json({ loggedIn: false });
      }
      const profile = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
        .bind(session.id)
        .first();
      return Response.json({
        loggedIn: true,
        auth: session,
        profile: profile || null,
      });
    }

    // 5. プロフィール保存・更新（D1）
    if (path === "/api/profile" && request.method === "POST") {
      const session = await verifyToken(getCookie(request, "session"), env.GOOGLE_CLIENT_SECRET);
      if (!session) return Response.json({ error: "ログインが必要です" }, { status: 401 });

      const body: any = await request.json();
      await env.DB.prepare(
        `INSERT INTO users (
          id, email, nickname, region, activity_area, mobility,
          gender_identity, show_gender, purposes, session_target, romance_targets,
          bachi_length, bachi_thickness, bachi_weight, bachi_material,
          rhythms, costumes, costume_other, play_style, diagnosis_type, diagnosis_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          nickname=excluded.nickname,
          region=excluded.region,
          activity_area=excluded.activity_area,
          mobility=excluded.mobility,
          gender_identity=excluded.gender_identity,
          show_gender=excluded.show_gender,
          purposes=excluded.purposes,
          session_target=excluded.session_target,
          romance_targets=excluded.romance_targets,
          bachi_length=excluded.bachi_length,
          bachi_thickness=excluded.bachi_thickness,
          bachi_weight=excluded.bachi_weight,
          bachi_material=excluded.bachi_material,
          rhythms=excluded.rhythms,
          costumes=excluded.costumes,
          costume_other=excluded.costume_other,
          play_style=excluded.play_style,
          diagnosis_type=excluded.diagnosis_type,
          diagnosis_json=excluded.diagnosis_json,
          updated_at=CURRENT_TIMESTAMP`
      )
        .bind(
          session.id,
          session.email,
          body.nickname || session.name || "名無し打ち手",
          body.region || "東京都",
          body.activity_area || "",
          body.mobility || "",
          body.gender_identity || "回答しない",
          body.show_gender ? 1 : 0,
          JSON.stringify(body.purposes || []),
          body.session_target || "こだわらない",
          JSON.stringify(body.romance_targets || []),
          body.bachi_length || "",
          body.bachi_thickness || "",
          body.bachi_weight || "",
          body.bachi_material || "",
          JSON.stringify(body.rhythms || []),
          JSON.stringify(body.costumes || []),
          body.costume_other || "",
          body.play_style || "",
          body.diagnosis_type || "",
          body.diagnosis_json ? JSON.stringify(body.diagnosis_json) : ""
        )
        .run();

      return Response.json({ ok: true });
    }

    // 6. 登録ユーザー一覧取得（マッチング候補）
    if (path === "/api/users" && request.method === "GET") {
      const session = await verifyToken(getCookie(request, "session"), env.GOOGLE_CLIENT_SECRET);
      const { results } = await env.DB.prepare(
        "SELECT id, nickname, region, activity_area, mobility, gender_identity, show_gender, purposes, session_target, romance_targets, bachi_length, bachi_thickness, bachi_weight, bachi_material, rhythms, costumes, costume_other, play_style, diagnosis_type FROM users ORDER BY updated_at DESC LIMIT 50"
      ).all();

      let myLikes: any[] = [];
      if (session) {
        const likesRes = await env.DB.prepare(
          "SELECT to_user_id, like_type FROM likes WHERE from_user_id = ?"
        )
          .bind(session.id)
          .all();
        myLikes = likesRes.results || [];
      }

      return Response.json({ users: results || [], myLikes });
    }

    // 7. いいね！（セッション希望 / パートナー希望）送信＆相互マッチ判定
    if (path === "/api/like" && request.method === "POST") {
      const session = await verifyToken(getCookie(request, "session"), env.GOOGLE_CLIENT_SECRET);
      if (!session) return Response.json({ error: "ログインが必要です" }, { status: 401 });

      const { to_user_id, like_type } = (await request.json()) as any;
      if (!to_user_id || !like_type) {
        return Response.json({ error: "パラメータ不足です" }, { status: 400 });
      }

      await env.DB.prepare(
        "INSERT OR IGNORE INTO likes (from_user_id, to_user_id, like_type) VALUES (?, ?, ?)"
      )
        .bind(session.id, to_user_id, like_type)
        .run();

      // 相手からも同じタイプでいいねが来ているか確認
      const mutual = await env.DB.prepare(
        "SELECT id FROM likes WHERE from_user_id = ? AND to_user_id = ? AND like_type = ?"
      )
        .bind(to_user_id, session.id, like_type)
        .first();

      let matchedEmail = null;
      if (mutual) {
        const targetUser: any = await env.DB.prepare("SELECT email FROM users WHERE id = ?")
          .bind(to_user_id)
          .first();
        matchedEmail = targetUser?.email || null;
      }

      return Response.json({ ok: true, matched: !!mutual, matchedEmail });
    }

    // 8. 本物のGemini APIを使ったAI性格診断＆相性アドバイス
    if (path === "/api/diagnose" && request.method === "POST") {
      const body: any = await request.json();
      const prompt = `あなたは八丈太鼓（下拍子と上拍子の掛け合い、自由な即興ソロ、黄八丈などの衣装文化を持つ伝統太鼓）の熟練師範であり、心理学にも精通したマッチングアドバイザーです。
以下の打ち手プロフィールをもとに、この人の「八丈太鼓打ち手タイプ」を診断し、JSON形式のみで出力してください。

【プロフィール】
- ニックネーム: ${body.nickname || "打ち手"}
- 活動地域・フットワーク: ${body.region || ""} / ${body.activity_area || ""}（${body.mobility || ""}）
- マイバチ仕様: 長さ ${body.bachi_length || "未定"} / 太さ ${body.bachi_thickness || "未定"} / 重さ ${body.bachi_weight || "未定"} / 材質 ${body.bachi_material || "未定"}
- 好きなリズム: ${(body.rhythms || []).join("、") || "全般"}
- 好きな衣装: ${(body.costumes || []).join("、")} ${body.costume_other || ""}
- プレイスタイル・自由記述: ${body.play_style || "特になし"}

【出力JSONフォーマット（厳守・マークダウン記号不要）】
{
  "type_name": "例：疾風怒濤のユウキチ・アタッカー型",
  "catchphrase": "25文字以内の熱いキャッチコピー",
  "analysis": "バチの選び方や好みのリズム、プレイスタイルから読み解く性格と太鼓の打ち方の分析（150文字程度）",
  "best_partner": "相性抜群のパートナー像（どんな下拍子・上拍子と組むと最高に楽しいか、100文字程度）"
}`;

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
        }
      );

      const geminiData: any = await geminiRes.json();
      try {
        const text = geminiData.candidates[0].content.parts[0].text;
        const parsed = JSON.parse(text);
        return Response.json({ ok: true, result: parsed });
      } catch (e) {
        return Response.json(
          { error: "AI診断の生成に失敗しました", detail: geminiData },
          { status: 500 }
        );
      }
    }

    // 静的ファイル（public/index.htmlなど）を返す
    return env.ASSETS.fetch(request);
  },
};
