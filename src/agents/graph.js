import { StateGraph, START, END, Command } from "@langchain/langgraph";

import { CopilotState, newRunInput } from "./state.js";
import { supervisorNode } from "./supervisor.js";
import {
  researchNode,
  summarizerNode,
  tasksNode,
  approveTasksNode,
  writerNode,
  criticNode,
  triageNode,
  respondNode,
} from "./specialists.js";
import { getAgentRuntime } from "./runtime.js";

/**
 * SayHii Copilot: a supervisor multi-agent graph (LangGraph).
 *
 *   START -> supervisor -> [research | summarizer | tasks -> approve_tasks | writer <-> critic | triage]* -> respond -> END
 *
 * The supervisor plans; each specialist runs one plan step and hands back to the router,
 * which picks the next step. The writer/critic pair is a reflection loop, and
 * approve_tasks pauses the run (interrupt) until the user approves.
 */

const SPECIALIST_ROUTES = ["research", "summarizer", "tasks", "writer", "triage", "respond"];

/** Routes to the agent of the next plan step, or to `respond` when the plan is done. */
export function routeNext(state) {
  const step = state.plan?.steps?.[state.step];
  return step ? step.agent : "respond";
}

function buildGraph() {
  return new StateGraph(CopilotState)
    .addNode("supervisor", supervisorNode)
    .addNode("research", researchNode)
    .addNode("summarizer", summarizerNode)
    .addNode("tasks", tasksNode)
    .addNode("approve_tasks", approveTasksNode)
    .addNode("writer", writerNode)
    .addNode("critic", criticNode)
    .addNode("triage", triageNode)
    .addNode("respond", respondNode)
    .addEdge(START, "supervisor")
    .addConditionalEdges("supervisor", routeNext, SPECIALIST_ROUTES)
    .addConditionalEdges("research", routeNext, SPECIALIST_ROUTES)
    .addConditionalEdges("summarizer", routeNext, SPECIALIST_ROUTES)
    .addConditionalEdges("tasks", (s) => (s.pendingTasks ? "approve_tasks" : routeNext(s)), [...SPECIALIST_ROUTES, "approve_tasks"])
    .addConditionalEdges("approve_tasks", routeNext, SPECIALIST_ROUTES)
    .addEdge("writer", "critic")
    .addConditionalEdges("critic", (s) => (s.review?.verdict === "revise" ? "writer" : routeNext(s)), SPECIALIST_ROUTES)
    .addConditionalEdges("triage", routeNext, SPECIALIST_ROUTES)
    .addEdge("respond", END);
}

let graphPromise = null;
async function getCopilotGraph() {
  if (!graphPromise) {
    graphPromise = getAgentRuntime()
      .then(({ checkpointer, store }) => buildGraph().compile({ checkpointer, store }))
      .catch((error) => {
        graphPromise = null;
        throw error;
      });
  }
  return graphPromise;
}

/** Mermaid diagram of the graph (for docs). */
export function getGraphMermaid() {
  return buildGraph().compile().getGraph().drawMermaid();
}

const THREAD_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const isValidThreadId = (id) => typeof id === "string" && THREAD_ID.test(id);

const runConfig = ({ userId, userName, threadId }) => ({
  // Threads are namespaced by user, so a client can never reach someone else's thread.
  configurable: { thread_id: `${userId}:${threadId}`, userId: String(userId), userName },
  recursionLimit: 25,
});

/** The JSON the UI receives when a run finishes. */
function toResult(values) {
  const r = values.results || {};
  return {
    text: r.text || "",
    plan: values.plan ? { thought: values.plan.thought, agents: (values.plan.steps || []).map((s) => s.agent) } : null,
    summary: r.summary || null,
    messageCount: r.messageCount || 0,
    answers: r.answers || null,
    sources: r.sources || null,
    retrieval: r.retrieval || null,
    tasks: r.tasks || null,
    drafts: r.drafts || null,
    draftMode: r.draftMode || null,
    replyingTo: r.replyingTo || null,
    review: r.review || null,
    triage: r.triage || null,
    conversation: r.conversation || null,
    errors: r.errors || [],
  };
}

/**
 * Runs the Copilot and yields events as they happen:
 *   { type: "trace", ... }      agent progress
 *   { type: "interrupt", ... }  the run paused for approval (resume with `resume`)
 *   { type: "result", result }  the run finished
 *
 * Pass `request` + `conversation` for a new run, or `resume` (the user's decision) to continue a paused one.
 */
export async function* streamCopilot({ userId, userName, threadId, request, conversation, resume, signal }) {
  const graph = await getCopilotGraph();
  const config = runConfig({ userId, userName, threadId });
  const streamOptions = { ...config, streamMode: ["custom", "updates"], durability: "exit", signal };

  const snapshot = await graph.getState(config);
  const paused = Boolean(snapshot.next?.length);

  let input;
  if (resume !== undefined) {
    if (!paused) {
      yield { type: "error", message: "This request has expired. Please ask again." };
      return;
    }
    input = new Command({ resume });
  } else {
    // A new request while an approval is pending: skip the pending tasks first.
    if (paused) {
      // eslint-disable-next-line no-unused-vars
      for await (const _ of await graph.stream(new Command({ resume: { cancel: true } }), { ...config, durability: "exit" })) {
        /* drain */
      }
    }
    input = newRunInput({ request, conversation });
  }

  for await (const [mode, chunk] of await graph.stream(input, streamOptions)) {
    if (mode === "custom") {
      yield chunk;
    } else if (chunk.__interrupt__) {
      const pending = chunk.__interrupt__[0]?.value || {};
      yield { type: "interrupt", ...pending };
    }
  }

  const final = await graph.getState(config);
  if (final.next?.length) return; // paused, waiting for the user
  yield { type: "result", result: toResult(final.values) };
}

/** Deletes a thread's saved state (the Copilot "clear" button). */
export async function deleteCopilotThread({ userId, threadId }) {
  const { checkpointer } = await getAgentRuntime();
  await checkpointer.deleteThread(`${userId}:${threadId}`);
}
