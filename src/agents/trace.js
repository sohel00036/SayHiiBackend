/**
 * Live agent trace. Nodes call `trace(config, event)`; the events are streamed to the
 * browser (LangGraph "custom" stream mode) and drawn as the agent timeline in the Copilot.
 *
 * An event with the same `id` updates the earlier one (running -> done).
 * status: "running" | "done" | "waiting" | "error"
 */
const startedAt = new Map();

export function trace(config, { id, agent, status, title, detail = "" }) {
  const key = `${config?.configurable?.thread_id}:${id}`;
  const now = Date.now();
  let ms;
  if (status === "running") {
    if (startedAt.size > 2000) startedAt.clear(); // steps that errored never report "done"
    startedAt.set(key, now);
  } else if (startedAt.has(key)) {
    ms = now - startedAt.get(key);
    if (status !== "waiting") startedAt.delete(key);
  }
  config?.writer?.({ type: "trace", id, agent, status, title, detail, ms, at: now });
}

/** The specialists the Supervisor can delegate to (also used in its prompt). */
export const SPECIALISTS = {
  research: "answers questions about what was said in chats (facts, dates, plans, who said what); can search all chats by meaning",
  summarizer: "catch-up summary of one chat: key points, decisions and what is waiting on the user",
  tasks: "finds to-dos, promises, deadlines and meetings in one chat and proposes them for the task list (the user approves)",
  writer: "writes 3 reply options for a chat in the user's own style, or revises the replies it drafted earlier",
  triage: "scans all chats for messages that are still waiting on the user's reply and ranks them by urgency",
};

export const todayLine = () =>
  `Today is ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}.`;

/** Strips a conversation down to what the UI and state need. */
export const slimConversation = (c) => (c ? { type: c.type, id: c.id, name: c.name } : null);
