import { GoogleGenAI } from "@google/genai";
import mongoose from "mongoose";
import Message from "../models/message.model.js";
import Group from "../models/group.model.js";
import { BOT_USER_ID } from "./constants.js";
import { getGeminiApiKey, GEMINI_MODEL } from "./ai.config.js";

/**
 * Low-level AI service for SayHii.
 *  - SayHii AI bot replies (streaming)
 *  - Gemini embeddings (gemini-embedding-001, 768 dim)
 *  - Semantic message search across all of a user's chats
 */

const BOT_SYSTEM_INSTRUCTION = `You are SayHii AI, a friendly, helpful, and concise AI assistant embedded inside the SayHii real-time messaging application.
Respond in clear, conversational markdown. Keep replies helpful and well-formatted.`;

function getAIClient() {
  return new GoogleGenAI({ apiKey: getGeminiApiKey() });
}

const modelName = () => process.env.GEMINI_MODEL || GEMINI_MODEL;

/**
 * Formats database conversation history into Gemini API contents structure.
 */
export function formatConversationForGemini(conversationHistory = [], newUserMessage = "", botUserId = "") {
  const contents = [];

  for (const msg of conversationHistory) {
    if (!msg.text) continue;
    const isBot = msg.senderId.toString() === botUserId.toString();
    contents.push({
      role: isBot ? "model" : "user",
      parts: [{ text: msg.text }],
    });
  }

  if (newUserMessage) {
    contents.push({
      role: "user",
      parts: [{ text: newUserMessage }],
    });
  }

  return contents;
}

/**
 * Generates a streaming AI reply from Gemini API.
 */
export async function generateAIReplyStream(conversationHistory = [], newUserMessage = "", botUserId = "", onChunk = null) {
  try {
    const ai = getAIClient();
    const contents = formatConversationForGemini(conversationHistory, newUserMessage, botUserId);

    const responseStream = await ai.models.generateContentStream({
      model: modelName(),
      contents,
      config: {
        systemInstruction: BOT_SYSTEM_INSTRUCTION,
      },
    });

    let fullReplyText = "";
    for await (const chunk of responseStream) {
      const chunkText = chunk.text || "";
      fullReplyText += chunkText;
      if (onChunk && chunkText) {
        onChunk(chunkText, fullReplyText);
      }
    }

    return fullReplyText || "I'm sorry, I couldn't process your request.";
  } catch (error) {
    console.error("Error in generateAIReplyStream:", error.message);
    throw error;
  }
}

/**
 * Generates vector embeddings for a given text string using Gemini gemini-embedding-001 (768 dimensions).
 * @param {string} text - Message or query text to embed
 * @returns {Promise<number[]>} Array of 768 floating point numbers
 */
export async function generateEmbedding(text) {
  if (!text || typeof text !== "string" || !text.trim()) {
    return null;
  }
  try {
    const ai = getAIClient();
    const response = await ai.models.embedContent({
      model: "gemini-embedding-001",
      contents: text,
      config: {
        outputDimensionality: 768,
      },
    });
    return response.embeddings?.[0]?.values || response.embedding?.values || null;
  } catch (error) {
    console.error("Error in generateEmbedding:", error.message);
    throw error;
  }
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const SENDER_RECEIVER_LOOKUP = [
  { $lookup: { from: "users", localField: "senderId", foreignField: "_id", as: "sender" } },
  { $unwind: { path: "$sender", preserveNullAndEmptyArrays: true } },
  { $lookup: { from: "users", localField: "receiverId", foreignField: "_id", as: "receiver" } },
  { $unwind: { path: "$receiver", preserveNullAndEmptyArrays: true } },
  { $lookup: { from: "groups", localField: "groupId", foreignField: "_id", as: "group" } },
  { $unwind: { path: "$group", preserveNullAndEmptyArrays: true } },
  {
    $project: {
      _id: 1,
      text: 1,
      image: 1,
      senderId: 1,
      receiverId: 1,
      groupId: 1,
      createdAt: 1,
      score: 1,
      "sender.fullName": 1,
      "sender.profilePic": 1,
      "receiver.fullName": 1,
      "group.name": 1,
    },
  },
];

/**
 * Semantic search across every chat the user can see (DMs + groups they belong to),
 * excluding conversations with the AI bot.
 *
 * Strategy (most to least preferred):
 *  0. If the user's whole history is small (readAllUnder), return all of it: reading beats ranking
 *  1. Atlas $vectorSearch on "vector_index" (fast, needs the Atlas index; see scripts/createVectorIndex.js)
 *  2. In-app cosine similarity over stored embeddings (works without any Atlas index)
 *  3. Most recent messages (only when no embeddings exist at all)
 *
 * @returns {Promise<{ messages: Array, retrieval: "full" | "atlas-vector" | "local-vector" | "recent" }>}
 */
export async function searchMessages({ userId, query, limit = 12, readAllUnder = 0 }) {
  const userObjId = new mongoose.Types.ObjectId(userId.toString());
  const botObjId = new mongoose.Types.ObjectId(BOT_USER_ID);
  const groupIds = (await Group.find({ members: userObjId }).select("_id").lean()).map((g) => g._id);

  const scopeFilter = {
    $or: [
      { senderId: userObjId, receiverId: { $ne: botObjId } },
      { receiverId: userObjId, senderId: { $ne: botObjId } },
      ...(groupIds.length ? [{ groupId: { $in: groupIds } }] : []),
    ],
  };

  // 0. Small history: the model can read every message, so nothing relevant gets ranked out
  if (readAllUnder > 0) {
    const textFilter = { ...scopeFilter, text: { $exists: true, $ne: "" } };
    const total = await Message.countDocuments(textFilter, { limit: readAllUnder + 1 });
    if (total <= readAllUnder) {
      const all = await Message.aggregate([{ $match: textFilter }, { $sort: { createdAt: -1 } }, ...SENDER_RECEIVER_LOOKUP]);
      return { messages: all, retrieval: "full" };
    }
  }

  const queryVector = await generateEmbedding(query);

  // 1. Atlas vector search
  if (queryVector?.length) {
    try {
      const results = await Message.aggregate([
        {
          $vectorSearch: {
            index: "vector_index",
            path: "embedding",
            queryVector,
            numCandidates: 150,
            limit,
            filter: scopeFilter,
          },
        },
        { $addFields: { score: { $meta: "vectorSearchScore" } } },
        ...SENDER_RECEIVER_LOOKUP,
      ]);
      if (results.length > 0) return { messages: results, retrieval: "atlas-vector" };
    } catch (error) {
      console.warn("Atlas vector search unavailable, using in-app similarity:", error.message);
    }

    // 2. In-app cosine similarity over the user's most recent embedded messages
    const candidates = (
      await Message.find({ ...scopeFilter, embedding: { $exists: true } })
        .select({ _id: 1, embedding: 1 })
        .sort({ createdAt: -1 })
        .limit(1000)
        .lean()
    ).filter((m) => Array.isArray(m.embedding) && m.embedding.length > 0);

    if (candidates.length > 0) {
      const top = candidates
        .map((m) => ({ _id: m._id, score: cosineSimilarity(queryVector, m.embedding) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      const scoreById = new Map(top.map((t) => [t._id.toString(), t.score]));
      const docs = await Message.aggregate([
        { $match: { _id: { $in: top.map((t) => t._id) } } },
        ...SENDER_RECEIVER_LOOKUP,
      ]);
      docs.forEach((d) => (d.score = scoreById.get(d._id.toString()) || 0));
      docs.sort((a, b) => b.score - a.score);
      return { messages: docs, retrieval: "local-vector" };
    }
  }

  // 3. Recent messages
  const recent = await Message.aggregate([
    { $match: { ...scopeFilter, text: { $exists: true, $ne: "" } } },
    { $sort: { createdAt: -1 } },
    { $limit: limit },
    ...SENDER_RECEIVER_LOOKUP,
  ]);
  return { messages: recent, retrieval: "recent" };
}

/**
 * Small-to-big retrieval. A single search hit ("5:30 is brutal, what should I bring?") often only
 * makes sense next to the messages around it ("Saturday trek is ON"), so this adds up to `before`
 * and `after` neighbours of each hit from the same conversation. Best hits are expanded first and
 * the result is capped at `maxTotal` messages. Hits keep their order; neighbours are appended.
 */
export async function expandWithNeighbors({ userId, messages, before = 2, after = 1, maxTotal = 36 }) {
  if (!messages.length || messages.length >= maxTotal) return messages;
  const me = new mongoose.Types.ObjectId(userId.toString());
  const seen = new Set(messages.map((m) => m._id.toString()));

  const sameConversation = (m) => {
    if (m.groupId) return { groupId: m.groupId };
    const other = m.senderId?.toString() === me.toString() ? m.receiverId : m.senderId;
    if (!other) return null;
    return {
      groupId: null, // matches DMs whether groupId is null or missing
      $or: [
        { senderId: me, receiverId: other },
        { senderId: other, receiverId: me },
      ],
    };
  };

  const perHit = await Promise.all(
    messages.map(async (m) => {
      const filter = sameConversation(m);
      if (!filter) return [];
      const [prev, next] = await Promise.all([
        Message.find({ ...filter, createdAt: { $lt: m.createdAt } }).sort({ createdAt: -1 }).limit(before).select("_id").lean(),
        Message.find({ ...filter, createdAt: { $gt: m.createdAt } }).sort({ createdAt: 1 }).limit(after).select("_id").lean(),
      ]);
      return [...prev, ...next].map((d) => d._id);
    })
  );

  const extraIds = [];
  for (const id of perHit.flat()) {
    const key = id.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    extraIds.push(id);
    if (messages.length + extraIds.length >= maxTotal) break;
  }
  if (!extraIds.length) return messages;

  const neighbours = await Message.aggregate([{ $match: { _id: { $in: extraIds } } }, ...SENDER_RECEIVER_LOOKUP]);
  return [...messages, ...neighbours.map((d) => ({ ...d, neighbour: true }))];
}
