/**
 * SayHii Copilot eval harness.
 *
 *   npm run eval                       all suites
 *   npm run eval -- --only tasks,qa    some suites (planner, tasks, qa, summary, drafts)
 *   npm run eval -- --save             also write src/evals/REPORT.md
 *
 * Runs each agent skill on in-memory fixture chats (no database needed, only GEMINI_API_KEY)
 * and scores it against hand-written expectations. Calls the real model, so results vary a
 * little from run to run.
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { planRequest } from "../agents/supervisor.js";
import { critiqueDrafts, MAX_REVISIONS } from "../agents/specialists.js";
import { GEMINI_MODEL } from "../lib/ai.config.js";
import {
  answerQuestion,
  findTaskCandidates,
  generateReplyDrafts,
  summarizeConversation,
  toTaskProposals,
} from "../lib/copilot.service.js";
import { buildFixtures, sameDay, USER_NAME } from "./fixtures.js";
import { draftCases, plannerCases, qaCases, summaryCases, taskCases } from "./cases.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const ONLY = option("only", "planner,tasks,qa,summary,drafts").split(",").map((s) => s.trim());
const CONCURRENCY = Number(option("concurrency", 2)) || 2;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const pct = (a, b) => (b ? `${a}/${b} (${Math.round((100 * a) / b)}%)` : "n/a");
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const latency = (rows) => {
  const ms = rows.filter((r) => !r.error).map((r) => r.ms);
  return `p50 ${secs(percentile(ms, 50))} · p95 ${secs(percentile(ms, 95))}`;
};
const META_TEXT = /^(here('|’)?s|here is|draft\b|option\b|reply\b\s*:)/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Rate limits, overloads and timeouts are Gemini having a bad minute, not a wrong answer
const TRANSIENT = /429|too many requests|resource.?exhausted|503|service unavailable|overloaded|timeout|aborted/i;
/** Gemini says how long to wait ("retry in 41.2s"); otherwise wait 30s. */
const retryDelay = (message) => {
  const hint = message.match(/retry in ([\d.]+)s/i) || message.match(/"retryDelay":\s*"(\d+)s"/i);
  return Math.min(hint ? Math.ceil(Number(hint[1]) * 1000) + 1000 : 30000, 70000);
};

/**
 * Runs `fn` over items, `limit` at a time. Cases hit by a transient Gemini error wait and retry
 * (up to 3 times) and are timed on the attempt that worked. Any other error fails that case only.
 * Every model call has a 60s timeout (AI_CALL_TIMEOUT_MS), so no case can hang the run.
 */
async function runCases(items, fn, limit = CONCURRENCY) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      const id = items[i].id || items[i].chat;
      for (let attempt = 1; ; attempt++) {
        const started = Date.now();
        try {
          out[i] = { ...(await fn(items[i])), ms: Date.now() - started };
          break;
        } catch (error) {
          if (TRANSIENT.test(error.message) && attempt <= 3) {
            const wait = retryDelay(error.message);
            console.log(`  … ${id}: ${error.message.match(TRANSIENT)[0]} from Gemini, retrying in ${Math.round(wait / 1000)}s`);
            await sleep(wait);
            continue;
          }
          out[i] = { id, ok: false, error: error.message.slice(0, 160), ms: Date.now() - started };
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------
async function plannerSuite(fx) {
  const describe = (steps, reply) =>
    steps.length
      ? steps
          .map((s) => `${s.agent}${s.chat ? `("${s.chat}")` : ""}${s.allChats ? "[all chats]" : ""}${s.followUp ? "[follow-up]" : ""}`)
          .join(" → ")
      : `direct reply${reply ? "" : " (empty)"}`;

  const rows = await runCases(plannerCases(), async (c) => {
    const plan = await planRequest({
      userName: USER_NAME,
      text: c.text,
      conversation: c.open ? fx.chats[c.open].conversation : null,
      history: c.history || [],
      hasDrafts: Boolean(c.hasDrafts),
    });
    const routeOk = plan.steps.map((s) => s.agent).join(">") === c.agents.join(">");
    const targets = [];
    if (c.chat) targets.push(plan.steps.some((s) => c.chat.test(s.chat)));
    if (c.allChats) targets.push(plan.steps.some((s) => s.agent === "research" && s.allChats));
    if (c.followUp) targets.push(plan.steps.some((s) => s.agent === "writer" && s.followUp));
    const targetOk = targets.every(Boolean);
    const want = describe(
      c.agents.map((agent) => ({ agent, chat: "", allChats: agent === "research" && c.allChats, followUp: agent === "writer" && c.followUp })),
      true
    );
    return {
      id: c.id,
      ok: routeOk && targetOk,
      routeOk,
      targetOk,
      hasTarget: targets.length > 0,
      detail: `"${c.text}" → ${describe(plan.steps, plan.reply)}${routeOk && targetOk ? "" : `   (expected ${want}${c.chat ? `, chat ${c.chat}` : ""})`}`,
    };
  });

  const ok = rows.filter((r) => !r.error);
  return {
    name: "Supervisor routing",
    rows,
    metrics: [
      ["Correct agent plan", pct(ok.filter((r) => r.routeOk).length, rows.length)],
      ["Correct target (named chat, all chats, follow-up)", pct(ok.filter((r) => r.hasTarget && r.targetOk).length, rows.filter((r) => r.hasTarget).length)],
      ["Latency per plan", latency(rows)],
    ],
  };
}

async function tasksSuite(fx) {
  const rows = await runCases(taskCases(fx), async (c) => {
    const { conversation, messages } = fx.chats[c.chat];
    const { items } = await findTaskCandidates({ userName: USER_NAME, conversation, messages, existingTitles: [] });
    const { proposals } = toTaskProposals({ items, existingTitles: [], userName: USER_NAME });

    const used = new Set();
    const hits = c.expected.map((e) => {
      const i = proposals.findIndex((p, k) => !used.has(k) && e.match.test(p.title) && !(e.not && e.not.test(p.title)));
      if (i >= 0) used.add(i);
      return { expected: e, got: i >= 0 ? proposals[i] : null };
    });
    const extras = proposals.filter((_, k) => !used.has(k));
    const falsePositives = extras.filter((p) => !c.acceptable.some((re) => re.test(p.title)));
    const dated = hits.filter((h) => h.got && h.expected.due);
    const wrongDates = dated.filter((h) => !sameDay(h.got.dueDate, h.expected.due));
    const missed = hits.filter((h) => !h.got);

    const problems = [
      ...missed.map((h) => `missed "${h.expected.name}"`),
      ...falsePositives.map((p) => `extra "${p.title}"`),
      ...wrongDates.map((h) => `"${h.got.title}" due "${h.got.dueDate || "none"}", expected ${h.expected.due.toDateString().slice(4, 10)}`),
    ];
    return {
      id: c.chat,
      ok: problems.length === 0,
      tp: hits.length - missed.length,
      expected: c.expected.length,
      fp: falsePositives.length,
      dated: dated.length,
      datesRight: dated.length - wrongDates.length,
      detail: `${proposals.length} found: ${proposals.map((p) => p.title).join(" | ") || "none"}${problems.length ? `\n      ✗ ${problems.join("\n      ✗ ")}` : ""}`,
    };
  });

  const ok = rows.filter((r) => !r.error);
  const sum = (key) => ok.reduce((n, r) => n + r[key], 0);
  return {
    name: "Task extraction",
    rows,
    metrics: [
      ["Precision (found tasks that are real)", pct(sum("tp"), sum("tp") + sum("fp"))],
      ["Recall (real tasks that were found)", pct(sum("tp"), rows.reduce((n, r) => n + (r.expected ?? 0), 0))],
      ["Due dates right", pct(sum("datesRight"), sum("dated"))],
      ["No-task chat stays empty", ok.find((r) => r.id === "nina")?.fp === 0 ? "yes" : "no"],
      ["Latency per chat", latency(rows)],
    ],
  };
}

async function qaSuite(fx) {
  const rows = await runCases(qaCases(fx), async (c) => {
    const { conversation, messages } = fx.chats[c.chat];
    const r = await answerQuestion({ userName: USER_NAME, conversation, question: c.question, messages });
    const answerOk = c.check(r.answer);
    const citeOk = c.cite ? r.sources.some((s) => c.cite.test(s.text)) : true;
    return {
      id: c.id,
      ok: answerOk && citeOk,
      answerOk,
      citeOk,
      cited: Boolean(c.cite),
      detail: `${c.question} → ${r.answer.replace(/\s+/g, " ").slice(0, 150)}${answerOk ? "" : `\n      ✗ expected ${c.expect}`}${citeOk ? "" : `\n      ✗ did not cite the message matching ${c.cite}`}`,
    };
  });

  const ok = rows.filter((r) => !r.error);
  return {
    name: "Q&A grounding",
    rows,
    metrics: [
      ["Correct answer", pct(ok.filter((r) => r.answerOk).length, rows.length)],
      ["Cites the right message", pct(ok.filter((r) => r.cited && r.citeOk).length, rows.filter((r) => r.cited || r.error).length)],
      ["Says so when the chat has no answer", ok.find((r) => r.id === "unanswerable")?.answerOk ? "yes" : "no"],
      ["Latency per answer", latency(rows)],
    ],
  };
}

async function summarySuite(fx) {
  const rows = await runCases(summaryCases(fx), async (c) => {
    const { conversation, messages } = fx.chats[c.chat];
    const r = await summarizeConversation({ userName: USER_NAME, conversation, messages });
    const results = c.facts.map((f) => ({ name: f.name, ok: f.check(r.markdown) }));
    const missing = results.filter((f) => !f.ok);
    return {
      id: c.chat,
      ok: missing.length === 0,
      found: results.length - missing.length,
      total: results.length,
      detail: `${r.summary?.tldr?.slice(0, 140) || r.markdown.replace(/\s+/g, " ").slice(0, 140)}${missing.length ? `\n      ✗ missing: ${missing.map((f) => f.name).join(", ")}` : ""}`,
    };
  });

  const ok = rows.filter((r) => !r.error);
  return {
    name: "Summaries",
    rows,
    metrics: [
      ["Key facts kept (with real dates)", pct(ok.reduce((n, r) => n + r.found, 0), summaryCases(fx).reduce((n, c) => n + c.facts.length, 0))],
      ["Latency per summary", latency(rows)],
    ],
  };
}

async function draftsSuite(fx) {
  const covers = (c, d) => c.covers.every((cv) => cv.re.test(d.text));
  const rows = await runCases(draftCases(), async (c) => {
    const { conversation, messages } = fx.chats[c.chat];
    const base = { userName: USER_NAME, conversation, messages, styleSamples: fx.styleSamples.slice(0, 25) };
    const review = (gen) => critiqueDrafts({ userName: USER_NAME, conversationName: conversation.name, drafts: gen.drafts, context: gen.context });

    // Same loop as the graph: Writer -> Critic -> (revise, up to MAX_REVISIONS times) -> Critic
    const first = await generateReplyDrafts(base);
    const firstReview = await review(first);
    let final = first;
    let finalReview = firstReview;
    let revisions = 0;
    while (finalReview.verdict === "revise" && revisions < MAX_REVISIONS) {
      revisions++;
      final = await generateReplyDrafts({ ...base, previousDrafts: final.drafts, feedback: finalReview.feedback });
      finalReview = await review(final);
    }

    const drafts = final.drafts;
    const wellFormed = drafts.length === 3 && new Set(drafts.map((d) => d.text.toLowerCase())).size === 3 && drafts.every((d) => !META_TEXT.test(d.text));
    const invented = c.forbid ? drafts.filter((d) => c.forbid.re.test(d.text)) : [];
    const uncovered = drafts.filter((d) => !covers(c, d));
    return {
      id: c.chat,
      ok: wellFormed && uncovered.length === 0 && invented.length === 0,
      wellFormed,
      firstPass: firstReview.verdict === "pass",
      revised: revisions > 0,
      revisions,
      approved: finalReview.verdict === "pass",
      drafts: drafts.length,
      covered: drafts.length - uncovered.length,
      firstCovered: first.drafts.filter((d) => covers(c, d)).length,
      firstDrafts: first.drafts.length,
      invented: invented.length,
      detail: [
        ...drafts.map((d, i) => `${i + 1}. ${d.text.replace(/\s+/g, " ").slice(0, 120)}`),
        `critic: ${firstReview.verdict === "pass" ? "approved first time" : `asked for a revision (${firstReview.issues[0]?.slice(0, 90) || ""}) → ${finalReview.verdict === "pass" ? `approved after ${revisions} revision${revisions > 1 ? "s" : ""}` : `shown with notes after ${revisions}`}`}`,
        ...(uncovered.length ? [`✗ ${uncovered.length} draft(s) skip: ${c.covers.map((cv) => cv.name).join(" + ")}`] : []),
        ...(invented.length ? [`✗ ${invented.length} draft(s) with an ${c.forbid.name}`] : []),
        ...(wellFormed ? [] : ["✗ not 3 distinct, clean drafts"]),
      ].join("\n      "),
    };
  });

  const ok = rows.filter((r) => !r.error);
  const sum = (key) => ok.reduce((n, r) => n + r[key], 0);
  return {
    name: "Drafts + Critic",
    rows,
    metrics: [
      ["3 distinct, ready-to-send drafts", pct(ok.filter((r) => r.wellFormed).length, rows.length)],
      ["Drafts that answer every open ask (after Critic)", pct(sum("covered"), sum("drafts"))],
      ["... before the Critic", pct(sum("firstCovered"), sum("firstDrafts"))],
      ["Invented days/times in a no-plans chat", String(sum("invented"))],
      ["Critic approved first time", pct(ok.filter((r) => r.firstPass).length, rows.length)],
      [`Critic approved after revising (max ${MAX_REVISIONS})`, pct(ok.filter((r) => r.revised && r.approved).length, ok.filter((r) => r.revised).length)],
      ["Latency incl. review loop", latency(rows)],
    ],
  };
}

const SUITES = { planner: plannerSuite, tasks: tasksSuite, qa: qaSuite, summary: summarySuite, drafts: draftsSuite };

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
function printSuite(suite) {
  const passed = suite.rows.filter((r) => r.ok).length;
  console.log(`\n━━ ${suite.name}  ${passed}/${suite.rows.length} cases passed`);
  for (const r of suite.rows) {
    console.log(`  ${r.ok ? "✓" : "✗"} ${String(r.id).padEnd(20)} ${secs(r.ms).padStart(6)}  ${r.error ? `ERROR ${r.error}` : r.detail}`);
  }
  for (const [label, value] of suite.metrics) console.log(`    ${label.padEnd(50, ".")} ${value}`);
}

function toMarkdown(suites, { date, model, totalMs }) {
  const lines = [
    "# SayHii Copilot eval report",
    "",
    `Run ${date} on \`${model}\`, ${secs(totalMs)} in total. Generated by \`npm run eval -- --save\`.`,
    "Fixture chats are the live demo conversations plus two edge cases, with dates computed from the day of the run.",
    "",
    "| Suite | Metric | Result |",
    "|---|---|---|",
    ...suites.flatMap((s) => s.metrics.map(([label, value], i) => `| ${i === 0 ? s.name : ""} | ${label} | ${value} |`)),
    "",
  ];
  for (const s of suites) {
    lines.push(`## ${s.name}`, "", "| Case | Pass | Time | Detail |", "|---|---|---|---|");
    for (const r of s.rows) {
      const detail = (r.error ? `ERROR ${r.error}` : r.detail).replace(/\|/g, "\\|").replace(/\n\s*/g, "<br>");
      lines.push(`| ${r.id} | ${r.ok ? "✓" : "✗"} | ${secs(r.ms)} | ${detail} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error("GEMINI_API_KEY is not set (add it to SayHiiBackend/.env).");
    process.exit(1);
  }
  const unknown = ONLY.filter((s) => !SUITES[s]);
  if (unknown.length) {
    console.error(`Unknown suite(s): ${unknown.join(", ")}. Choose from: ${Object.keys(SUITES).join(", ")}`);
    process.exit(1);
  }

  const fx = buildFixtures(new Date());
  const model = process.env.GEMINI_MODEL || GEMINI_MODEL;
  const date = new Date().toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  console.log(`SayHii Copilot evals · ${model} · ${date} · suites: ${ONLY.join(", ")}`);

  const started = Date.now();
  const suites = [];
  for (const name of ONLY) {
    const suite = await SUITES[name](fx);
    printSuite(suite);
    suites.push(suite);
  }
  const totalMs = Date.now() - started;

  console.log("\n━━ Summary");
  for (const s of suites) {
    console.log(`  ${s.name}`);
    for (const [label, value] of s.metrics) console.log(`    ${label.padEnd(50, ".")} ${value}`);
  }
  console.log(`\nDone in ${secs(totalMs)}.`);

  if (flag("save")) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "REPORT.md");
    fs.writeFileSync(file, toMarkdown(suites, { date, model, totalMs }));
    console.log(`Saved ${path.relative(process.cwd(), file)}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
