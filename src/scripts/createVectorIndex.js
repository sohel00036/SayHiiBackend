import { config } from "dotenv";
import mongoose from "mongoose";
import Message from "../models/message.model.js";

/**
 * One-time setup: creates the Atlas Vector Search index used for semantic chat search.
 * The app works without it (it falls back to in-app similarity), but the index makes
 * search fast at scale.
 *
 * Run:  npm run create-vector-index
 */
config();

const INDEX_NAME = "vector_index";

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected to ${mongoose.connection.name}.${Message.collection.name}`);

  const existing = await Message.listSearchIndexes();
  if (existing.some((i) => i.name === INDEX_NAME)) {
    console.log(`Index "${INDEX_NAME}" already exists. Nothing to do.`);
    return;
  }

  await Message.createSearchIndex({
    name: INDEX_NAME,
    type: "vectorSearch",
    definition: {
      fields: [
        { type: "vector", path: "embedding", numDimensions: 768, similarity: "cosine" },
        { type: "filter", path: "senderId" },
        { type: "filter", path: "receiverId" },
        { type: "filter", path: "groupId" },
      ],
    },
  });
  console.log(`Created "${INDEX_NAME}". Atlas needs a minute or two to build it.`);
}

main()
  .catch((error) => {
    console.error("Failed to create vector index:", error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
