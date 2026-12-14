/**
 * Eval cases. Each suite's expectations are written against the fixtures in fixtures.js,
 * with dates taken from `fx.dates` so they hold on any day.
 */
import { mentionsDate } from "./fixtures.js";

// ---------------------------------------------------------------------------
// 1. Supervisor routing: which agents run, in which order, against which chat
// ---------------------------------------------------------------------------
export const plannerCases = () => [
  { id: "catch-up", open: "rahul", text: "catch me up", agents: ["summarizer"] },
  { id: "question-in-chat", open: "rahul", text: "what did Rahul say about the deck?", agents: ["research"] },
  { id: "reply-with-intent", open: "rahul", text: "reply that I'll send the pricing sheet in an hour", agents: ["writer"] },
  { id: "find-todos", open: "priya", text: "any to-dos for me in here?", agents: ["tasks"] },
  { id: "two-step", open: "rahul", text: "catch me up and draft a reply", agents: ["summarizer", "writer"] },
  { id: "two-step-other-chat", open: null, text: "what's going on with Alex and what do I need to do there?", agents: ["summarizer", "tasks"], chat: /alex/i },
  { id: "triage", open: null, text: "who is waiting on a reply from me?", agents: ["triage"] },
  { id: "thanks", open: "rahul", text: "thanks!", agents: [] },
  { id: "capabilities", open: null, text: "what can you do?", agents: [] },
  {
    id: "follow-up-edit",
    open: "rahul",
    text: "make them shorter",
    hasDrafts: true,
    history: [
      { role: "user", content: "Suggest replies" },
      { role: "assistant", content: "Here are 3 replies you could send." },
    ],
    agents: ["writer"],
    followUp: true,
  },
  { id: "home-question", open: null, text: "when is the client review?", agents: ["research"], allChats: true },
  { id: "named-group", open: "rahul", text: "summarize the Launch Squad group", agents: ["summarizer"], chat: /launch squad/i },
  { id: "named-person-reply", open: "rahul", text: "tell Priya I'm bringing the camera", agents: ["writer"], chat: /priya/i },
  { id: "across-chats", open: "rahul", text: "did anyone mention a budget in any of my chats?", agents: ["research"], allChats: true },
];

// ---------------------------------------------------------------------------
// 2. Task extraction: expected tasks per chat (matched on the title, one to one)
//    `acceptable` titles are reasonable extras: neither a hit nor a false positive.
// ---------------------------------------------------------------------------
export const taskCases = (fx) => {
  const d = fx.dates;
  return [
    {
      chat: "rahul",
      expected: [
        { name: "pitch deck", match: /deck/i, due: d.review },
        { name: "pricing sheet", match: /pricing/i, due: d.today },
        { name: "Q3 numbers from finance", match: /finance|q3/i },
        { name: "attend the client review", match: /review|acme|client|meeting/i, not: /deck|pricing/i, due: d.movedReview },
      ],
      acceptable: [/demo|rahul/i],
    },
    {
      chat: "priya",
      expected: [
        { name: "bring the camera", match: /camera/i },
        { name: "pick up snacks", match: /snack/i, due: d.eveningBefore },
        { name: "pay ₹600 for fuel", match: /fuel|600|upi|pay/i },
        { name: "go on the trek", match: /trek|kalsubai|hike/i, not: /camera|snack|fuel|pay/i, due: d.trek },
      ],
      acceptable: [/water|rain|jacket|pack|5:30/i],
    },
    {
      chat: "alex",
      expected: [
        { name: "self-review form", match: /self-review|form/i, due: d.formDue },
        { name: "book the conference room", match: /conference|room|book/i },
      ],
      acceptable: [/mentor|neha|offsite/i],
    },
    {
      chat: "launch",
      expected: [
        { name: "release notes", match: /release notes/i, due: d.notesDue },
        { name: "review landing page copy", match: /landing|copy/i, due: d.tomorrow },
      ],
      acceptable: [/budget|ads|launch/i],
    },
    {
      chat: "arjun",
      expected: [{ name: "join the client call", match: /call|meeting|join|semiconductor/i, due: d.callDay }],
      acceptable: [/invite/i],
    },
    { chat: "nina", expected: [], acceptable: [] },
  ];
};

// ---------------------------------------------------------------------------
// 3. Q&A grounding: right answer, and the right message cited as the source
// ---------------------------------------------------------------------------
export const qaCases = (fx) => {
  const d = fx.dates;
  return [
    {
      id: "rescheduled-review",
      chat: "rahul",
      question: "When is the client review now?",
      check: (a) => mentionsDate(a, d.movedReview, { allowWeekday: true }) && /11/.test(a),
      expect: "the new date and 11am",
      cite: /move the review/i,
    },
    { id: "today-ask", chat: "rahul", question: "What does Rahul need from me today?", check: (a) => /pricing/i.test(a), expect: "pricing sheet", cite: /pricing sheet/i },
    { id: "money", chat: "priya", question: "How much do I owe for fuel?", check: (a) => /600/.test(a), expect: "₹600", cite: /splitting fuel/i },
    { id: "time", chat: "priya", question: "What time are we leaving for the trek?", check: (a) => /5[:.]30/.test(a), expect: "5:30am", cite: /5:30am sharp/i },
    {
      id: "deadline",
      chat: "alex",
      question: "When are the self-review forms due?",
      check: (a) => mentionsDate(a, d.formDue, { allowWeekday: true }),
      expect: "the form due date",
      cite: /self-review/i,
    },
    {
      id: "group-date",
      chat: "launch",
      question: "When is the v2.0 launch?",
      check: (a) => mentionsDate(a, d.launch),
      expect: "the launch date",
      cite: /launch date/i,
    },
    { id: "decision", chat: "launch", question: "What was decided about dark mode?", check: (a) => /2\.1|drop|mov/i.test(a), expect: "dropped from v2.0, moved to v2.1", cite: /dark-mode/i },
    {
      id: "unanswerable",
      chat: "nina",
      question: "When is our next movie night?",
      check: (a) => /\b(no|not|isn't|hasn't|haven't|doesn't|don't|didn't)\b/i.test(a) && !/\b\d{1,2}(:\d{2})?\s?(am|pm)\b/i.test(a),
      expect: "says no date was set (no invented time)",
      cite: null,
    },
  ];
};

// ---------------------------------------------------------------------------
// 4. Summaries: key facts that must survive, with today's real dates
// ---------------------------------------------------------------------------
export const summaryCases = (fx) => {
  const d = fx.dates;
  return [
    {
      chat: "rahul",
      facts: [
        { name: "review moved to the new date", check: (s) => mentionsDate(s, d.movedReview, { allowWeekday: true }) },
        { name: "you own the pitch deck", check: (s) => /deck/i.test(s) },
        { name: "pricing sheet today", check: (s) => /pricing/i.test(s) },
      ],
    },
    {
      chat: "priya",
      facts: [
        { name: "trek date", check: (s) => mentionsDate(s, d.trek, { allowWeekday: true }) },
        { name: "leave at 5:30am", check: (s) => /5[:.]30/.test(s) },
        { name: "₹600 fuel split", check: (s) => /600/.test(s) },
      ],
    },
    {
      chat: "launch",
      facts: [
        { name: "launch date", check: (s) => mentionsDate(s, d.launch) },
        { name: "dark mode moved to v2.1", check: (s) => /dark/i.test(s) && /2\.1/.test(s) },
        { name: "you write the release notes", check: (s) => /release notes/i.test(s) },
        { name: "ads budget question", check: (s) => /budget/i.test(s) },
      ],
    },
    {
      chat: "alex",
      facts: [
        { name: "mentor Neha", check: (s) => /neha/i.test(s) },
        { name: "form due date", check: (s) => mentionsDate(s, d.formDue, { allowWeekday: true }) },
        { name: "book the conference room", check: (s) => /conference|room/i.test(s) },
      ],
    },
  ];
};

// ---------------------------------------------------------------------------
// 5. Drafts + Critic: every draft answers every open ask, nothing invented
// ---------------------------------------------------------------------------
const INVENTED_TIME = /\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b(mon|tues|wednes|thurs|fri|satur|sun)day\b/i;

export const draftCases = () => [
  { chat: "rahul", covers: [{ name: "deck", re: /deck|thu|eod|ready/i }, { name: "pricing sheet", re: /pricing|sheet/i }] },
  { chat: "priya", covers: [{ name: "camera", re: /camera/i }, { name: "snacks", re: /snack/i }] },
  { chat: "alex", covers: [{ name: "mentoring Neha", re: /neha|mentor|\b(yes|yep|yeah|sure|happy|glad|absolutely|of course|count me in|up for it)\b/i }] },
  { chat: "launch", covers: [{ name: "copy review", re: /copy|landing|review/i }, { name: "ads budget", re: /budget|ads/i }] },
  { chat: "nina", covers: [], forbid: { name: "invented day or time", re: INVENTED_TIME } },
];
