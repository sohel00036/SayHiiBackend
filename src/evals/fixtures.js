/**
 * Eval fixtures: realistic conversations as in-memory messages, so the evals never touch the
 * database. They reuse the live demo scripts (same text the demo guest sees) plus two
 * hand-written edge cases. Every date is computed from "now", the same way the demo seeds them,
 * so expectations stay correct whatever day the evals run.
 */
import { demoCalendar, demoScripts } from "../lib/demo.service.js";

export const USER_NAME = "Sam";

const PEOPLE = {
  rahul: "Rahul Mehta",
  priya: "Priya Sharma",
  alex: "Alex Carter",
  sara: "Sara Khan",
  arjun: "Arjun Rao",
  nina: "Nina Patel",
};

let nextId = 0;

/** Script lines ({ from, at, text }) -> the context-message shape the skills read. */
function toMessages(now, lines, { groupId = null } = {}) {
  return lines.map((line) => ({
    _id: `fx-${++nextId}`,
    text: line.text,
    hasImage: false,
    createdAt: new Date(now.getTime() - line.at * 60 * 1000),
    senderId: line.from === "me" ? "fx-me" : `fx-${line.from}`,
    senderName: line.from === "me" ? USER_NAME : PEOPLE[line.from],
    isMe: line.from === "me",
    receiverId: null,
    groupId,
  }));
}

export function buildFixtures(now = new Date()) {
  const cal = demoCalendar(now);
  const { workday, nextSaturday, weekday, ordinal } = cal;
  const { direct, group } = demoScripts(now);

  // Edge case 1: a meeting the user agreed to join (the "meeting is a task" rule)
  const callDay = workday(3);
  const arjun = [
    { from: "arjun", at: 3000, text: "hey, are you free next week? need your help on the semiconductor project" },
    { from: "me", at: 2990, text: "sure, what's up?" },
    { from: "arjun", at: 2980, text: `We have a call with the client on ${weekday(callDay)} the ${ordinal(callDay)} at 11pm, can you join?` },
    { from: "me", at: 2975, text: "yes count me in" },
    { from: "arjun", at: 2970, text: "great, I'll send the invite" },
  ];

  // Edge case 2: small talk with a vague "sometime" plan. Nothing here is a task or a date.
  const nina = [
    { from: "nina", at: 1500, text: "that movie last night was SO good 😭" },
    { from: "me", at: 1490, text: "right?? the ending got me" },
    { from: "nina", at: 1480, text: "we should do a movie night again sometime" },
    { from: "me", at: 1470, text: "100%, I'm always in" },
    { from: "nina", at: 60, text: "also the popcorn there was way overpriced lol" },
  ];

  const chat = (key, lines) => ({
    conversation: { type: "direct", id: `fx-${key}`, name: PEOPLE[key] },
    messages: toMessages(now, lines),
  });

  const chats = {
    rahul: chat("rahul", direct.rahul),
    priya: chat("priya", direct.priya),
    alex: chat("alex", direct.alex),
    arjun: chat("arjun", arjun),
    nina: chat("nina", nina),
    launch: {
      conversation: {
        type: "group",
        id: "fx-launch",
        name: "Launch Squad 🚀",
        memberNames: [USER_NAME, PEOPLE.alex, PEOPLE.rahul, PEOPLE.sara],
      },
      messages: toMessages(now, group, { groupId: "fx-launch" }),
    },
  };

  // How the user writes, for the Writer (newest first, like getStyleSamples)
  const styleSamples = Object.values(chats)
    .flatMap((c) => c.messages)
    .filter((m) => m.isMe)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((m) => m.text);

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const trek = nextSaturday();
  const eveningBefore = new Date(trek);
  eveningBefore.setDate(eveningBefore.getDate() - 1);

  // The dates the scripts are built around, for expectations
  const dates = {
    today,
    tomorrow,
    review: workday(3),
    movedReview: workday(5),
    trek,
    eveningBefore,
    formDue: workday(2),
    offsite: workday(6),
    launch: workday(7),
    notesDue: workday(1),
    callDay,
  };

  return { now, cal, chats, styleSamples, dates };
}

// ---------------------------------------------------------------------------
// Date matching helpers
// ---------------------------------------------------------------------------
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** True if the text names this date: "Dec 21", "December 21", "21st", "21 Dec" or "2026-12-21". */
export function mentionsDate(text, date, { allowWeekday = false } = {}) {
  const day = date.getDate();
  const mon = MONTHS[date.getMonth()];
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const patterns = [
    new RegExp(`\\b${mon}[a-z]*\\.?\\s+${day}(st|nd|rd|th)?\\b`, "i"),
    new RegExp(`\\b${day}(st|nd|rd|th)?\\s+(of\\s+)?${mon}`, "i"),
    new RegExp(`\\bthe\\s+${day}(st|nd|rd|th)\\b`, "i"),
    new RegExp(`\\b${iso}\\b`),
  ];
  if (allowWeekday) {
    patterns.push(new RegExp(`\\b${date.toLocaleDateString("en-US", { weekday: "long" })}\\b`, "i"));
  }
  return patterns.some((p) => p.test(text || ""));
}

/** Reads the month and day out of a model-written date like "Fri, Dec 18, 3 PM" or "2026-12-18". */
export function parseMonthDay(text) {
  if (!text) return null;
  const iso = text.match(/\b\d{4}-(\d{2})-(\d{2})\b/);
  if (iso) return { month: Number(iso[1]) - 1, day: Number(iso[2]) };
  const named = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i);
  if (named) return { month: MONTHS.indexOf(named[1].toLowerCase()), day: Number(named[2]) };
  return null;
}

export function sameDay(text, date) {
  const parsed = parseMonthDay(text);
  return Boolean(parsed) && parsed.month === date.getMonth() && parsed.day === date.getDate();
}
