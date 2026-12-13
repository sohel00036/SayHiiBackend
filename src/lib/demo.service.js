import crypto from "crypto";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../models/user.model.js";
import Message from "../models/message.model.js";
import Group from "../models/group.model.js";
import Task from "../models/task.model.js";
import { BOT_USER_ID } from "./constants.js";
import { generateEmbedding } from "./ai.service.js";

/**
 * One-click demo ("Try the live demo").
 *
 * Creates a fresh guest account with realistic conversations that exercise every AI
 * feature: an unanswered question (smart replies), deadlines (task extraction),
 * a busy group thread (catch-up summary) and facts to ask about (Q&A).
 * Guests are hidden from contact lists and deleted after 24 hours.
 */

const DEMO_TTL_HOURS = 24;
const DEMO_EMAIL_DOMAIN = "demo.sayhii.app";

const PERSONAS = {
  rahul: {
    email: `rahul.mehta@${DEMO_EMAIL_DOMAIN}`,
    fullName: "Rahul Mehta",
    profilePic: "https://randomuser.me/api/portraits/men/32.jpg",
  },
  priya: {
    email: `priya.sharma@${DEMO_EMAIL_DOMAIN}`,
    fullName: "Priya Sharma",
    profilePic: "https://randomuser.me/api/portraits/women/44.jpg",
  },
  alex: {
    email: `alex.carter@${DEMO_EMAIL_DOMAIN}`,
    fullName: "Alex Carter",
    profilePic: "https://randomuser.me/api/portraits/men/75.jpg",
  },
  sara: {
    email: `sara.khan@${DEMO_EMAIL_DOMAIN}`,
    fullName: "Sara Khan",
    profilePic: "https://randomuser.me/api/portraits/women/68.jpg",
  },
};

/**
 * Conversations, newest last. `at` = minutes before now. `from: "me"` = the guest.
 * The guest's own messages share a consistent casual style so "match my style" is visible.
 */
const DIRECT_SCRIPTS = {
  rahul: [
    { from: "rahul", at: 1560, text: "Hey! Quick heads up, the Acme client review got confirmed for Friday 3pm" },
    { from: "me", at: 1550, text: "ohh nice, finally!! 🙌 what do they want to see?" },
    { from: "rahul", at: 1545, text: "Mainly the new onboarding flow + the pricing changes. Can you own the pitch deck?" },
    { from: "me", at: 1540, text: "yep I'll take the deck. will have a first draft by wed" },
    { from: "rahul", at: 1530, text: "Perfect. I'll handle the live demo part. Also we need the Q3 numbers from finance" },
    { from: "me", at: 1525, text: "cool, I'll ping finance today" },
    { from: "rahul", at: 95, text: "Small change: client asked to move the review to Monday 11am instead of Friday" },
    { from: "rahul", at: 90, text: "So deck can be ready by Thursday EOD? I want one review pass before we send it" },
    { from: "rahul", at: 88, text: "And can you also share the updated pricing sheet with me today? Need it for the demo script" },
  ],
  priya: [
    { from: "priya", at: 2900, text: "Saturday trek is ON 🥾 Kalsubai peak, the weather looks perfect" },
    { from: "me", at: 2890, text: "yesss finally, count me in!!" },
    { from: "priya", at: 2880, text: "We leave at 5:30am sharp from my place. Ankit is driving, it's 4 of us" },
    { from: "me", at: 2870, text: "5:30 is brutal 😅 but ok. what should I bring?" },
    { from: "priya", at: 2860, text: "Water (2L at least), snacks, and a rain jacket just in case. Oh and your camera!!" },
    { from: "priya", at: 40, text: "Also we're splitting fuel, it's ₹600 each, you can UPI me whenever" },
    { from: "priya", at: 38, text: "Are you still bringing the camera? And can you pick up the snacks on Friday evening? 🙏" },
  ],
  alex: [
    { from: "alex", at: 4300, text: "Hi! Great job on the release last week, the customer feedback has been really positive." },
    { from: "me", at: 4290, text: "thank you!! the team really pulled through 😊" },
    { from: "alex", at: 4280, text: "Reminder: self-review forms for the half-yearly cycle are due next Wednesday." },
    { from: "alex", at: 4270, text: "Also, could you book the big conference room for our team offsite planning on the 22nd?" },
    { from: "me", at: 4260, text: "sure, will book it today and get the form done before wed" },
    { from: "alex", at: 300, text: "One more thing: I'd like you to mentor Neha (new joiner) for her first two weeks. Are you up for it?" },
  ],
};

const GROUP_SCRIPT = {
  name: "Launch Squad 🚀",
  description: "Coordinating the v2.0 launch",
  members: ["alex", "rahul", "sara"],
  messages: [
    { from: "alex", at: 2000, text: "Team, launch date for v2.0 is locked: the 20th. Let's get the checklist moving 🚀" },
    { from: "sara", at: 1990, text: "Landing page design is 90% done. Copy still needs a review though" },
    { from: "rahul", at: 1985, text: "I'll take QA on the checkout flow, will finish regression tests by Thursday" },
    { from: "alex", at: 1980, text: "Great. We still need someone to write the release notes and the launch email" },
    { from: "me", at: 1970, text: "I can do the release notes! will share a draft by tuesday" },
    { from: "sara", at: 1960, text: "Amazing 🙌 Can you also review the landing page copy when you get a chance?" },
    { from: "me", at: 1955, text: "yep will do" },
    { from: "alex", at: 600, text: "Decision from leadership: we're dropping the dark-mode feature from v2.0, moving it to v2.1" },
    { from: "rahul", at: 590, text: "Makes sense, that frees up QA time. Found 2 small bugs in checkout, fixing them now" },
    { from: "sara", at: 120, text: "Final landing page is in Figma now! Can you review the copy by tomorrow EOD? Also, do we have a budget for the launch ads?" },
  ],
};

const BOT_WELCOME = `👋 **Welcome to SayHii!** I'm SayHii AI.

You're in a live demo with a few sample chats. Some things to try:
- Open **Rahul Mehta** and tap ✨ in the message box to get 3 reply suggestions in your style
- Open the **AI Copilot** in any chat and tap **Catch me up** or **Find tasks**
- Ask the Copilot things like *"when is the client review?"*

Or just chat with me here, ask me anything!`;

async function ensurePersona(persona) {
  const randomPassword = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10);
  return User.findOneAndUpdate(
    { email: persona.email },
    { $setOnInsert: { ...persona, password: randomPassword } },
    { upsert: true, new: true }
  ).lean();
}

function minutesAgo(min) {
  return new Date(Date.now() - min * 60 * 1000);
}

/**
 * Creates a demo guest with sample data and returns the guest user document.
 */
export async function createDemoGuest() {
  const suffix = crypto.randomBytes(4).toString("hex");
  const guest = await User.create({
    email: `guest-${suffix}@${DEMO_EMAIL_DOMAIN}`,
    fullName: "Demo Guest",
    password: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
    isDemoGuest: true,
  });

  const personaDocs = {};
  for (const [key, persona] of Object.entries(PERSONAS)) {
    personaDocs[key] = await ensurePersona(persona);
  }
  const idOf = (who) => (who === "me" ? guest._id : personaDocs[who]._id);

  const docs = [];

  // Direct chats
  for (const [personaKey, script] of Object.entries(DIRECT_SCRIPTS)) {
    for (const line of script) {
      const from = idOf(line.from);
      const to = line.from === "me" ? personaDocs[personaKey]._id : guest._id;
      docs.push({ senderId: from, receiverId: to, text: line.text, createdAt: minutesAgo(line.at) });
    }
  }

  // Group chat
  const group = await Group.create({
    name: GROUP_SCRIPT.name,
    description: GROUP_SCRIPT.description,
    creator: personaDocs.alex._id,
    admins: [personaDocs.alex._id],
    members: [guest._id, ...GROUP_SCRIPT.members.map((k) => personaDocs[k]._id)],
    demoOwner: guest._id,
  });
  for (const line of GROUP_SCRIPT.messages) {
    docs.push({
      senderId: idOf(line.from),
      groupId: group._id,
      text: line.text,
      createdAt: minutesAgo(line.at),
    });
  }
  const lastGroupLine = GROUP_SCRIPT.messages[GROUP_SCRIPT.messages.length - 1];
  group.lastMessage = {
    text: lastGroupLine.text,
    sender: idOf(lastGroupLine.from),
    createdAt: minutesAgo(lastGroupLine.at),
  };
  await group.save();

  // Welcome message from the AI bot (only if the bot user exists in this database)
  if (await User.exists({ _id: BOT_USER_ID })) {
    docs.push({
      senderId: new mongoose.Types.ObjectId(BOT_USER_ID),
      receiverId: guest._id,
      text: BOT_WELCOME,
      createdAt: minutesAgo(1),
    });
  }

  // Raw insert so the scripted timestamps are kept exactly as written
  const rows = docs.map((d) => ({ ...d, updatedAt: d.createdAt }));
  const { insertedIds } = await Message.collection.insertMany(rows);

  // Embed messages in the background so "search all chats" works for the guest
  embedInBackground(Object.values(insertedIds), rows.map((r) => r.text));

  return guest;
}

async function embedInBackground(ids, texts) {
  for (let i = 0; i < ids.length; i++) {
    try {
      const embedding = await generateEmbedding(texts[i]);
      if (embedding) await Message.updateOne({ _id: ids[i] }, { embedding });
    } catch (error) {
      console.warn("Demo embedding failed:", error.message);
      return; // stop on API errors (e.g. rate limit); search falls back gracefully
    }
  }
}

/**
 * Deletes demo guests older than DEMO_TTL_HOURS together with all of their data.
 * Shared personas are kept.
 */
export async function cleanupExpiredDemoGuests() {
  try {
    const cutoff = new Date(Date.now() - DEMO_TTL_HOURS * 60 * 60 * 1000);
    const expired = await User.find({ isDemoGuest: true, createdAt: { $lt: cutoff } }).select("_id").lean();
    if (expired.length === 0) return;

    const ids = expired.map((u) => u._id);
    const groups = await Group.find({ demoOwner: { $in: ids } }).select("_id").lean();
    const groupIds = groups.map((g) => g._id);

    await Message.deleteMany({
      $or: [{ senderId: { $in: ids } }, { receiverId: { $in: ids } }, { groupId: { $in: groupIds } }],
    });
    await Group.deleteMany({ _id: { $in: groupIds } });
    await Task.deleteMany({ userId: { $in: ids } });
    await User.deleteMany({ _id: { $in: ids }, isDemoGuest: true });
    console.log(`Cleaned up ${ids.length} expired demo guest(s).`);
  } catch (error) {
    console.error("Demo cleanup failed:", error.message);
  }
}
