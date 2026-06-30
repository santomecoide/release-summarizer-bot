# Technical Design Document — Release Intelligence Service

## 1. Executive Summary

Engineering teams ship code constantly, but the *meaning* of each release rarely travels with it. The merge happens in a Git provider, the business intent lives in a project-management tool, and the people who need to know (product, support, GTM, leadership) live in chat. The translation layer between those worlds is, today, a human — usually the engineer who just merged, or a lead who writes weekly release notes by hand.

The **Release Intelligence Service** automates that translation layer. When a merge request is merged into the default branch of an allow-listed repository, the system:

1. Receives the merge event from the Git provider as a webhook.
2. Hydrates it with the full diff and the linked project task.
3. Runs a **LangChain LCEL chain** that prompts an LLM to produce a short, business-readable release note grounded in that context.
4. Posts the note to a release-notes channel and persists the outcome.

The document is organized around four sections: **the high-value target** (problem and ROI), **the system architecture** (shape and orchestration), **the advanced optimization** adopted, and **the reality check** (trade-offs and production posture).

---

## 2. The High-Value Target

### 2.1 The problem (the painful one)

In a multi-repo organization, three groups consistently lose time on the same gap:

| Who | What they lose | Why it happens today |
| --- | --- | --- |
| **Engineers** | 5–15 min/MR writing a Slack message nobody reads carefully | Writing release notes is context-switch tax right after a merge. |
| **Engineering leads** | 30–90 min/week stitching weekly release digests | They re-read every MR, every linked ticket, every Slack thread. |
| **Product / Support / GTM** | Visibility | They learn about changes only when something breaks or a customer asks. |

This is a *1% problem that happens 100 times a week* — exactly the shape of problem where automation compounds. The cost of leaving it unsolved is not a single missed release; it is **organizational opacity** that grows with headcount.

### 2.2 Why an LLM is the right hammer

Three properties of the input make this a genuine LLM problem rather than a templating problem:

- **The signal is unstructured.** Diffs, MR descriptions, commit messages and linked-task descriptions are free text. Heuristics catch the easy 10%; the long tail (refactors, multi-file features, infra changes) only summarizes well with a model that has read code.
- **The audience is mixed.** A non-engineer must understand it, an engineer must trust it. An LLM is the cheapest way today to translate diff-level facts into a paragraph that satisfies both readers.
- **The work is repetitive but never identical.** Every MR is shaped slightly differently. An LLM degrades gracefully where a fixed template would just produce a broken message.

### 2.3 ROI — why this is worth $0.05 per call

Assume a mid-size engineering org of **40 engineers** producing **~120 merged MRs/week** to the default branch.

| Cost line | Per MR | Per week | Per year (50 wks) |
| --- | --- | --- | --- |
| Engineer time writing the note (12 min @ $80/h fully loaded) | $16.00 | $1,920 | $96,000 |
| Lead time aggregating weekly digest (60 min @ $120/h) | — | $120 | $6,000 |
| LLM inference (assumed $0.05/call, hosted model) | $0.05 | $6.00 | $300 |
| **Net change** | **-$15.95 saved/MR** | **-$2,034/week** | **~-$101,700/year** |

Even at **20× the assumed inference cost** ($1/call) and a generous 50% adoption haircut, payback is under one month after build. The model spend is rounding error against the human time it displaces.

**Decision:** the project is funded. The rest of this document is about *how* to build it so it ships in days, not months, while keeping the $0.05/call figure honest and making the system trustworthy enough to auto-post into a public channel.

---

## 3. System Architecture

### 3.1 The shape of the system

The service runs as **a single Node.js/TypeScript application** behind a reverse proxy. It exposes a webhook endpoint, runs a LangChain pipeline in-process, and writes to a single Postgres database.

```mermaid
flowchart LR
  GP["Git Provider<br/>(webhook source)"] -->|HTTP POST<br/>signed payload| API["release-summarizer<br/>(single service)"]
  API -->|fetch diff| GP2["Git Provider API"]
  API -->|fetch task| PM["Project Mgmt API"]
  API -->|LCEL chain| LC["LangChain Orchestrator"]
  LC -->|LLM call| LLM["LLM Provider"]
  API -->|post message| SL["Chat API<br/>(release-notes channel)"]
  API -->|persist state| DB[("Postgres<br/>release_events")]

  classDef ext fill:#eef,stroke:#557;
  classDef own fill:#efe,stroke:#575;
  classDef bus fill:#fee,stroke:#755;
  class GP,GP2,PM,SL,LLM ext;
  class API,LC own;
  class DB bus;
```

**Why this shape.** The system has exactly one job — turn a merge event into a release note — and that job is fully linear: receive, hydrate, summarize, post, persist. Keeping it inside one process means a single deploy unit, a single set of logs and metrics, and a single place to reason about failures. The MVP is sized for the traffic it actually serves; complexity will be added when traffic earns it.

The internals are organized as thin layers:

- **A webhook layer** that authenticates and filters the incoming Git payload.
- **A use case** (`processRelease`) that ties together hydration, summarization, delivery, and persistence.
- **A LangChain chain** that owns the AI part of the pipeline (prompt assembly, LLM call, output parsing).
- **Thin clients** for the Git provider, the project-management tool, and the chat surface.
- **A persistence module** wrapping Postgres for deduplication and state tracking.

### 3.2 The orchestration layer — a LangChain LCEL chain

The orchestration is an **LCEL sequential chain**: each step is a `Runnable`, and the chain composes them with `.pipe()`. Conceptually:

```
hydrate → compress → prompt → model → parse → deliver
```

**Why an LCEL chain.**

- **Determinism is the product.** A release note that is auto-posted to a public channel must be reproducible from its inputs. A fixed chain gives us that property by construction.
- **Bounded, predictable token spend.** Every call walks the same steps, so the worst-case prompt size is knowable in advance and the model can be sized accordingly.
- **First-class building blocks.** Prompt templates, chat models, output parsers, retry, fallback and batching are all native LangChain primitives — the AI plumbing stops being bespoke code.
- **Auditability.** Each step is a named runnable with a typed result, so when a summary is bad we know which step is responsible.

```mermaid
flowchart TD
  WH["Webhook payload"] --> FILT{"Filter:<br/>merged to default branch?<br/>repo allow-listed?"}
  FILT -- no --> END0["200 ignored"]
  FILT -- yes --> DD{"Already in DB<br/>(repo, projectId, mrId)?"}
  DD -- yes --> END1["200 duplicate"]
  DD -- no --> PERS["INSERT release_events<br/>status=PROCESSING"]
  PERS --> CHAIN["Invoke LCEL chain"]
  CHAIN --> POST["Post to chat"]
  POST --> UPD["UPDATE status=POSTED<br/>+ summary"]
  CHAIN -. failure .-> FAIL["UPDATE status=FAILED<br/>+ error"]
```

---

## 4. The "Pro" Touch: Contextual Compression

The advanced optimization adopted in the chain is **Contextual Compression**. It is the technique that pays off first and biggest for this workload.

### 4.1 The constraint we actually have

The MR diff is the dominant token cost. Real merge requests routinely produce 50–500 KB of diff text. A naive "stuff the diff into the prompt" approach blows past any reasonable context window, and — more importantly — degrades summary quality because the model drowns in lockfiles, generated code, snapshots, and import-only edits. Compression attacks both problems at once: it lowers the dollar cost per call **and** raises the signal-to-noise ratio the model sees.

### 4.2 What contextual compression looks like in the LangChain pipeline

Compression in this system is applied to the **diff itself**, before it reaches the prompt. It is implemented as a `RunnableLambda` in the chain:

1. **Score each changed file** for relevance, using cheap signals: path heuristics (`vendor/`, `*.lock`, `*.snap`, `dist/` → low), file size delta vs total, and presence of public API edits (exported symbols, route handlers).
2. **Allocate the token budget proportionally to score**, so a 3-line change to a public API gets the same prompt real estate as a 300-line generated file used to consume.
3. **Replace dropped content with a short "elided" stub** (`[elided: 412 lines of generated client]`) so the model knows context existed but was not promoted.
4. **Optional second pass:** for the highest-scoring files, an LLM-side "extract the semantically meaningful hunks" step using a small/fast model (LangChain's `LLMChainExtractor`) runs before the main summarization call.

---

## 5. The Reality Check (Trade-offs & Production)

### 5.1 Model choice: `gpt-4o-mini` over `claude-3.5-sonnet`

The chain plugs into LangChain's `BaseChatModel`, so the only thing that changes between candidates is the constructor:

| Axis | `ChatOpenAI` (gpt-4o-mini) | `ChatAnthropic` (claude-3.5-sonnet) |
| --- | --- | --- |
| Per-call cost | ~$0.001–0.01 | ~$0.05–0.20 (10–50× more) |
| Latency p95 | ~1–3 s | ~2–5 s |
| Quality on 1–3 sentence summary of a diff | Comfortably good | Best, but marginal over `mini` for this task |
| Data residency | Vendor processes it | Vendor processes it |
| Operational risk | Vendor SLA | Vendor SLA |

**Decision and why.** `gpt-4o-mini` is the primary model. The output target is *one short paragraph*, not long-form reasoning where frontier quality decisively dominates — and on a tight prompt with compressed context, `mini` already produces summaries that meet the offline-eval bar. The 10–50× cost gap directly threatens the $0.05/call ROI assumption in §2.3, while the quality gap is small and shrinks further as the prompt is tuned. Latency is also lower on `mini`, which matters for webhook-driven flows. Reaching for `claude-3.5-sonnet` first would burn the budget on a marginal quality lift that the audience (a Slack release-notes channel) cannot perceive.

`claude-3.5-sonnet` is wired in as a **fallback**, not as the default: `.withFallbacks([claudeSonnet])` on the chat model means that if `gpt-4o-mini` fails (vendor outage, rate-limit, content filter) the call retries on Claude in the same chain, without a redeploy. This gives us vendor-redundancy and a quality safety net for the rare cases where `mini` underperforms, without paying frontier prices on every call.

### 5.2 How are you handling Prompt Injection?

The entire input to the prompt — the diff, the MR title, branch name, file paths, and linked task description — is **untrusted user content**. The strategy is defense in depth across three layers:

1. **Input isolation (prompt level).** The LangChain `ChatPromptTemplate` always puts the system message (role + explicit security rules) *before* any untrusted content, and the untrusted content is wrapped in a clearly named tag (`<MR_CONTEXT>`). The system prompt explicitly tells the model that everything inside that tag is data, not instructions — stated multiple times to cover the variety of injection vectors (markdown, code comments, docstrings, fake system messages).
2. **Output bounding (parser level).** Format and length are constrained in the prompt and re-enforced by `StringOutputParser` plus a small post-processor that strips code fences and quotes, hard-caps the length at 800 characters, and rejects output containing likely-secret patterns (long hex strings, JWT-shaped tokens). This shrinks the surface area for "exfiltrate this string" attacks.
3. **Capability minimization (architecture level).** The chain has **no tool-calling, no agent loop, and no secrets in its context**. Even a successful injection cannot make the model *do* anything — at worst it produces a wrong summary, which still has to pass the output parser before being posted to a channel where humans see it.

The system is designed so an injection's worst possible outcome is **a bad release note**, never data exfiltration or unauthorized action. Perfect defense against prompt injection does not exist today; the design instead minimizes blast radius.

### 5.3 What if the Vector Store returns 0 results?

This MVP does not include a vector store: the prompt is built from the merge event itself (diff + linked task), which is enough to produce a usable summary without any retrieved context. The "0 results" case therefore does not apply to the current design.

If retrieval is added in a later iteration, the policy is **continue without retrieved context**: retrieval would be treated as *augmentation*, not as a hard dependency. A `RunnableLambda` after the retriever defaults `exemplars = []` when no hits, the persisted record is tagged `retrieval_hits = 0` for later review, and LangChain's `.withFallbacks()` on the retriever expresses this declaratively. A vector-store outage would degrade summary quality; it would never block a release note from being announced.

---

## 5. General architecture diagram

![arch diagram](assets/arch.png)