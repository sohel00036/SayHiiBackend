import { Annotation } from "@langchain/langgraph";

/**
 * Shared state of the Copilot graph. Everything here is plain JSON so the MongoDB
 * checkpointer can persist it.
 *
 * Per-run fields are reset by every new request (see `newRunInput`);
 * `history` and `lastDrafts` live for the whole thread, which is what makes
 * follow-ups like "make it shorter" or "what about Priya?" work.
 */
export const CopilotState = Annotation.Root({
  // --- per run ---------------------------------------------------------------
  /** { action, text, mode, draftText } — what the user asked for */
  request: Annotation(),
  /** The chat the user has open: { type, id, name, memberNames?, isBot? } or null */
  conversation: Annotation(),
  /** Supervisor output: { thought, steps: [{ agent, task, target, allChats, followUp }], reply } */
  plan: Annotation(),
  /** Index of the plan step that runs next */
  step: Annotation(),
  /** Outputs of the specialists for this run (summary, drafts, answer, tasks, triage, ...) */
  results: Annotation(),
  /** Critic verdict for the current drafts: { verdict, feedback, issues, revisions } */
  review: Annotation(),
  /** Task proposals waiting for the user's approval */
  pendingTasks: Annotation(),

  // --- per thread (survive across runs) ----------------------------------------
  /** Short log of the Copilot conversation, for resolving follow-ups */
  history: Annotation({
    reducer: (current, update) => [...(current || []), ...(update || [])].slice(-12),
    default: () => [],
  }),
  /** The last drafts shown to the user: { conversationId, drafts, context } */
  lastDrafts: Annotation(),
});

/** Input for a fresh run on an existing (or new) thread. */
export function newRunInput({ request, conversation }) {
  return {
    request,
    conversation,
    plan: null,
    step: 0,
    results: {},
    review: null,
    pendingTasks: null,
  };
}
