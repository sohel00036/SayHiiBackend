import { ChatGoogleGenerativeAI } from "@langchain/google-genai";

/**
 * Central AI configuration for SayHii.
 * Every LLM call in the backend gets its model from here, so the model can be
 * swapped with one optional env var (GEMINI_MODEL) without touching code.
 */

export const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

export function getGeminiApiKey() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing from environment variables.");
  }
  return apiKey;
}

/**
 * Returns a LangChain chat model. Lower temperature for analytical skills
 * (summaries, task extraction, routing), higher for creative ones (drafts).
 *
 * `fast: true` keeps the model's "thinking" step small for quick decisions that don't
 * need it (routing, reviewing, triage, style memory).
 * Retries are capped so a Gemini outage fails in seconds instead of hanging.
 */
export function getChatModel({ temperature = 0.3, fast = false } = {}) {
  const model = process.env.GEMINI_MODEL || GEMINI_MODEL;
  // Thinking budgets only apply to the 2.5 Flash family.
  const canLimitThinking = /2\.5-flash/.test(model);
  return new ChatGoogleGenerativeAI({
    model,
    apiKey: getGeminiApiKey(),
    temperature,
    maxRetries: 2,
    ...(fast && canLimitThinking ? FAST_SETTINGS : {}),
  });
}

/**
 * Why not a budget of 0: the LangChain client silently drops `thinkingBudget: 0` for
 * "gemini-2.5-flash", and with no budget the model sometimes thinks until it runs out of
 * tokens (the planner hung on "catch me up" 4 times out of 5). A small explicit budget
 * stopped that (5/5 in about 0.7s). The output cap makes any runaway fail in seconds.
 */
const FAST_SETTINGS = { thinkingConfig: { thinkingBudget: 128 }, maxOutputTokens: 2048 };

/** Upper bound for one model call, retries included, so a hung request fails instead of stalling a run. */
export const AI_CALL_TIMEOUT_MS = 60_000;

/** A chat model whose output is parsed into `schema`, with the call timeout applied. */
export function getStructuredModel(schema, name, options = {}) {
  return getChatModel(options).withStructuredOutput(schema, { name }).withConfig({ timeout: AI_CALL_TIMEOUT_MS });
}

/**
 * Gemini can return message content either as a string or as an array of parts
 * ([{ type: "text", text: "..." }, ...]). This always gives back plain text.
 */
export function contentToText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("")
      .trim();
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}
