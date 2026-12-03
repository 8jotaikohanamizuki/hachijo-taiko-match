export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Google OAuth ログイン開始
    if (path === '/api/auth/login') {
      const clientId = (env.GOOGLE_CLIENT_ID || '').trim();
      const redirectUri = `${url.origin}/api/auth/callback`;
      const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      googleAuthUrl.searchParams.set('client_id', clientId);
      googleAuthUrl.searchParams.set('redirect_uri', redirectUri);
      googleAuthUrl.searchParams.set('response_type', 'code');
      googleAuthUrl.searchParams.set('scope', 'openid email profile');
      googleAuthUrl.searchParams.set('prompt', 'select_account');
      return Response.redirect(googleAuthUrl.toString(), 302);
    }

    // 2. Google OAuth コールバック
    if (path === '/api/auth/callback') {
      const code = url.searchParams.get('code');
      if (!code) return new Response('No code', { status: 400 });

      const clientId = (env.GOOGLE_CLIENT_ID || '').trim();
      const clientSecret = (env.GOOGLE_CLIENT_SECRET || '').trim();
      const redirectUri = `${url.origin}/api/auth/callback`;

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        return new Response('Token error: ' + JSON.stringify(tokenData), { status: 400 });
      }

      const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const userInfo = await userRes.json();

      const sessionPayload = btoa(encodeURIComponent(JSON.stringify({
        id: userInfo.id,
        email: userInfo.email,
        name: userInfo.name,
      })));

      return new Response(null, {
        status: 302,
        headers: {
          Location: '/',
          'Set-Cookie': `session=${sessionPayload}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
        },
      });
    }

    // 3. ログアウト
    if (path === '/api/auth/logout') {
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/',
          'Set-Cookie': 'session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
        },
      });
    }

    // セッション取得ヘルパー
    const getAuthUser = () => {
      const cookie = request.headers.get('Cookie') || '';
      const match = cookie.match(/session=([^;]+)/);
      if (!match) return null;
      try {
        return JSON.parse(decodeURIComponent(atob(match[1])));
      } catch {
        return null;
      }
    };

    // 4. 自分のログイン状態＆プロフィール取得
    if (path === '/api/me') {
      const auth = getAuthUser();
      if (!auth) return Response.json({ loggedIn: false });

      const profile = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
        .bind(auth.id)
        .first();

      return Response.json({ loggedIn: true, auth, profile: profile || null });
    }

    // 5. プロフィール保存（dominant_hand 対応）
    if (path === '/api/profile' && request.method === 'POST') {
      const auth = getAuthUser();
      if (!auth) return Response.json({ error: 'Unauthorized' }, { status: 401 });

      const body = await request.json();

      await env.DB.prepare(`
        INSERT INTO users (
          id, email, nickname, region, activity_area, mobility,
          gender_identity, show_gender, purposes, session_target, romance_targets,
          dominant_hand, bachi_length, bachi_thickness, bachi_weight, bachi_material,
          rhythms, costumes, costume_other, play_style,
          diagnosis_type, diagnosis_json, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, datetime('now')
        )
        ON CONFLICT(id) DO UPDATE SET
          email = excluded.email,
          nickname = excluded.nickname,
          region = excluded.region,
          activity_area = excluded.activity_area,
          mobility = excluded.mobility,
          gender_identity = excluded.gender_identity,
          show_gender = excluded.show_gender,
          purposes = excluded.purposes,
          session_target = excluded.session_target,
          romance_targets = excluded.romance_targets,
          dominant_hand = excluded.dominant_hand,
          bachi_length = excluded.bachi_length,
          bachi_thickness = excluded.bachi_thickness,
          bachi_weight = excluded.bachi_weight,
          bachi_material = excluded.bachi_material,
          rhythms = excluded.rhythms,
          costumes = excluded.costumes,
          costume_other = excluded.costume_other,
          play_style = excluded.play_style,
          diagnosis_type = excluded.diagnosis_type,
          diagnosis_json = excluded.diagnosis_json,
          updated_at = datetime('now')
      `).bind(
        auth.id,
        auth.email,
        body.nickname || auth.name,
        body.region || '',
        body.activity_area || '',
        body.mobility || '',
        body.gender_identity || '回答しない',
        body.show_gender ? 1 : 0,
        JSON.stringify(body.purposes || []),
        body.session_target || '',
        JSON.stringify(body.romance_targets || []),
        body.dominant_hand || '右利き',
        body.bachi_length || '',
        body.bachi_thickness || '',
        body.bachi_weight || '',
        body.bachi_material || '',
        JSON.stringify(body.rhythms || []),
        JSON.stringify(body.costumes || []),
        body.costume_other || '',
        body.play_style || '',
        body.diagnosis_type || '',
        body.diagnosis_json ? JSON.stringify(body.diagnosis_json) : ''
      ).run();

      return Response.json({ ok: true });
    }

    // 6. 打ち手一覧取得
    if (path === '/api/users') {
      const auth = getAuthUser();
      const { results: users } = await env.DB.prepare(`
        SELECT id, nickname, region, activity_area, mobility,
               gender_identity, show_gender, purposes, session_target, romance_targets,
               dominant_hand, bachi_length, bachi_thickness, bachi_weight, bachi_material,
               rhythms, costumes, costume_other, play_style, diagnosis_type
        FROM users
        ORDER BY updated_at DESC
      `).all();

      let myLikes = [];
      if (auth) {
        const { results } = await env.DB.prepare(
          'SELECT to_user_id, like_type FROM likes WHERE from_user_id = ?'
        ).bind(auth.id).all();
        myLikes = results || [];
      }

      return Response.json({ users: users || [], myLikes });
    }

    // 7. いいね！（叩こう！・気になる！）送信
    if (path === '/api/like' && request.method === 'POST') {
      const auth = getAuthUser();
      if (!auth) return Response.json({ error: 'Unauthorized' }, { status: 401 });

      const { to_user_id, like_type } = await request.json();
      await env.DB.prepare(
        'INSERT OR IGNORE INTO likes (from_user_id, to_user_id, like_type) VALUES (?, ?, ?)'
      ).bind(auth.id, to_user_id, like_type).run();

      const reverse = await env.DB.prepare(
        'SELECT 1 FROM likes WHERE from_user_id = ? AND to_user_id = ? AND like_type = ?'
      ).bind(to_user_id, auth.id, like_type).first();

      if (reverse) {
        const target = await env.DB.prepare('SELECT email FROM users WHERE id = ?')
          .bind(to_user_id)
          .first();
        return Response.json({ ok: true, matched: true, matchedEmail: target?.email || '' });
      }

      return Response.json({ ok: true, matched: false });
    }

    // 8. Gemini AI 打ち手性格診断
    if (path === '/api/diagnose' && request.method === 'POST') {
      const auth = getAuthUser();
      if (!auth) return Response.json({ ok: false, error: 'ログインが必要です' }, { status: 401 });

      const apiKey = (env.GEMINI_API_KEY || '').trim();
      if (!apiKey) {
        return Response.json({ ok: false, error: 'GEMINI_API_KEY が設定されていません' }, { status: 500 });
      }

      const body = await request.json();
      const prompt = `あなたは八丈太鼓の熟練師範です。以下の打ち手プロフィールをもとに、ユーモアと熱意を込めて打ち手タイプを診断し、必ずJSON形式のみで返答してください。

【プロフィール】
- ニックネーム: ${body.nickname}
- 利き手: ${body.dominant_hand}
- バチ仕様: 材質=${body.bachi_material}, 長さ=${body.bachi_length}, 太さ=${body.bachi_thickness}, 重さ=${body.bachi_weight}
- 好きなリズム・パート: ${(body.rhythms || []).join('、')}
- 好きな衣装: ${(body.costumes || []).join('、')} ${body.costume_other || ''}
- プレイスタイル: ${body.play_style}

【出力JSON形式（マークダウン記号なし、純粋なJSONのみ）】
{
  "type_name": "〇〇型の打ち手（例：黒潮の重戦車・下拍子守護神）",
  "catchphrase": "25文字以内のキャッチコピー",
  "analysis": "120文字程度の性格・プレイスタイル分析",
  "best_partner": "相性最高のパートナー像（60文字程度）"
}`;

      const model = (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' },
          }),
        }
      );

      const geminiData = await geminiRes.json();
      if (!geminiRes.ok) {
        return Response.json({
          ok: false,
          error: geminiData?.error?.message || `Gemini API エラー (HTTP ${geminiRes.status})`,
        }, { status: 500 });
      }

      const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        return Response.json({ ok: false, error: 'AI応答を取得できませんでした' }, { status: 500 });
      }

      try {
        return Response.json({ ok: true, result: JSON.parse(rawText) });
      } catch {
        return Response.json({ ok: false, error: 'AI応答のJSON解析に失敗しました' }, { status: 500 });
      }
    }

    // 静的アセット（public/index.html 等）の配信
    return env.ASSETS.fetch(request);
  },
};
