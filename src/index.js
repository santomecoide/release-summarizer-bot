import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import express from "express";

import { buildChain } from "./chain.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCKS_DIR = path.join(__dirname, "mocks");

async function loadJson(name) {
  const raw = await readFile(path.join(MOCKS_DIR, name), "utf8");
  return JSON.parse(raw);
}

async function fetchDiffMock(_repo, _mrId) {
  return loadJson("diff.json");
}

async function fetchTaskMock(_taskId) {
  return loadJson("task.json");
}

async function postToChatMock(_summary) {
  return loadJson("chatPost.json");
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/webhook", async (req, res) => {
  const webhook = req.body ?? {};

  try {
    const [diff, task] = await Promise.all([
      fetchDiffMock(webhook.repo, webhook.mrId),
      fetchTaskMock(webhook.taskId),
    ]);

    const chain = await buildChain();
    const summary = await chain.invoke({ webhook, diff, task });

    const chatResponse = await postToChatMock(summary);

    res.json({
      status: "posted",
      summary,
      chat: chatResponse,
    });
  } catch (err) {
    console.error("[webhook] failed:", err);
    res.status(500).json({
      status: "failed",
      error: err.message,
    });
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`release-summarizer listening on http://localhost:${port}`);
});
