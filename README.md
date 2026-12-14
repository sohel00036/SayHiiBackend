# SayHii: real-time chat with a multi-agent AI copilot

SayHii is a MERN messaging app (direct messages, group chats, photos, live presence) with an AI
Copilot built in. A **supervisor agent** plans each request and hands it to a team of
specialist agents: Research, Summarizer, Task finder, Writer, Critic and Triage. The agents
are orchestrated with **LangGraph**, and the app streams each step to the UI as it happens.

> **Try it:** open [sayhiifrontend-49eq.onrender.com](https://sayhiifrontend-49eq.onrender.com) and click
> **Try the live demo**. You get a private guest account with sample chats, so every AI feature
> works in one click with no sign-up. The free Render instance may take a minute to wake up.

This repo is the backend (Node, Express, Socket.io, MongoDB, LangGraph, Gemini). The React
client is in [SayHiiFrontend](https://github.com/sohel00036/SayHiiFrontend).

## What the Copilot does

| Ask | What happens |
|---|---|
| **Catch me up** | Summary of the chat: key points, decisions, open questions. Relative dates ("Friday") are turned into real dates. |
| **Find tasks** | Pulls out what you were asked to do, what you promised, and meetings you are part of. **You approve them** (pick, rename, change dates) before anything is saved. |
| **Suggest replies** | 3 ready-to-send drafts (casual, friendly, professional) that answer every open question, written in *your* style. A Critic agent checks them first. "Make them shorter" edits the last drafts. |
| **Ask anything** | "When is the client review?" Answers from your chats, with the source messages as clickable links. |
| **Needs your attention** | Triage across all chats: who is waiting on you, how urgent it is, and any deadline. |
| **Free text** | "Catch me up on Launch Squad and draft a reply" becomes a multi-step plan: Summarizer, then Writer, then Critic. |

## Architecture

```mermaid
flowchart TD
    REQ([Request or quick action]) --> SUP[Supervisor<br/>plans up to 3 steps]
    SUP --> NEXT{Next planned step}
    NEXT -->|research| RES[Research<br/>retrieval + cited answer]
    NEXT -->|summarizer| SUM[Summarizer]
    NEXT -->|tasks| TSK[Task finder]
    NEXT -->|writer| WRI[Writer<br/>3 drafts in your style]
    NEXT -->|triage| TRI[Triage]
    NEXT -->|all done| OUT([Respond])
    TSK -->|proposals| APR[/Approve tasks<br/>pauses for the user/]
    TSK -->|nothing new| NEXT
    WRI --> CRI{Critic}
    CRI -->|revise, up to 2 times| WRI
    RES & SUM & APR & CRI & TRI --> NEXT
    MEM[(Style memory<br/>MongoDB store)] -.-> WRI
    CKP[(Checkpoints<br/>MongoDB, 3-day TTL)] -.-> APR
```

**How a request runs**

1. `POST /api/ai/copilot/run` opens a Server-Sent Events stream.
2. The Supervisor turns the request into a plan of 0 to 3 steps, as structured output checked
   against a zod schema. Names in the request ("ask Priya…", "the Launch Squad group") are
   resolved to conversations the user can access. Quick actions use fixed plans and skip this
   LLM call entirely.
3. Each specialist runs in turn and streams trace events: which agent, what it is doing, and
   how long it took. The UI shows them live as an agent timeline.
4. **Human in the loop.** The Task finder never saves on its own. The graph calls LangGraph
   `interrupt()` and the run pauses. Its state is checkpointed in MongoDB, so it survives a
   server restart. The user approves or edits the tasks, and `POST /copilot/resume` continues
   the run with `Command({ resume })`.
5. **Reflection loop.** Every set of drafts goes to the Critic. Cheap deterministic checks run
   first (meta text, duplicate drafts), then an LLM review: invented facts, ignored questions,
   tone. On a real problem the Critic sends the drafts back with specific feedback, up to 2
   times, and then shows the best drafts with its notes.
6. Threads are per user and per chat (`thread_id = userId:threadId`), so follow-ups like
   "make them shorter" have context.

## The agents

| Agent | Job | Techniques |
|---|---|---|
| **Supervisor** | Plans the steps and picks the target chat | Structured output (zod); quick actions skip the LLM; small thinking budget for about 1s plans |
| **Research** | Answers questions from chat history, with citations | Adaptive retrieval: reads the whole history when it is small (80 messages or fewer). Otherwise it uses Atlas Vector Search, then in-app cosine similarity, then the latest messages. Each hit is expanded with its neighbouring messages (small-to-big) so the model sees the thread, not one line. |
| **Summarizer** | Catch-up for a chat | Structured summary; relative dates resolved against when each message was sent; past events in past tense |
| **Task finder** | Action items, promises, meetings | Extraction rules plus dedupe against tasks already tracked; human approval through `interrupt()` |
| **Writer** | 3 reply drafts, or 3 rewrites of your own text | Answers every unanswered message; long-term **style memory**; follow-up edits |
| **Critic** | Reviews drafts before you see them | Deterministic checks plus an LLM judge; up to 2 revisions; never blocks the drafts |
| **Triage** | What needs your reply, across chats | Finds chats where someone else spoke last in the past 14 days, then ranks them by urgency with a reason and deadline |

**Long-term memory.** The Writer keeps a profile of how you write (tone, formality, emoji use,
typical phrases) in a LangGraph `MongoDBStore`. It is learned from your own messages and
refreshed after 7 days or 15 new messages. You can see it on your profile page and clear it
with **Forget**.

**Built to fail soft.**
- Every specialist is wrapped. If one fails, it becomes an error step in the timeline and the
  plan continues.
- A failed Critic still lets the drafts through.
- If a run produced nothing usable, its AI credit is refunded.
- If the browser disconnects, the run is aborted.

## Evaluation

`npm run eval` scores each agent skill on fixture chats: the live demo conversations plus edge
cases such as small talk with no tasks, an unanswerable question, and a meeting invite. The
evals need only `GEMINI_API_KEY`, no database. All dates are computed from the day of the run,
so expectations like "the review moved to Monday the 21st" stay correct whatever the date.

| Suite | What is measured | Result |
|---|---|---|
| Supervisor routing (14 cases) | Exact agent plan; named chat, all-chats and follow-up targets | 14/14 plans right · 6/6 targets right |
| Task extraction (6 chats) | Precision, recall, due-date accuracy, no tasks from small talk | Precision 93% (13/14) · recall 100% (13/13) · due dates 9/9 · small talk gives 0 tasks |
| Q&A grounding (8 questions) | Correct answer, cites the right message, says so when the chat has no answer | 8/8 correct · 7/7 cite the right message · says so when there is no answer |
| Summaries (4 chats) | Key facts kept, with the real dates | 13/13 facts kept |
| Drafts + Critic (5 chats) | 3 distinct ready-to-send drafts, every open ask answered, no invented details | 5/5 well-formed · 15/15 drafts answer every ask · 0 invented details |

Results are from one run on `gemini-2.5-flash` (Dec 14, 2026). The model is non-deterministic,
so expect small variation between runs. Typical latency is about 1 to 3 s per skill; the
occasional slow case is rate-limit backoff on a free-tier API key. The full case-by-case report,
including every draft and the Critic's verdicts, is in [src/evals/REPORT.md](src/evals/REPORT.md).

The one miss in this run: in the group chat, the Task finder gave the user Rahul's own
"Finish regression tests" task. In the same run the Critic caught a draft that invented
"let me check with finance" and had the Writer fix it, as designed.

```bash
npm run eval                      # all suites
npm run eval -- --only tasks,qa   # planner, tasks, qa, summary, drafts
npm run eval -- --save            # also write src/evals/REPORT.md
```

Testing changed the product. The evals caught three problems:
- the Supervisor adding a Writer step nobody asked for;
- the Supervisor skipping the second half of two-part requests;
- overlapping tasks ("Bring water, snacks and camera" alongside "Bring the camera").

Browser tests caught demo dates that fell in the past on some weekdays, and a Research agent that
missed context outside its top search hits. Every fix was confirmed by a rerun.

## API (AI routes)

All routes are under `/api/ai` and need the auth cookie.

| Method | Route | Purpose |
|---|---|---|
| POST | `/copilot/run` | Run the agent graph; streams `trace`, `interrupt` and `result` events (SSE) |
| POST | `/copilot/resume` | Answer a paused run (approve or skip tasks) |
| DELETE | `/copilot/threads/:threadId` | Clear a Copilot conversation |
| GET / DELETE | `/memory/style` | Read or forget the learned writing style |
| POST | `/agent` | One-shot JSON version of the Copilot (auto-approves tasks) |
| POST | `/ask`, `/drafts`, `/summary`, `/tasks/extract` | Single-skill endpoints |
| GET | `/quota`, `/tasks` · DELETE `/tasks/:id` | Daily AI quota and the task list |

## Tech stack

- **Server:** Node.js, Express, Socket.io, JWT cookie auth.
- **Database:** MongoDB with Mongoose. Optional Atlas Vector Search.
- **AI:** LangGraph (StateGraph, MongoDB checkpointer and store), LangChain, Google Gemini
  (`gemini-2.5-flash`, `gemini-embedding-001`), zod.
- **Media:** Cloudinary for images.

## Running locally

```bash
cp .env.example .env    # then fill it in
npm install
npm run dev             # http://localhost:3000 by default (PORT)
```

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Signs the auth cookie |
| `GEMINI_API_KEY` | Google Gemini key for every AI feature |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Image uploads |
| `FRONTEND_URL` | Allowed CORS origin in production |
| `AI_DAILY_LIMIT` | AI uses per day for regular and demo accounts (default 5) |
| `GEMINI_MODEL` | Optional model override (default `gemini-2.5-flash`) |

The Copilot creates its own collections on first use: `copilot_checkpoints`,
`copilot_checkpoint_writes` (3-day TTL) and `copilot_memory`. There is nothing to migrate.

For faster search over large histories, create the Atlas vector index once with
`npm run create-vector-index`. Without it, search falls back to in-app similarity.

## Project layout

```
src/
  agents/          LangGraph multi-agent Copilot
    graph.js         graph wiring, streaming, interrupt/resume
    supervisor.js    planner and chat resolution
    specialists.js   research, summarizer, tasks, approval, writer, critic, triage, respond
    memory.js        long-term writing-style memory
    runtime.js       MongoDB checkpointer and store on the existing connection
  evals/           eval harness: fixtures, cases, runner, REPORT.md
  lib/             AI skills (copilot.service.js), retrieval (ai.service.js), demo seeding
  controllers/     HTTP and SSE handlers
  routes/, models/, middleware/
```
