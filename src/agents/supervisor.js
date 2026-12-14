import { z } from "zod";
import { getStructuredModel } from "../lib/ai.config.js";
import { resolveContactByName, resolveGroupByName, resolveConversation } from "../lib/context.service.js";
import { trace, SPECIALISTS, todayLine, slimConversation } from "./trace.js";

/**
 * Supervisor agent: turns a request into a plan of specialist steps.
 *
 * - Quick actions (buttons such as "Catch me up") map to a fixed plan: no LLM call needed.
 * - Free-form requests go to an LLM planner with structured output, which can chain up to
 *   3 specialists ("catch me up on Rahul's chat and draft a yes") and target other chats by name.
 */

const AGENT_NAMES = Object.keys(SPECIALISTS);
const NEEDS_CHAT = new Set(["summarizer", "tasks", "writer"]);

export const QUICK_PLANS = {
  catch_up: { thought: "Summarizing this chat.", steps: [{ agent: "summarizer" }] },
  find_tasks: { thought: "Looking for to-dos, deadlines and meetings.", steps: [{ agent: "tasks" }] },
  suggest: { thought: "Drafting replies, then reviewing them.", steps: [{ agent: "writer" }] },
  improve: { thought: "Rewriting your message, then reviewing it.", steps: [{ agent: "writer" }] },
  ask_all: { thought: "Searching all your chats.", steps: [{ agent: "research", allChats: true }] },
  triage: { thought: "Checking which chats are waiting on you.", steps: [{ agent: "triage" }] },
};

export const ACTION_LABELS = {
  catch_up: "Catch me up",
  find_tasks: "Find tasks in this chat",
  suggest: "Suggest replies",
  improve: "Improve my message",
  ask_all: "Ask all chats",
  triage: "What needs my attention?",
};

const PlanSchema = z.object({
  thought: z
    .string()
    .describe("One short sentence to the user on how you'll handle it, e.g. 'I'll summarize the chat, then draft a reply.'"),
  steps: z
    .array(
      z.object({
        agent: z.enum(AGENT_NAMES),
        task: z
          .string()
          .describe("Self-contained instruction for this agent: the question to answer, or what the reply should say. Empty if not needed."),
        chat: z.string().describe("Name of the person or group this step is about, only if it is not the open chat. Otherwise empty."),
        allChats: z.boolean().describe("research only: true to search across all chats."),
        followUp: z.boolean().describe("writer only: true to revise the replies drafted earlier instead of writing new ones."),
      })
    )
    .describe("0 to 3 steps, in the order they should run."),
  reply: z.string().describe("Only when no agent is needed (greetings, thanks, what can you do): a short friendly answer. Otherwise empty."),
});

/**
 * The planning call on its own (no DB access), so the eval harness can score routing.
 * @param {object} p
 * @param {string} p.userName
 * @param {string} p.text - the user's request
 * @param {{type:string,name:string}|null} p.conversation - the open chat
 * @param {Array<{role:string,content:string}>} p.history - recent Copilot turns
 * @param {boolean} p.hasDrafts - whether there are earlier drafts to revise
 */
export async function planRequest({ userName, text, conversation, history = [], hasDrafts = false }) {
  const model = getStructuredModel(PlanSchema, "copilot_plan", { temperature: 0, fast: true });
  const open = conversation
    ? `${userName} has the ${conversation.type === "group" ? "group chat" : "direct chat with"} "${conversation.name}" open.`
    : `${userName} has no chat open (they are on the home screen).`;

  const plan = await model.invoke(`You are the Supervisor of SayHii Copilot, a team of AI agents in a messaging app, working for ${userName}. ${todayLine()}
${open}

Your specialists:
${AGENT_NAMES.map((a) => `- ${a}: ${SPECIALISTS[a]}`).join("\n")}

Plan the fewest steps (at most 3) that fully handle the request, in order. Only plan what was asked for:
never add a writer step unless the user wants a message or reply written.
When one request asks for several things, plan one step for each (e.g. "summarize this and list my to-dos" -> summarizer, then tasks).
- Requests that don't name anyone are about the open chat: leave "chat" empty.
- If the user names another person or group, put that name in "chat".
- "catch me up", "what's going on / what happened", "summarize" -> summarizer.
- Specific questions about what was said -> research. With no chat open, or when asking across chats, set allChats=true.
- "reply", "respond", "draft", "say yes/no", "tell them..." -> writer, with task = what the reply should say.
${hasDrafts ? '- Changes to the replies you drafted earlier ("shorter", "more formal", "add that...") -> writer with followUp=true.\n' : ""}- "what needs my attention / who is waiting on me" -> triage.
- No agent needed (greetings, thanks, questions about what you can do) -> no steps, answer in "reply".

${history.length ? `Recent conversation with ${userName}:\n${history.map((h) => `${h.role === "user" ? userName : "Copilot"}: ${h.content}`).join("\n")}\n` : ""}
Request from ${userName}: ${text}`);

  return {
    thought: plan.thought || "",
    reply: plan.steps?.length ? "" : plan.reply || "",
    steps: (plan.steps || []).slice(0, 3).map((s) => ({
      agent: s.agent,
      task: s.task || "",
      chat: s.chat || "",
      allChats: Boolean(s.allChats),
      followUp: Boolean(s.followUp),
    })),
  };
}

/** Resolves a chat named by the planner to a conversation the user can access. */
async function resolveTarget({ userId, chat, active }) {
  if (!chat) return active;
  const name = chat.toLowerCase();
  if (active && active.name.toLowerCase().includes(name)) return active;
  const contact = await resolveContactByName(userId, chat);
  if (contact) return resolveConversation({ userId, contactId: contact.id });
  const group = await resolveGroupByName(userId, chat);
  if (group) return resolveConversation({ userId, groupId: group.id });
  return undefined;
}

export async function supervisorNode(state, config) {
  const { userId, userName } = config.configurable;
  const { request, conversation } = state;
  const id = "supervisor";

  let plan;
  if (request.action && QUICK_PLANS[request.action]) {
    const quick = QUICK_PLANS[request.action];
    plan = { thought: quick.thought, reply: "", steps: quick.steps.map((s) => ({ task: request.text || "", ...s })) };
  } else {
    trace(config, { id, agent: "supervisor", status: "running", title: "Planning which agents to use" });
    plan = await planRequest({
      userName,
      text: request.text,
      conversation,
      history: state.history || [],
      hasDrafts: Boolean(state.lastDrafts?.drafts?.length),
    });
  }

  // Attach a target conversation to each step; drop steps we can't run.
  const steps = [];
  const problems = [];
  for (const step of plan.steps) {
    if (step.agent === "triage" || (step.agent === "research" && (step.allChats || (!conversation && !step.chat)))) {
      steps.push({ ...step, allChats: step.agent === "research", target: null });
      continue;
    }
    const target = await resolveTarget({ userId, chat: step.chat, active: conversation });
    if (target === undefined) {
      problems.push(`I couldn't find a chat called "${step.chat}".`);
      continue;
    }
    if (!target && NEEDS_CHAT.has(step.agent)) {
      problems.push("Open a chat first, or tell me whose chat you mean.");
      continue;
    }
    steps.push({ ...step, target: target ? { ...slimConversation(target), memberNames: target.memberNames || [] } : null });
  }

  const reply = steps.length ? "" : [plan.reply, ...new Set(problems)].filter(Boolean).join(" ") || "I'm not sure how to help with that yet.";
  const finalPlan = { thought: plan.thought, reply, steps, notes: steps.length ? problems : [] };

  if (!request.action) {
    trace(config, {
      id,
      agent: "supervisor",
      status: "done",
      title: steps.length ? "Plan ready" : "Answered directly",
      detail: steps.length ? steps.map((s) => s.agent).join(" → ") : "",
    });
  }

  return { plan: finalPlan, step: 0 };
}
