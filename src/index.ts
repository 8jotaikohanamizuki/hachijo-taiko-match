const apiKey = (env.GEMINI_API_KEY || '').trim();
      if (!apiKey) {
        return Response.json({ ok: false, error: 'GEMINI_API_KEY が設定されていません' }, { status: 500 });
      }

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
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
