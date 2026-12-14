import mongoose from "mongoose";
import { MongoDBSaver, MongoDBStore } from "@langchain/langgraph-checkpoint-mongodb";

/**
 * Persistence for the Copilot agents, on the app's existing MongoDB connection
 * (no extra connection pool, no new env vars):
 *
 * - Checkpointer (short-term memory): the state of every Copilot thread, so follow-ups
 *   ("make it shorter") and paused runs (waiting for the user to approve tasks) survive
 *   between requests and server restarts. Expires after THREAD_TTL_SECONDS via a TTL index,
 *   so it never fills up a free-tier cluster.
 * - Store (long-term memory): facts learned about a user across all threads,
 *   e.g. their writing-style profile.
 */

const THREAD_TTL_SECONDS = 3 * 24 * 60 * 60;

let runtimePromise = null;

export function getAgentRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      if (mongoose.connection.readyState !== 1) {
        await mongoose.connection.asPromise();
      }
      const client = mongoose.connection.getClient();
      const dbName = mongoose.connection.name;

      const checkpointer = new MongoDBSaver({
        client,
        dbName,
        checkpointCollectionName: "copilot_checkpoints",
        checkpointWritesCollectionName: "copilot_checkpoint_writes",
        ttl: THREAD_TTL_SECONDS,
      });
      const store = new MongoDBStore({ client, dbName, collectionName: "copilot_memory" });

      // Creates indexes if missing (idempotent). Failures are logged, not fatal.
      const errors = await checkpointer.setup();
      if (errors.length) console.warn("Copilot checkpointer index setup:", errors.map((e) => e.message));
      await store.start().catch((e) => console.warn("Copilot memory index setup:", e.message));

      return { checkpointer, store };
    })().catch((error) => {
      runtimePromise = null; // retry on the next request
      throw error;
    });
  }
  return runtimePromise;
}
