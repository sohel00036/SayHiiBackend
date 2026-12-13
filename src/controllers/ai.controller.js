import { runAgent } from "../lib/agent.service.js";
import { summarizeConversation, extractTasks, generateReplyDrafts, answerQuestion } from "../lib/copilot.service.js";
import { resolveConversation, ConversationAccessError } from "../lib/context.service.js";
import {
  checkAndIncrementAiQuota,
  refundAiQuota,
  getAiQuotaStatus,
  toClientQuota,
} from "../middleware/aiQuota.middleware.js";
import Task from "../models/task.model.js";

/**
 * Shared wrapper for every AI endpoint:
 * resolves the conversation, enforces the daily quota, refunds it if the AI call fails,
 * and attaches the remaining quota to the response so the UI can show it.
 */
async function runAiAction(req, res, label, action) {
  const userId = req.user._id;
  let quotaCheck = null;
  try {
    // Accept the legacy `targetUserId` field too, so older clients keep working.
    const contactId = req.body.contactId || req.body.targetUserId || null;
    const groupId = req.body.groupId || null;
    const conversation = await resolveConversation({ userId, contactId, groupId });

    quotaCheck = await checkAndIncrementAiQuota(userId);
    if (!quotaCheck.allowed) {
      return res.status(429).json({ message: quotaCheck.message, quota: toClientQuota(quotaCheck) });
    }

    const result = await action({
      userId: userId.toString(),
      userName: req.user.fullName,
      conversation,
    });

    return res.status(200).json({ ...result, quota: toClientQuota(quotaCheck) });
  } catch (error) {
    if (error instanceof ConversationAccessError) {
      return res.status(error.status).json({ message: error.message });
    }
    console.error(`Error in AI ${label}:`, error);
    if (quotaCheck?.allowed) await refundAiQuota(userId);
    return res.status(500).json({ message: `The AI couldn't finish ${label}. Please try again (this didn't use your quota).` });
  }
}

const requireText = (value, res, message) => {
  if (!value || typeof value !== "string" || !value.trim()) {
    res.status(400).json({ message });
    return false;
  }
  return true;
};

/**
 * POST /api/ai/ask  { query, contactId?, groupId? }
 * Answers a question about one conversation, or about all chats when no conversation is given.
 */
export const askAIAboutChats = async (req, res) => {
  const { query } = req.body;
  if (!requireText(query, res, "Please type a question.")) return;
  return runAiAction(req, res, "the search", async ({ userId, userName, conversation }) => {
    const result = await answerQuestion({ userId, userName, conversation, question: query.trim() });
    return { ...result, scope: conversation ? "conversation" : "all" };
  });
};

/**
 * POST /api/ai/agent  { query, contactId?, groupId? }
 * Free-form instruction; the agent decides which skills to run.
 */
export const agentChat = async (req, res) => {
  const query = req.body.query || req.body.instruction;
  if (!requireText(query, res, "Please type an instruction.")) return;
  return runAiAction(req, res, "that request", ({ userId, userName, conversation }) =>
    runAgent({ userId, userName, query: query.trim(), activeConversation: conversation })
  );
};

/**
 * POST /api/ai/drafts  { contactId | groupId, mode: "suggest" | "improve", text?, instruction? }
 * Returns 3 reply options, or 3 rewrites of the user's own text.
 */
export const getReplyDrafts = async (req, res) => {
  const { mode = "suggest", text = "", instruction = "" } = req.body;
  if (!req.body.contactId && !req.body.groupId) {
    return res.status(400).json({ message: "Open a chat to get reply suggestions." });
  }
  if (mode === "improve" && !requireText(text, res, "Type a message first, then tap improve.")) return;
  return runAiAction(req, res, "the reply suggestions", ({ userId, userName, conversation }) =>
    generateReplyDrafts({ userId, userName, conversation, mode, text, instruction })
  );
};

/**
 * POST /api/ai/summary  { contactId | groupId, sinceDays?, focus? }
 */
export const getConversationSummary = async (req, res) => {
  if (!req.body.contactId && !req.body.groupId) {
    return res.status(400).json({ message: "Open a chat to summarize it." });
  }
  const { sinceDays = null, focus = "" } = req.body;
  return runAiAction(req, res, "the summary", ({ userId, userName, conversation }) =>
    summarizeConversation({ userId, userName, conversation, sinceDays, focus })
  );
};

/**
 * POST /api/ai/tasks/extract  { contactId | groupId }
 */
export const extractConversationTasks = async (req, res) => {
  if (!req.body.contactId && !req.body.groupId) {
    return res.status(400).json({ message: "Open a chat to find its tasks." });
  }
  return runAiAction(req, res, "task extraction", ({ userId, userName, conversation }) =>
    extractTasks({ userId, userName, conversation })
  );
};

/**
 * GET /api/ai/quota
 */
export const getQuota = async (req, res) => {
  try {
    const quota = await getAiQuotaStatus(req.user._id);
    return res.status(200).json(quota);
  } catch (error) {
    console.error("Error in getQuota controller:", error);
    return res.status(500).json({ message: "Failed to load AI quota." });
  }
};

/**
 * GET /api/ai/tasks  (optional ?conversationId=)
 */
export const getTasks = async (req, res) => {
  try {
    const filter = { userId: req.user._id };
    if (req.query.conversationId) filter.conversationId = req.query.conversationId;
    const tasks = await Task.find(filter).sort({ completed: 1, createdAt: -1 });
    return res.status(200).json(tasks);
  } catch (error) {
    console.error("Error in getTasks controller:", error);
    return res.status(500).json({ message: "Failed to fetch tasks." });
  }
};

/**
 * Toggle a task's completion status.
 */
export const toggleTask = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user._id;

    const task = await Task.findOne({ _id: id, userId });
    if (!task) {
      return res.status(404).json({ message: "Task not found." });
    }

    task.completed = !task.completed;
    task.isCompleted = task.completed;
    await task.save();

    return res.status(200).json(task);
  } catch (error) {
    console.error("Error in toggleTask controller:", error);
    return res.status(500).json({ message: "Failed to update task." });
  }
};

/**
 * Delete a task.
 */
export const deleteTask = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user._id;

    const task = await Task.findOneAndDelete({ _id: id, userId });
    if (!task) {
      return res.status(404).json({ message: "Task not found." });
    }

    return res.status(200).json({ message: "Task deleted." });
  } catch (error) {
    console.error("Error in deleteTask controller:", error);
    return res.status(500).json({ message: "Failed to delete task." });
  }
};
