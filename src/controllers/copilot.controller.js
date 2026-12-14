import { streamCopilot, deleteCopilotThread, isValidThreadId } from "../agents/graph.js";
import { QUICK_PLANS } from "../agents/supervisor.js";
import { getAgentRuntime } from "../agents/runtime.js";
import { readStyleProfile, deleteStyleProfile } from "../agents/memory.js";
import { resolveConversation, ConversationAccessError } from "../lib/context.service.js";
import { checkAndIncrementAiQuota, refundAiQuota, toClientQuota } from "../middleware/aiQuota.middleware.js";

/**
 * Copilot API. Runs are streamed as Server-Sent Events so the UI can show each agent
 * working in real time:
 *
 *   event: trace      { id, agent, status, title, detail }
 *   event: interrupt  { kind: "approve_tasks", tasks, conversation }   (run paused)
 *   event: result     { result, quota }                                (run finished)
 *   event: error      { message }
 */

const NEEDS_CHAT = new Set(["catch_up", "find_tasks", "suggest", "improve"]);

function openEventStream(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  const send = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return { send, signal: abort.signal };
}

/** Pipes a Copilot run to the client. Returns true if the run produced a usable result. */
async function pipeRun(runner, { send, signal }, extra = {}) {
  let ok = false;
  for await (const event of runner) {
    if (signal.aborted) break;
    if (event.type === "result") {
      const { result } = event;
      ok = !(result.errors?.length && !result.drafts && !result.summary && !result.answers && !result.tasks && !result.triage);
      send("result", { result, ...extra });
    } else if (event.type === "interrupt") {
      ok = true;
      send("interrupt", event);
    } else if (event.type === "error") {
      send("error", { message: event.message });
    } else {
      send("trace", event);
    }
  }
  return ok;
}

/**
 * POST /api/ai/copilot/run
 * { threadId, contactId? | groupId?, action?: catch_up|find_tasks|suggest|improve|ask_all|triage, message?, draftText? }
 */
export const runCopilot = async (req, res) => {
  const userId = req.user._id;
  const { threadId, action = null, message = "", draftText = "" } = req.body;

  if (!isValidThreadId(threadId)) return res.status(400).json({ message: "Invalid thread id." });
  if (action && !QUICK_PLANS[action]) return res.status(400).json({ message: "Unknown action." });
  const text = typeof message === "string" ? message.trim().slice(0, 1000) : "";
  if (!action && !text) return res.status(400).json({ message: "Please type a request." });
  if (action === "ask_all" && !text) return res.status(400).json({ message: "Please type a question." });
  if (action === "improve" && !(typeof draftText === "string" && draftText.trim())) {
    return res.status(400).json({ message: "Type a message first, then tap improve." });
  }

  let conversation;
  let quotaCheck;
  try {
    conversation = await resolveConversation({ userId, contactId: req.body.contactId, groupId: req.body.groupId });
    if (NEEDS_CHAT.has(action) && !conversation) return res.status(400).json({ message: "Open a chat first." });

    quotaCheck = await checkAndIncrementAiQuota(userId);
    if (!quotaCheck.allowed) {
      return res.status(429).json({ message: quotaCheck.message, quota: toClientQuota(quotaCheck) });
    }
  } catch (error) {
    if (error instanceof ConversationAccessError) return res.status(error.status).json({ message: error.message });
    console.error("Error starting Copilot run:", error);
    return res.status(500).json({ message: "The Copilot is unavailable right now. Please try again." });
  }

  const stream = openEventStream(req, res);
  let ok = false;
  try {
    ok = await pipeRun(
      streamCopilot({
        userId: userId.toString(),
        userName: req.user.fullName,
        threadId,
        request: {
          action,
          text,
          mode: action === "improve" ? "improve" : "suggest",
          draftText: action === "improve" ? draftText.trim().slice(0, 2000) : "",
        },
        conversation,
        signal: stream.signal,
      }),
      stream,
      { quota: toClientQuota(quotaCheck) }
    );
  } catch (error) {
    if (!stream.signal.aborted) {
      console.error("Error in Copilot run:", error);
      stream.send("error", { message: "The Copilot couldn't finish that. Please try again (this didn't use your quota)." });
    }
  } finally {
    if (!ok) await refundAiQuota(userId).catch(() => {});
    res.end();
  }
};

/**
 * POST /api/ai/copilot/resume  { threadId, decision }
 * Continues a paused run with the user's decision (no extra quota).
 */
export const resumeCopilot = async (req, res) => {
  const { threadId, decision } = req.body;
  if (!isValidThreadId(threadId)) return res.status(400).json({ message: "Invalid thread id." });
  if (!decision || typeof decision !== "object") return res.status(400).json({ message: "Missing decision." });

  const stream = openEventStream(req, res);
  try {
    await pipeRun(
      streamCopilot({
        userId: req.user._id.toString(),
        userName: req.user.fullName,
        threadId,
        resume: { cancel: Boolean(decision.cancel), selected: decision.selected || [], edits: decision.edits || {} },
        signal: stream.signal,
      }),
      stream
    );
  } catch (error) {
    if (!stream.signal.aborted) {
      console.error("Error resuming Copilot run:", error);
      stream.send("error", { message: "Couldn't save that. Please try again." });
    }
  } finally {
    res.end();
  }
};

/** DELETE /api/ai/copilot/threads/:threadId */
export const clearCopilotThread = async (req, res) => {
  const { threadId } = req.params;
  if (!isValidThreadId(threadId)) return res.status(400).json({ message: "Invalid thread id." });
  try {
    await deleteCopilotThread({ userId: req.user._id.toString(), threadId });
    return res.status(200).json({ message: "Cleared." });
  } catch (error) {
    console.error("Error clearing Copilot thread:", error);
    return res.status(500).json({ message: "Couldn't clear the conversation." });
  }
};

/** GET /api/ai/memory/style — what the AI has learned about how the user writes */
export const getStyleMemory = async (req, res) => {
  try {
    const { store } = await getAgentRuntime();
    const profile = await readStyleProfile(store, req.user._id);
    return res.status(200).json({ profile });
  } catch (error) {
    console.error("Error reading style memory:", error);
    return res.status(500).json({ message: "Couldn't load AI memory." });
  }
};

/** DELETE /api/ai/memory/style — forget it (relearned on the next draft) */
export const resetStyleMemory = async (req, res) => {
  try {
    const { store } = await getAgentRuntime();
    await deleteStyleProfile(store, req.user._id);
    return res.status(200).json({ message: "Forgotten." });
  } catch (error) {
    console.error("Error resetting style memory:", error);
    return res.status(500).json({ message: "Couldn't reset AI memory." });
  }
};
