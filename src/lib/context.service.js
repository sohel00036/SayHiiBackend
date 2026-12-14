import mongoose from "mongoose";
import Message from "../models/message.model.js";
import User from "../models/user.model.js";
import Group from "../models/group.model.js";
import { BOT_USER_ID } from "./constants.js";

/**
 * Context layer for SayHii AI.
 *
 * Every AI skill (summaries, task extraction, reply drafts, Q&A) needs the same
 * thing first: the right slice of the right conversation, in chronological order.
 * This module owns that, so the skills (and, in Phase 2, the LangGraph agents)
 * stay focused on reasoning.
 */

const toObjectId = (id) => new mongoose.Types.ObjectId(id.toString());
const isValidId = (id) => Boolean(id) && mongoose.Types.ObjectId.isValid(id.toString());

export class ConversationAccessError extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

/**
 * Describes which conversation a request is about.
 * Accepts { contactId } for a direct chat or { groupId } for a group chat.
 * Returns null when neither is provided (meaning "all my chats").
 */
export async function resolveConversation({ userId, contactId, groupId }) {
  if (groupId) {
    if (!isValidId(groupId)) throw new ConversationAccessError("Invalid group id.", 400);
    const group = await Group.findById(groupId).populate("members", "fullName").lean();
    if (!group) throw new ConversationAccessError("Group not found.", 404);
    const isMember = group.members.some((m) => m._id.toString() === userId.toString());
    if (!isMember) throw new ConversationAccessError("You are not a member of this group.");
    return {
      type: "group",
      id: group._id.toString(),
      name: group.name,
      memberNames: group.members.map((m) => m.fullName),
    };
  }

  if (contactId) {
    if (!isValidId(contactId)) throw new ConversationAccessError("Invalid contact id.", 400);
    const contact = await User.findById(contactId).select("fullName isBot").lean();
    if (!contact) throw new ConversationAccessError("Contact not found.", 404);
    return {
      type: "direct",
      id: contact._id.toString(),
      name: contact.fullName,
      isBot: Boolean(contact.isBot),
    };
  }

  return null;
}

/**
 * Loads the most recent messages of one conversation, oldest first.
 * @param {object} params
 * @param {string} params.userId - the signed-in user
 * @param {object} params.conversation - result of resolveConversation
 * @param {number} params.limit - max messages to load (most recent ones are kept)
 * @param {number} params.sinceDays - optional: only messages from the last N days
 */
export async function loadConversationMessages({ userId, conversation, limit = 60, sinceDays = null }) {
  if (!conversation) return [];

  const userObjId = toObjectId(userId);
  const filter =
    conversation.type === "group"
      ? { groupId: toObjectId(conversation.id) }
      : {
          $or: [
            { senderId: userObjId, receiverId: toObjectId(conversation.id) },
            { senderId: toObjectId(conversation.id), receiverId: userObjId },
          ],
        };

  if (sinceDays && Number(sinceDays) > 0) {
    filter.createdAt = { $gte: new Date(Date.now() - Number(sinceDays) * 24 * 60 * 60 * 1000) };
  }

  const docs = await Message.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate("senderId", "fullName")
    .lean();

  return docs.reverse().map((m) => toContextMessage(m, userId));
}

/**
 * Normalizes a message (populated or not) into the shape the AI layer uses.
 */
export function toContextMessage(msg, userId) {
  const senderIdStr = (msg.senderId?._id || msg.senderId || "").toString();
  return {
    _id: msg._id.toString(),
    text: (msg.text || "").trim(),
    hasImage: Boolean(msg.image),
    createdAt: msg.createdAt,
    senderId: senderIdStr,
    senderName: msg.senderId?.fullName || msg.sender?.fullName || "Someone",
    isMe: senderIdStr === userId.toString(),
    receiverId: msg.receiverId ? msg.receiverId.toString() : null,
    groupId: msg.groupId ? msg.groupId.toString() : null,
  };
}

/**
 * Formats messages as a numbered transcript the model can cite by number.
 * The user's own messages are labeled "<Name> (me)" so the model knows who is who.
 */
export function formatTranscript(messages, userName) {
  return messages
    .map((m, idx) => {
      const when = m.createdAt
        ? new Date(m.createdAt).toLocaleString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            timeZoneName: "short",
          })
        : "unknown time";
      const who = m.isMe ? `${userName} (me)` : m.senderName;
      const body = m.text || (m.hasImage ? "[sent a photo]" : "");
      return `[${idx + 1}] (${when}) ${who}: ${body}`;
    })
    .join("\n");
}

/**
 * The latest message the user has not sent themselves, i.e. what a reply should answer.
 */
export function findLastIncomingMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!messages[i].isMe && messages[i].text) return messages[i];
  }
  return null;
}

/**
 * The block of messages others sent after the user's last message: everything a reply
 * needs to answer (people often send 2-3 messages in a row). Empty if the user spoke last.
 */
export function findUnansweredMessages(messages, max = 5) {
  const block = [];
  for (let i = messages.length - 1; i >= 0 && block.length < max; i--) {
    if (messages[i].isMe) break;
    if (messages[i].text) block.unshift(messages[i]);
  }
  return block;
}

/**
 * Samples of how the user writes, used to match their tone in drafts.
 * Only real text messages the user sent to people (not to the AI bot).
 */
export async function getStyleSamples(userId, limit = 25) {
  const docs = await Message.find({
    senderId: toObjectId(userId),
    receiverId: { $ne: toObjectId(BOT_USER_ID) },
    text: { $exists: true, $nin: ["", null] },
  })
    .sort({ createdAt: -1 })
    .limit(limit)
    .select("text")
    .lean();

  return docs
    .map((d) => d.text.trim())
    .filter((t) => t.length > 1 && t.length < 400);
}

/**
 * Conversations where someone else spoke last, i.e. still waiting on the user (Triage agent input).
 * Looks at the last `days` days, skips the AI bot, newest first.
 * @returns {Promise<Array<{conversation:{type,id,name}, messages:Array, lastAt:Date}>>}
 */
export async function findWaitingConversations(userId, { days = 14, maxConversations = 8, perConversation = 4 } = {}) {
  const me = toObjectId(userId);
  const bot = toObjectId(BOT_USER_ID);
  const groups = await Group.find({ members: me }).select("_id name").lean();
  const groupNames = new Map(groups.map((g) => [g._id.toString(), g.name]));

  const docs = await Message.find({
    createdAt: { $gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000) },
    $or: [
      { receiverId: me, senderId: { $ne: bot } },
      { senderId: me, groupId: null, receiverId: { $ne: bot } },
      { groupId: { $in: groups.map((g) => g._id) } },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(500)
    .populate("senderId", "fullName")
    .lean();

  // Walk newest-first; per conversation, collect incoming messages until the user's own last message.
  const byKey = new Map();
  for (const doc of docs) {
    const msg = toContextMessage(doc, userId);
    const key = msg.groupId ? `g:${msg.groupId}` : `u:${msg.isMe ? msg.receiverId : msg.senderId}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        conversation: msg.groupId
          ? { type: "group", id: msg.groupId, name: groupNames.get(msg.groupId) || "Group" }
          : { type: "direct", id: msg.isMe ? msg.receiverId : msg.senderId, name: msg.isMe ? null : msg.senderName },
        messages: [],
        closed: false,
        lastAt: msg.createdAt,
      };
      byKey.set(key, entry);
    }
    if (entry.closed) continue;
    if (msg.isMe) {
      entry.closed = true;
      continue;
    }
    if (!entry.conversation.name) entry.conversation.name = msg.senderName;
    if (entry.messages.length < perConversation) entry.messages.unshift(msg);
  }

  return [...byKey.values()]
    .filter((e) => e.messages.length > 0 && e.conversation.name)
    .sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt))
    .slice(0, maxConversations)
    .map(({ conversation, messages, lastAt }) => ({ conversation, messages, lastAt }));
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Finds the contact a user means by name ("Rahul", "rahul mehta").
 * Prefers exact matches, then people the user has actually chatted with.
 * Never returns the user themselves or the AI bot.
 */
export async function resolveContactByName(userId, contactName) {
  const name = (contactName || "").trim();
  if (!name) return null;

  const candidates = await User.find({
    fullName: { $regex: escapeRegex(name), $options: "i" },
    _id: { $nin: [toObjectId(userId), toObjectId(BOT_USER_ID)] },
    isDemoGuest: { $ne: true },
  })
    .select("_id fullName")
    .limit(10)
    .lean();

  if (candidates.length === 0) return null;

  const exact = candidates.find((c) => c.fullName.toLowerCase() === name.toLowerCase());
  if (exact) return { id: exact._id.toString(), name: exact.fullName };

  const userObjId = toObjectId(userId);
  for (const c of candidates) {
    const talked = await Message.exists({
      $or: [
        { senderId: userObjId, receiverId: c._id },
        { senderId: c._id, receiverId: userObjId },
      ],
    });
    if (talked) return { id: c._id.toString(), name: c.fullName };
  }

  return { id: candidates[0]._id.toString(), name: candidates[0].fullName };
}

/**
 * Finds a group the user belongs to by (partial) name.
 */
export async function resolveGroupByName(userId, groupName) {
  const name = (groupName || "").trim();
  if (!name) return null;
  const group = await Group.findOne({
    members: toObjectId(userId),
    name: { $regex: escapeRegex(name), $options: "i" },
  })
    .select("_id name")
    .lean();
  return group ? { id: group._id.toString(), name: group.name } : null;
}
