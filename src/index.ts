import { Hono } from 'hono';

type Bindings = {
  ASSETS: { fetch: typeof fetch };
  GEMINI_API_KEY: string;
};

const app = new Hono<{ Bindings: Bindings }>();

// 動作確認用のAPI
app.get('/api/health', (c) => {
  return c.json({ status: 'ok', message: '八丈太鼓やろうぜ！サーバー稼働中' });
});

// Gemini APIを使って性格診断を実行する窓口
app.post('/api/diagnose', async (c) => {
  const apiKey = c.env.GEMINI_API_KEY;
  if (!apiKey) {
    return c.json({ error: 'GEMINI_API_KEYが設定されていません' }, 500);
  }

  const body = await c.req.json();
  const prompt = `あなたは八丈太鼓の達人かつ恋愛・セッション相性アドバイザーです。
以下のユーザーのプロフィールと診断回答から、八丈太鼓のプレイスタイルと人間性・恋愛傾向を診断し、JSON形式のみで返してください。

【プロフィール・回答】
${JSON.stringify(body)}

【出力JSONフォーマット】
{
  "type_name": "キャッチーなタイプ名（例：鉄壁の土台・ゆうきち職人）",
  "catchphrase": "一言キャッチコピー",
  "play_analysis": "演奏スタイルの分析（100文字程度）",
  "romance_tendency": "恋愛・人間関係の傾向（100文字程度）",
  "ideal_partner": "相性の良い相手の特徴（80文字程度）"
}`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    }
  );

  const data: any = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return c.json(JSON.parse(text));
});

// それ以外のアクセスはすべて public/index.html などの画面を返す
app.get('*', (c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});

export default app;
