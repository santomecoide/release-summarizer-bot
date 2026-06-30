import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { StringOutputParser } from "@langchain/core/output_parsers";
import { RunnableLambda, RunnableSequence } from "@langchain/core/runnables";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTEXT_PATH = path.join(__dirname, "prompts", "context.txt");

const TEMPERATURE = 0.2;

let cachedSystemContext = null;
async function loadSystemContext() {
  if (cachedSystemContext === null) {
    cachedSystemContext = (await readFile(CONTEXT_PATH, "utf8")).trim();
  }
  return cachedSystemContext;
}

function buildMrContext({ webhook, diff, task }) {
  const fileSummaries = (diff.files ?? [])
    .map(
      (f) =>
        `- ${f.path} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch ?? ""}`,
    )
    .join("\n\n");

  return [
    `repo: ${diff.repo}`,
    `mr_id: ${diff.mrId}`,
    `title: ${diff.title}`,
    `author: ${diff.author}`,
    `branch: ${diff.branch} -> ${diff.targetBranch}`,
    `stats: ${diff.stats?.filesChanged ?? 0} files, +${diff.stats?.additions ?? 0}/-${diff.stats?.deletions ?? 0}`,
    "",
    `linked_task: ${task.id} [${task.status}] ${task.title}`,
    `task_description: ${task.description}`,
    "",
    "changed_files:",
    fileSummaries,
    "",
    `webhook_event: ${webhook?.event ?? "merge_request.merged"}`,
  ].join("\n");
}

function buildModel() {
  const baseURL = 'http://localhost:11434/v1';
  const model = 'qwen2.5-coder:3b';
  const apiKey = "ollama";

  if (!baseURL || !model) {
    throw new Error(
      "LLM_BASE_URL and LLM_MODEL must be set in the environment before calling the chain.",
    );
  }

  return new ChatOpenAI({
    model,
    apiKey,
    temperature: TEMPERATURE,
    configuration: { baseURL },
  });
}

export async function buildChain() {
  const systemContext = await loadSystemContext();

  const prompt = ChatPromptTemplate.fromMessages([
    ["system", systemContext],
    ["human", "<MR_CONTEXT>\n{mr_context}\n</MR_CONTEXT>"],
  ]);

  const formatStep = RunnableLambda.from((input) => ({
    mr_context: buildMrContext(input),
  }));

  const model = buildModel();
  const parser = new StringOutputParser();

  const evalLog = RunnableLambda.from((summary) => {
    console.log("[eval] release summary:", summary.trim());
    return summary;
  });

  return RunnableSequence.from([formatStep, prompt, model, parser, evalLog]);
}
