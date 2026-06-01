require("dotenv").config();

const express = require("express");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const MAX_INPUT_CHARS = 1500;
const MAX_OUTPUT_TOKENS = 500;

// Lite 系列 Token 消耗最低，較不易觸發免費額度上限
const MODEL_CANDIDATES = [
  process.env.GEMINI_MODEL,
  "gemini-2.0-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
].filter(Boolean);

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

function truncateNovelBody(text, maxChars = MAX_INPUT_CHARS) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false, originalLength: trimmed.length };
  }
  return {
    text: trimmed.slice(-maxChars),
    truncated: true,
    originalLength: trimmed.length,
  };
}

function buildSystemInstruction(settings) {
  const enabled = (settings || []).filter(
    (s) => s.enabled && (s.title?.trim() || s.content?.trim())
  );

  let instruction =
    "你是一位專業的小說家助手。請根據使用者提供的設定與既有正文，自然、流暢地續寫故事。\n" +
    "要求：\n" +
    "- 保持與原文一致的敘事視角、語氣與節奏\n" +
    "- 不要重複原文已有內容\n" +
    "- 只輸出續寫正文，不要加標題、說明或 meta 評論\n" +
    "- 使用繁體中文";

  if (enabled.length > 0) {
    instruction += "\n\n【寫作設定卡】\n";
    enabled.forEach((card, index) => {
      const title = card.title?.trim() || `設定 ${index + 1}`;
      const content = card.content?.trim() || "（無內容）";
      instruction += `\n--- ${title} ---\n${content}\n`;
    });
    instruction += "\n續寫時必須遵守以上設定。";
  }

  return instruction;
}

function buildUserContent(novelBody, wasTruncated) {
  const prefix = wasTruncated
    ? "以下是小說正文「最近段落」（前文已省略），請接續續寫約 300～400 字：\n\n"
    : "以下是目前的小說正文，請接續續寫約 300～400 字：\n\n";
  return prefix + novelBody;
}

function isModelNotFoundError(err) {
  const message = String(err?.message || err || "").toLowerCase();
  return (
    message.includes("not found") ||
    message.includes("404") ||
    message.includes("is not supported")
  );
}

async function generateContinuation(novelBody, settings) {
  const systemInstruction = buildSystemInstruction(settings);
  const contents = buildUserContent(novelBody.text, novelBody.truncated);
  const config = {
    systemInstruction,
    temperature: 0.85,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  };

  let lastError = null;

  for (const model of MODEL_CANDIDATES) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config,
      });

      const content = response.text?.trim();
      if (!content) {
        throw new Error("AI 未回傳有效內容");
      }

      const meta = response.usageMetadata;
      const usage = meta
        ? {
            prompt_tokens: meta.promptTokenCount ?? 0,
            completion_tokens: meta.candidatesTokenCount ?? 0,
            total_tokens: meta.totalTokenCount ?? 0,
          }
        : null;

      return { content, model, usage };
    } catch (err) {
      lastError = err;
      if (isModelNotFoundError(err)) {
        console.warn(`模型 ${model} 不可用，嘗試下一個…`);
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error("沒有可用的 Gemini 模型");
}

app.post("/api/continue", async (req, res) => {
  try {
    if (!ai) {
      return res.status(500).json({
        error:
          "伺服器未設定 GEMINI_API_KEY，請在 .env 檔案中填入 Google AI Studio 的 API Key。",
      });
    }

    const { novelBody, currentContent, settings } = req.body;
    const rawContent = novelBody ?? currentContent;

    if (!rawContent || !rawContent.trim()) {
      return res.status(400).json({ error: "請先輸入小說正文再請求續寫。" });
    }

    const truncated = truncateNovelBody(rawContent);
    if (truncated.truncated) {
      console.log(
        `正文已截斷：${truncated.originalLength} 字 → 最後 ${MAX_INPUT_CHARS} 字`
      );
    }

    const result = await generateContinuation(truncated, settings);

    res.json({
      content: result.content,
      model: result.model,
      usage: result.usage,
      inputTruncated: truncated.truncated,
      inputCharCount: truncated.text.length,
    });
  } catch (err) {
    console.error("續寫請求失敗：", err);
    const message =
      err.message || "伺服器處理請求時發生錯誤，請稍後再試。";
    res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`AI 小說寫作平台已啟動：http://localhost:${PORT}`);
  console.log(`Gemini 模型候選：${MODEL_CANDIDATES.join(" → ")}`);
  console.log(
    `Token 優化：輸入最多 ${MAX_INPUT_CHARS} 字 · 輸出最多 ${MAX_OUTPUT_TOKENS} tokens`
  );
  if (!GEMINI_API_KEY) {
    console.warn("警告：未偵測到 GEMINI_API_KEY，請在 .env 中設定。");
  }
});
