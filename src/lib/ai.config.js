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
 */
export function getChatModel({ temperature = 0.3 } = {}) {
  return new ChatGoogleGenerativeAI({
    model: process.env.GEMINI_MODEL || GEMINI_MODEL,
    apiKey: getGeminiApiKey(),
    temperature,
  });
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
