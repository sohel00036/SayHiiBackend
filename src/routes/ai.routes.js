import express from "express";
import { protectRoute } from "../middleware/auth.middleware.js";
import {
  askAIAboutChats,
  agentChat,
  getReplyDrafts,
  getConversationSummary,
  extractConversationTasks,
  getQuota,
  getTasks,
  toggleTask,
  deleteTask,
} from "../controllers/ai.controller.js";
import {
  runCopilot,
  resumeCopilot,
  clearCopilotThread,
  getStyleMemory,
  resetStyleMemory,
} from "../controllers/copilot.controller.js";

const router = express.Router();

// Multi-agent Copilot (LangGraph), streamed as Server-Sent Events
router.post("/copilot/run", protectRoute, runCopilot);
router.post("/copilot/resume", protectRoute, resumeCopilot);
router.delete("/copilot/threads/:threadId", protectRoute, clearCopilotThread);

// Long-term AI memory (writing-style profile)
router.get("/memory/style", protectRoute, getStyleMemory);
router.delete("/memory/style", protectRoute, resetStyleMemory);

// Same Copilot, plain JSON (no streaming)
router.post("/agent", protectRoute, agentChat);

// Direct Copilot skills (one click = one skill, no routing step)
router.post("/ask", protectRoute, askAIAboutChats);
router.post("/drafts", protectRoute, getReplyDrafts);
router.post("/summary", protectRoute, getConversationSummary);
router.post("/tasks/extract", protectRoute, extractConversationTasks);

router.get("/quota", protectRoute, getQuota);

// Task CRUD
router.get("/tasks", protectRoute, getTasks);
router.patch("/tasks/:id/toggle", protectRoute, toggleTask);
router.delete("/tasks/:id", protectRoute, deleteTask);

export default router;
