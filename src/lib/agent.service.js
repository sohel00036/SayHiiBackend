import { tool } from "@langchain/core/tools";
import { SystemMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { z } from "zod";

import { getChatModel, contentToText } from "./ai.config.js";
import { resolveContactByName, resolveGroupByName, resolveConversation } from "./context.service.js";
import { summarizeConversation, extractTasks, generateReplyDrafts, answerQuestion } from "./copilot.service.js";

/**
 * SayHii AI Agent (tool-calling loop).
 *
 * The model plans which skill(s) to call for a free-form instruction, can chain
 * several (e.g. "summarize my chat with Rahul and draft a reply"), and the
 * structured results (drafts, tasks, sources) are returned to the UI directly —
 * the model never re-writes them, so drafts stay clean.
 *
 * Phase 2 replaces this loop with a LangGraph supervisor + specialist agents.
 */

const MAX_ROUNDS = 3;

/**
 * Tools are created per request so they close over the user and the active conversation.
 * `artifacts` collects structured outputs for the API response.
 */
function createTools({ userId, userName, activeConversation, artifacts }) {
  // Resolve which conversation a tool call is about:
  // explicit contact/group name from the model, otherwise the chat the user has open.
  async function pickConversation({ contactName, groupName }) {
    if (groupName) {
      const g = await resolveGroupByName(userId, groupName);
      if (g) return resolveConversation({ userId, groupId: g.id });
    }
    if (contactName) {
      const sameAsActive = activeConversation && activeConversation.name.toLowerCase().includes(contactName.toLowerCase());
      if (sameAsActive) return activeConversation;
      const c = await resolveContactByName(userId, contactName);
      if (c) return resolveConversation({ userId, contactId: c.id });
      const g = await resolveGroupByName(userId, contactName);
      if (g) return resolveConversation({ userId, groupId: g.id });
    }
    return activeConversation;
  }

  const target = {
    contactName: z.string().optional().describe("Person's name, only if the user names someone other than the open chat."),
    groupName: z.string().optional().describe("Group name, only if the user names a group other than the open chat."),
  };

  const summarize = tool(
    async ({ contactName, groupName, focus, timeframeDays }) => {
      const conversation = await pickConversation({ contactName, groupName });
      if (!conversation) return "No conversation selected. Ask the user which chat to summarize.";
      const result = await summarizeConversation({ userId, userName, conversation, focus, sinceDays: timeframeDays });
      artifacts.summary = result.summary;
      artifacts.conversation = conversation;
      return result.markdown;
    },
    {
      name: "summarize_conversation",
      description: "Catch the user up on a chat: overview, key points, decisions and questions waiting for them.",
      schema: z.object({
        ...target,
        focus: z.string().optional().describe("A topic to focus the summary on."),
        timeframeDays: z.number().optional().describe("Only include messages from the last N days."),
      }),
    }
  );

  const findTasks = tool(
    async ({ contactName, groupName }) => {
      const conversation = await pickConversation({ contactName, groupName });
      if (!conversation) return "No conversation selected. Ask the user which chat to scan for tasks.";
      const result = await extractTasks({ userId, userName, conversation });
      artifacts.tasks = [...(artifacts.tasks || []), ...result.tasks];
      artifacts.conversation = conversation;
      return result.markdown;
    },
    {
      name: "extract_action_items",
      description: "Find tasks, promises and deadlines in a chat and save new ones to the user's task list.",
      schema: z.object(target),
    }
  );

  const draft = tool(
    async ({ contactName, groupName, instruction }) => {
      const conversation = await pickConversation({ contactName, groupName });
      if (!conversation) return "No conversation selected. Ask the user who the reply is for.";
      const result = await generateReplyDrafts({ userId, userName, conversation, mode: "suggest", instruction });
      artifacts.drafts = result.drafts;
      artifacts.replyingTo = result.replyingTo;
      artifacts.conversation = conversation;
      return `Prepared ${result.drafts.length} reply options for ${conversation.name}${
        result.replyingTo ? ` answering: "${result.replyingTo.text}"` : ""
      }. They are shown to the user as cards; do not repeat them.`;
    },
    {
      name: "draft_reply",
      description: "Write 3 reply options (casual, friendly, professional) in the user's own style.",
      schema: z.object({
        ...target,
        instruction: z.string().optional().describe("What the reply should say or do, e.g. 'politely decline', 'say yes to Friday'."),
      }),
    }
  );

  const ask = tool(
    async ({ question, contactName, groupName, searchAllChats }) => {
      const conversation = searchAllChats ? null : await pickConversation({ contactName, groupName });
      const result = await answerQuestion({ userId, userName, conversation, question });
      artifacts.sources = [...(artifacts.sources || []), ...result.sources];
      return result.answer;
    },
    {
      name: "answer_question",
      description: "Answer a question about what was said in chats (facts, dates, plans, who said what).",
      schema: z.object({
        question: z.string().describe("The question to answer, rewritten to be self-contained."),
        ...target,
        searchAllChats: z.boolean().optional().describe("True if the question is about all chats rather than one conversation."),
      }),
    }
  );

  return [summarize, findTasks, draft, ask];
}

/**
 * Runs the agent.
 * @returns {Promise<object>} { action, toolsUsed, response, drafts?, replyingTo?, tasks?, summary?, sources?, steps }
 */
export async function runAgent({ userId, userName, query, activeConversation = null }) {
  const artifacts = {};
  const tools = createTools({ userId, userName, activeConversation, artifacts });
  const toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));

  const model = getChatModel({ temperature: 0.2 });
  // First turn must pick a tool (no more keyword fallbacks); later turns may finish.
  const firstTurnModel = model.bindTools(tools, { tool_choice: "any" });
  const laterTurnModel = model.bindTools(tools);

  const messages = [
    new SystemMessage(`You are SayHii Copilot, an AI agent inside the SayHii messaging app, working for ${userName}.
${activeConversation ? `${userName} currently has ${activeConversation.type === "group" ? `the group "${activeConversation.name}"` : `the chat with ${activeConversation.name}`} open. Unless they name someone else, requests are about this chat.` : `${userName} has no chat open; ask-type questions should search all chats.`}
Use the tools to act. You can call several tools, one after another, when a request needs it.
After the tools finish, reply with one or two short sentences. Never repeat drafted replies; the app shows them as cards.`),
    new HumanMessage(query),
  ];

  const steps = [];
  let finalText = "";

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const response = await (round === 0 ? firstTurnModel : laterTurnModel).invoke(messages);
    messages.push(response);

    if (!response.tool_calls?.length) {
      finalText = contentToText(response.content);
      break;
    }

    for (const call of response.tool_calls) {
      const selected = toolsByName[call.name];
      let output;
      try {
        output = selected ? await selected.invoke(call.args) : `Unknown tool ${call.name}`;
      } catch (error) {
        console.error(`Agent tool ${call.name} failed:`, error);
        output = `The ${call.name} tool failed: ${error.message}`;
      }
      const outputText = typeof output === "string" ? output : contentToText(output?.content ?? output);
      steps.push({ tool: call.name, args: call.args, output: outputText });
      messages.push(new ToolMessage({ tool_call_id: call.id, name: call.name, content: outputText }));
    }

    // A single-step request is already complete: return the tool result as-is instead of
    // paying for another LLM round-trip to paraphrase it (drafts get a caption below).
    if (round === 0 && steps.length === 1) {
      finalText = steps[0].tool === "draft_reply" ? "" : steps[0].output;
      break;
    }
  }

  if (!finalText) {
    finalText = artifacts.drafts?.length
      ? `Here are ${artifacts.drafts.length} reply options${artifacts.conversation ? ` for ${artifacts.conversation.name}` : ""}. Pick one to put it in your message box.`
      : steps.map((s) => s.output).join("\n\n");
  }

  const toolsUsed = [...new Set(steps.map((s) => s.tool))];
  return {
    action: toolsUsed.length === 1 ? toolsUsed[0] : toolsUsed.length ? "multi_step" : "answer",
    toolUsed: toolsUsed[0] || null,
    toolsUsed,
    response: finalText,
    drafts: artifacts.drafts || null,
    replyingTo: artifacts.replyingTo || null,
    tasks: artifacts.tasks || null,
    summary: artifacts.summary || null,
    sources: artifacts.sources || null,
    conversation: artifacts.conversation
      ? { type: artifacts.conversation.type, id: artifacts.conversation.id, name: artifacts.conversation.name }
      : null,
    steps: steps.map((s) => ({ tool: s.tool, args: s.args })),
  };
}
