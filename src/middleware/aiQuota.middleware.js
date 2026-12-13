import User from "../models/user.model.js";

const DEFAULT_ADMIN_EMAILS = ["monica@gmail.com", "ross@gmail.com"];

const todayString = () => new Date().toISOString().split("T")[0]; // YYYY-MM-DD
const getDailyLimit = () => parseInt(process.env.AI_DAILY_LIMIT || "5", 10);

function isAdminUser(user) {
  const envAdminEmails = process.env.ADMIN_EMAILS
    ? process.env.ADMIN_EMAILS.split(",").map((e) => e.trim().toLowerCase())
    : [];
  const adminEmails = [...DEFAULT_ADMIN_EMAILS, ...envAdminEmails];
  return Boolean(user?.email && adminEmails.includes(user.email.toLowerCase()));
}

/**
 * Checks and increments the daily AI usage quota for a user.
 * Admin users (monica@gmail.com, ross@gmail.com, or specified in process.env.ADMIN_EMAILS) get UNLIMITED access.
 * Non-admin users are restricted to AI_DAILY_LIMIT (default: 5) queries per calendar day.
 */
export const checkAndIncrementAiQuota = async (userId) => {
  try {
    const user = await User.findById(userId);
    if (!user) {
      return { allowed: false, message: "User not found." };
    }

    if (isAdminUser(user)) {
      return { allowed: true, isUnlimited: true };
    }

    const todayStr = todayString();
    const dailyLimit = getDailyLimit();

    // Reset quota if calendar day changed
    if (user.lastAiQueryDate !== todayStr) {
      user.aiQueryCount = 0;
      user.lastAiQueryDate = todayStr;
    }

    if (user.aiQueryCount >= dailyLimit) {
      await user.save();
      return {
        allowed: false,
        count: user.aiQueryCount,
        limit: dailyLimit,
        remaining: 0,
        message: `Daily AI demo limit reached (${dailyLimit}/${dailyLimit} used today). Please try again tomorrow!`,
      };
    }

    user.aiQueryCount += 1;
    await user.save();

    return {
      allowed: true,
      count: user.aiQueryCount,
      limit: dailyLimit,
      remaining: dailyLimit - user.aiQueryCount,
    };
  } catch (error) {
    console.error("Error in checkAndIncrementAiQuota:", error.message);
    // On unexpected error, allow request so app doesn't break
    return { allowed: true };
  }
};

/**
 * Gives one AI use back when a request fails on our side (model error, timeout),
 * so demo users don't lose part of their small daily allowance to server errors.
 */
export const refundAiQuota = async (userId) => {
  try {
    await User.updateOne(
      { _id: userId, lastAiQueryDate: todayString(), aiQueryCount: { $gt: 0 } },
      { $inc: { aiQueryCount: -1 } }
    );
  } catch (error) {
    console.error("Error in refundAiQuota:", error.message);
  }
};

/**
 * Read-only quota status, safe to send to the client as JSON.
 */
export const getAiQuotaStatus = async (userId) => {
  const user = await User.findById(userId).select("email aiQueryCount lastAiQueryDate");
  if (!user) return null;
  if (isAdminUser(user)) return { unlimited: true };

  const limit = getDailyLimit();
  const used = user.lastAiQueryDate === todayString() ? user.aiQueryCount : 0;
  return { unlimited: false, limit, used, remaining: Math.max(0, limit - used) };
};

/**
 * Converts the result of checkAndIncrementAiQuota into a JSON-safe shape.
 */
export const toClientQuota = (quotaCheck) => {
  if (!quotaCheck) return null;
  if (quotaCheck.isUnlimited) return { unlimited: true };
  if (typeof quotaCheck.limit !== "number") return null;
  return {
    unlimited: false,
    limit: quotaCheck.limit,
    used: quotaCheck.count,
    remaining: Math.max(0, quotaCheck.remaining ?? quotaCheck.limit - quotaCheck.count),
  };
};
