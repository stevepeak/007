# Integrating `@stevepeak/007` into a new project

This guide is the practical companion to `README.md` (which explains how the SDK
works internally). Here we cover **what a host project must supply** to stand the
SDK up end-to-end: the injection config, the D1 storage, the Cloudflare runtime,
the data API route, and the React UI — plus the parts you must **de-hardcode**
before reusing the package in a different repo.

Already integrated and pulling a newer 007? Read
[`client-changelog.md`](./client-changelog.md) first — it carries only the
changes that break or alter the contract this guide describes.

Everything here is derived from the live wiring in this repo (`@app/wf-host`,
`apps/web`, `apps/workflows`). Treat those as the reference implementation.

---

## 0. What the SDK owns vs. what you inject

The SDK is deliberately generic. It ships **behavior**; the host supplies
**identity, provider, tools, storage handle, and design system**.

| Concern                                                          | Owned by the SDK  | Injected by the host                            |
| ---------------------------------------------------------------- | ----------------- | ----------------------------------------------- |
| Graph model + validation (zod)                                   | ✅                |                                                 |
| Execution engine (scheduler, nodes)                              | ✅                |                                                 |
| `wf_*` D1 schema + migrations + data access                      | ✅                | the D1 binding + when to migrate                |
| Reusable Agents (float-to-latest entities + versions)            | ✅                |                                                 |
| Cloudflare runtime (`GraphWorkflow`, `RunRoom`, `startGraphRun`) | ✅                | wrangler bindings                               |
| RPC dispatch (`createWfSdkHandlers`)                             | ✅                | route auth + `{ userId? }`, the `WfDb`          |
| Editor / run-viewer / hub UI (`WfApp`)                           | ✅                | router adapter, design-system primitives        |
| MCP tool catalog + `wf-mcp` bin (`mcp/catalog.ts`)               | ✅                | a headless credential (a bearer secret)         |
| Model provider (`getModel` + `listModels` + `listProviders`)     |                   | ✅                                              |
| Decision provider (`getDecider` + the two decision catalogs)     | verdicts + the node, tool & eval check | ✅ the provider — or flip `decisionsViaChatModels` (§2) |
| Provider spend budgets (`fetchProviderBudget`, optional)         | the cards + meter | ✅ the balance call (omit → no cards)           |
| API key pools (`listCredentials`, optional)                      | pools, precedence, UI, MCP | ✅ the keys, by label; pick one per request from `ctx.keyPool` (omit → pools off) |
| Tools (`toolRegistry`; `/engine`, `/documents`, `/cloudflare` ship a few) |         | ✅                                              |
| Event catalog + input schemas (`triggers`)                       |                   | ✅ (manual/periodic built in)                   |
| Per-run deps (`buildRunDeps`)                                    |                   | ✅                                              |
| Blob-ref resolver (`resolveBlobRef`, optional)                   | marker shape only | ✅ if a tool spills large values                |
| Run identity (`subjectId` / `correlationId` / `promptVariables`) |                   | ✅ (opaque text)                                |
| Tenant isolation                                                 |                   | ✅ (one D1 database per tenant — no SDK column) |

The one object that carries most of the injection is `WfSdkConfig<TDeps>`
(`src/engine/config.ts`). `TDeps` is your private per-run bundle — the SDK never
inspects it, it only threads it into your tools.

### Subpath entry points

Import only the layer you need. The dependency direction inside the package is
one-way with no cycles — eleven directories, each numbered, each able to import
only strictly lower numbers, and the rule is lint-enforced. The full table is in
the README's [Package layout](./README.md#package-layout); the short version is
that `engine` (layer 0) depends on `ai`, `zod` and `jsonata` and nothing else,
`storage` sits above it, and `server`, `cloudflare` and `ui` sit above that.

| Import                                       | Runtime                 | Use it in                                                                                    |
| -------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------- |
| `@stevepeak/007`                             | any                     | barrel: engine + storage + eval                                                              |
| `@stevepeak/007/engine`                      | any (`ai`, `zod`, `jsonata`) | custom backends, graph types, `createChatDecider`                        |
| `@stevepeak/007/analytics`                   | any server route        | `AnalyticsQuery` + dashboard aggregates over the telemetry dataset                           |
| `@stevepeak/007/storage`                     | Workers (D1)            | `createWfDb`, data access, schema                                                            |
| `@stevepeak/007/storage/schema`              | build-time              | drizzle-kit / migrations                                                                     |
| `@stevepeak/007/cloudflare`                  | any server route²       | `startGraphRun`, `createHttpGraphRunClient`, `createR2BlobResolver`, `createExtractTextTool` |
| `@stevepeak/007/cloudflare/runtime`          | Workers **only**        | `makeGraphWorkflow`, `RunRoom` (durable classes — import `cloudflare:workers`)               |
| `@stevepeak/007/cloudflare/blob-resolver`    | any server route        | `createR2BlobResolver` (engine-only leaf)                                                    |
| `@stevepeak/007/cloudflare/blob-spill`       | any server route        | `createR2BlobSpiller`, `spillTextIfLarge` (the write half of blob refs)                      |
| `@stevepeak/007/cloudflare/extract-text`     | any server route¹       | `createExtractTextTool` (R2/Vision OCR tool)                                                 |
| `@stevepeak/007/cloudflare/vectorize`        | any server route¹       | `createIndexDocumentTool`, `createSearchDocumentsTool` — Workers AI + Vectorize document search |
| `@stevepeak/007/cloudflare/analytics-engine` | Workers (AE binding)    | `createAnalyticsEngineTelemetry` — the write half of run telemetry (§7b)                     |
| `@stevepeak/007/server`                      | any server route        | `createWfSdkHandlers`, `createHttpWfDataClient`, `describeToolCatalog`                        |
| `@stevepeak/007/documents`                   | any (needs `docx`³)     | `documentModelSchema` + `renderDocx` — model → `.docx` bytes                                 |
| `@stevepeak/007/references`                  | any (no deps)           | `ReferenceKind`, `parseReferences`, `stripReferences` — the inline-reference grammar (§2, Inline references) |
| `@stevepeak/007/ui`                          | browser (React 19)      | `WfApp`, `WfSdkProvider`, `RunViewer`, hooks                                                 |
| `@stevepeak/007/ui/run-progress`             | browser (React 19)      | `WorkflowRunProgress` + the progress source, without pulling the editor                      |
| `@stevepeak/007/ui/message-feedback`         | browser (React 19)      | `MessageFeedbackView` / `MessageFeedback` — the thumbs strip, without the editor or icon map |
| `@stevepeak/007/ui/styles.css`               | host CSS (Tailwind v4)  | `@import` once — emits the SDK's utilities + xyflow CSS (§6)                                 |
| `@stevepeak/007/eval`                        | test, or any server/CLI | `runWorkflowUnderConditions`; `runEval` — the Goal orchestrator, framework-free              |

¹ Import-safe anywhere (no `cloudflare:workers` at module scope), but they only
_run_ with their bindings present: R2 + Workers AI for OCR, Vectorize + Workers AI
for document search.
² The barrel value-exports only import-safe modules; the two durable classes that
`import 'cloudflare:workers'` are isolated in `/cloudflare/runtime`.
³ `docx` is an **optional** peer dependency (~106 KB gzip, no Node builtins).
Install it in the host only if you import this subpath; nothing else in the SDK
reaches it, so a host that never generates documents never pays for it.

> ⚠️ **Keep `cloudflare:workers` out of `wfConfig`'s module graph — import the
> durable classes only from `/cloudflare/runtime`, only in your Worker.**
> `wfConfig` is imported by **both** runtimes: the workflows Worker _and_ the
> host's data-API route (§5), which runs in the host's Node/edge server (Next.js,
> etc.), where `cloudflare:workers` does not exist. The two durable classes —
> `makeGraphWorkflow` and `RunRoom` — `import { WorkflowEntrypoint, DurableObject }
from 'cloudflare:workers'` at module scope, so they are isolated in the
> **Worker-only** `@stevepeak/007/cloudflare/runtime` subpath. Import them **only
> from your Worker entry** (§4). The `@stevepeak/007/cloudflare` barrel and the
> `/cloudflare/*` leaf subpaths are import-safe from any runtime.
>
> Historically the barrel re-exported the durable classes, so pulling `wfConfig`
> into a Node route crashed at module-eval with `Cannot find module
'cloudflare:workers'` (an import trace ending at your config; every `/api/wf`
> call 500s). Splitting `/runtime` out removed the trap. Belt-and-suspenders: add
> a `no-restricted-imports` eslint rule in the web app forbidding
> `@stevepeak/007/cloudflare/runtime` and `cloudflare:workers`, so the mistake
> can't reappear.

---

## 1. Prerequisites

The SDK assumes a **Cloudflare + React 19** host:

- **Cloudflare Workers** with three product bindings: **D1** (SQL storage),
  **Workflows** (durable graph execution), and a **Durable Object** (live run
  progress via `RunRoom`).
- **React 19** (`peerDependencies`) for the UI, and **Tailwind CSS** in the host
  — the SDK's own layout markup and the default primitives use Tailwind utility
  classes. Without Tailwind the UI renders unstyled.
- **`@xyflow/react`** styles for the editor canvas, imported once by the host.
- A package manager that understands the dependency versions. This repo uses the
  **bun/pnpm workspace `catalog:` protocol** for `ai`, `zod`, `drizzle-orm`,
  `@tanstack/react-query`, `@types/node`. Outside this monorepo you must pin real
  versions (see §10).

---

## 2. Step 1 — write the host config (`WfSdkConfig`)

Create a small host package (this repo's is `@app/wf-host`) that exports one
`WfSdkConfig<TDeps>` object. It is imported by **both** the web app (for the
editor's model/tool lists) and the workflows Worker (to actually run nodes).

```ts
// your-host/src/config.ts
import type { WfSdkConfig, ToolRegistry } from '@stevepeak/007'
import { z } from 'zod'

// (a) The live Cloudflare bindings you read out of RunContext.env at run time.
//     RunContext.env is `unknown` to the SDK — you own its type and the cast.
export type HostEnv = {
  DB: D1Database // your app tables
  WF_DB: D1Database // the SDK's own D1 (wf_* tables)
  MODEL_API_KEY: string
  // …whatever your tools need
}

// (b) Your private per-run deps. Whatever your tools consume. These come from
//     the RunContext (subjectId / correlationId / promptVariables / env) that
//     startGraphRun put on the run — RunContext has no tenantId of its own, so
//     carry your org/tenant scope in `correlationId` if a tool needs it.
export type HostDeps = {
  orgId: string
  userId: string
  db: ReturnType<typeof createDb>
  // …clients your tools need
}

// (c) Event input schema(s). One per *event* you declare. These are the
// "on an event" options in the create-workflow flow; the built-in `manual`
// and `periodic` trigger modes need no entry here. The schema doubles as the
// wire description of "what data this event provides" (reflected into a field
// list the creation dialog renders).
export const chatMessageInputSchema = z.object({
  chatId: z.string(),
  userText: z.string(),
  messages: z.array(z.any()),
})
export const documentIngestedInputSchema = z.object({
  documentId: z.string(),
  name: z.string(),
})

// (d) Your tools, generic over HostDeps. `build(deps)` returns an AI SDK tool.
const toolRegistry: ToolRegistry<HostDeps> = new Map([
  [
    'search_knowledge_base',
    {
      id: 'search_knowledge_base',
      kind: 'ai-tool',
      description: 'Search the corpus.',
      build: (d) => createSearchTool({ orgId: d.orgId /* … */ }),
    },
  ],
])

export const wfConfig: WfSdkConfig<HostDeps> = {
  // getModel + buildRunDeps receive RunContext so they can read live bindings
  // that only exist INSIDE a step.do boundary (never at module load).
  getModel: (modelId, ctx) =>
    getModel((ctx.env as HostEnv).MODEL_API_KEY, modelId),
  listModels: () => [
    { id: 'model-a', label: 'Model A', providerId: 'my-provider' },
  ],
  // The providers the editor groups models by; every listModels entry references
  // one by `providerId`. Return a single entry for a one-provider host.
  listProviders: () => [
    { id: 'my-provider', label: 'My Provider', kind: 'openai-compatible' },
  ],
  toolRegistry,
  // Your event catalog. Every key is an "on an event" trigger option; the
  // built-in `manual` / `periodic` modes are always available on top of these.
  triggers: {
    chat_message: {
      description: 'New chat message',
      inputSchema: chatMessageInputSchema,
    },
    document_ingested: {
      description: 'A document finished ingesting',
      inputSchema: documentIngestedInputSchema,
    },
  },
  buildRunDeps: (ctx) => {
    const env = ctx.env as HostEnv
    return {
      orgId: ctx.correlationId ?? '',
      userId: ctx.promptVariables?.userId ?? '',
      db: createDb(env.DB),
    }
  },
}
```

Key rules:

- **Wrap the object in `defineWfConfig<TDeps>({ … })`** (from `@stevepeak/007`).
  It returns the config unchanged but validates it at construction, so a
  forgotten `buildRunDeps` or a `toolRegistry` that isn't a `Map` fails loudly at
  startup instead of as an opaque runtime error mid-run or an empty editor
  dropdown.
- **`getModel` returns an AI SDK `LanguageModel`.** Any provider works (`ai`
  package). It receives `RunContext`, so read your API key from `ctx.env`.
- **Never construct clients at module scope.** `buildRunDeps` and `getModel` run
  _inside_ each `step.do`, where live bindings exist. Do the work there.
- **`toolRegistry` is a `Map<string, ToolRegistryEntry<TDeps>>`.** Each entry's
  `build(deps)` is called per-run with your `TDeps`.
- **A tool id is `<name>` or `<group>:<name>`.** A group (lowercase letters,
  digits and dashes; not `mcp`, which connectors own) lets an agent attach
  every tool in it as `<group>:*`, expanded at run time — so a tool you add to
  the group later reaches those agents without editing them. Set the same
  `groupLabel` on each tool of a group; the console shows the group under it.
  `defineWfConfig` refuses any other id containing `:`.
- **Leave `origin` alone.** `ToolMeta.origin` says who wrote a tool — `sdk` for
  one 007 ships, `host` for one you wrote, `connector` for one proxied from a
  connected MCP server — and the console groups the Tools page by it (Custom /
  Built-in / Provided by MCP), badges it on a tool's detail page, and returns it
  from `get_tool_catalog`, so a reader can tell where a change to a tool would
  have to be made. It defaults to `host`; the SDK's own factories
  (`createExtractTextTool`, `createDocumentTool`, `createIndexDocumentTool`,
  `createSearchDocumentsTool`) set `sdk` at the source and the
  connector registry sets `connector`. Wiring a built-in's deps — or renaming it
  via `opts.name` — is not authorship and does not change the answer, so there is
  nothing for a host to set.
- **Built-ins are registered for you.** `defineWfConfig` from the package root
  adds `extract_text`, `create_document` and `generate_image` to
  `toolRegistry` (a host entry under the same id wins — that is the override).
  They read fixed bindings off the run's env, which they find through the deps
  `buildRunDeps` returns (so it must return an object): `UPLOADS` (R2 — the
  files `extract_text` reads by key, where `create_document` writes
  `documents/<id>/`, where `generate_image` writes `generatedImageKey(imageId)`
  (`images/<id>`), and where large extractions spill), `AI` (Workers AI) and
  optional `BROWSER` (scanned-PDF OCR). `generate_image` returns only the image
  id; a host saves the picture by reading that key. Bind them
  on every Worker that runs tools, including the one serving previews. A
  missing binding fails the call with its name, not the listing. The engine's
  own `defineWfConfig` (`@stevepeak/007/engine`) does not add them.
- **`resolveBlobRef` is optional.** Supply it only if a tool returns a `WfBlobRef`
  pointer instead of a large value (the built-in `extract_text` tool does when its
  output exceeds ~128 KB); it reads the pointer back to text inside the consuming
  node's step. The root `defineWfConfig` defaults it to reading `UPLOADS`, where
  `extract_text` spills. For R2 the SDK ships
  `createR2BlobResolver` (`@stevepeak/007/cloudflare/blob-resolver` — the narrow
  subpath, **not** the `/cloudflare` barrel; see §0) — point it at the same
  bucket; other storage needs your own resolver.
- The UI needs `listModels` + `listProviders` + `toolRegistry` (editor
  dropdowns) and `triggers` (the create-workflow event picker + its data-field
  preview); the runtime needs `getModel` + `toolRegistry` + `buildRunDeps` +
  `triggers` (and `resolveBlobRef` if you use blob spilling).
- **`getDecider` is a SEPARATE provider from `getModel`.** A decision model
  judges a state against typed questions and answers with probabilities; it is
  not a chat model and must never appear in `listModels`. Wire it (or flip
  `decisionsViaChatModels`) to get decision agents and calibrated eval grading —
  see below. Omit it and both stay off.
- **Optional hooks:** `fetchModelCatalog` (live provider `/models` refresh on the
  Models admin page — tag each entry's `kind`, `'chat'` or `'decision'`, and both
  catalogs refresh in one pass; see below), `fetchProviderBudget` (spend/credit
  remaining — see below),
  `resolveImageRef` (vision inputs), `onRunComplete` / `onRunFailed` (reflect
  a run's terminal state back onto your own entity — the one named by
  `subjectId`), and `resolveTelemetry` (per-step/per-run analytics — see §7b).
  Omit any you don't use.

### Built-in document search (Vectorize + Workers AI)

Two factories in `@stevepeak/007/cloudflare/vectorize` give a host semantic
search over its documents on Cloudflare alone:

- `createIndexDocumentTool` → `index_document`, a **Tool node** (`function`,
  `sideEffect: 'write'`): splits `{ documentId, title?, text }` into paragraph
  chunks, embeds them with Workers AI and upserts them into Vectorize. Chunk ids
  derive from `documentId` (hashed to fit Vectorize's 64-byte cap), so a retry or
  a re-index overwrites rather than duplicates.
- `createSearchDocumentsTool` → `search_documents`, an **agent tool**
  (`ai-tool`, `sideEffect: 'read'`): embeds `query` and returns the `topK`
  closest chunks as `{ documentId, title, chunk, text, score }`.

```ts
import {
  createIndexDocumentTool,
  createSearchDocumentsTool,
} from '@stevepeak/007/cloudflare/vectorize'

const vectorize = {
  getIndex: (d: HostDeps) => d.env.DOCUMENTS_INDEX, // a `vectorize` binding
  getAI: (d: HostDeps) => d.env.AI,
  // Optional: one Vectorize namespace per scope keeps tenants apart.
  getNamespace: (d: HostDeps) => d.scopeId || undefined,
}
const entries = [
  createIndexDocumentTool<HostDeps>(vectorize),
  createSearchDocumentsTool<HostDeps>(vectorize),
]
```

- **Create the index to match the model.** The default model is
  `@cf/baai/bge-m3` (1024-dim):
  `wrangler vectorize create <name> --dimensions=1024 --metric=cosine`. A
  different `embeddingModel` means a differently sized index, and both tools must
  use the same one.
- **Bind it on every Worker that runs tools** — the workflows Worker, and the
  host route that serves the tool/agent playgrounds. Vectorize has no local
  simulator; mark the binding `"remote": true` for `wrangler dev`.
- **Writes are eventually consistent.** A chunk becomes searchable a few seconds
  after `index_document` returns.
- **Feed it with `extract_text`:** trigger → `extract_text` → `index_document`
  with `text` bound to `extract_text`'s `text` (a spilled pointer is rehydrated
  before the call).
- Chunking is tunable (`chunkChars`, `chunkOverlap`) or replaceable (`chunk`).
  Known gap: re-indexing a document that shrank leaves its old trailing chunks.

### One catalog table, two catalogs — `ModelKind`

`wf_model` holds chat and decision models together, separated by `kind`
(`'chat' | 'decision'`, defaulting to chat). That one field decides which picker a
model is offered in, and nothing else does:

- `kind: 'chat'` → `listEnabledModels` → the agent editor's model dropdown, the
  eval matrix, the LLM judge. Resolved by `getModel`.
- `kind: 'decision'` → decision agents. Resolved by
  `getDecider`.

The two are not interchangeable in either direction — a decision model has no
`/chat/completions` to call, and a chat model reports no calibrated distribution —
so a `fetchModelCatalog` that returns decision models **must** tag them. Untagged
entries read as chat and land in the dropdown where nothing can call them.

It is a field rather than a second table because everything else about a
catalogued model is identical: the composite id, the price columns the cost fold
reads, the `enabled` opt-in, the provider grouping, the refresh upsert. A `kind`
is also re-read on every refresh, so a model that changes catalog moves rather
than being stuck with how it was first seen.

**What the catalog owns vs what your adapter owns.** For decision models the two
are merged, and neither can supply the other's half:

| | Source | Why it can't come from the other side |
| --- | --- | --- |
| label, context window, price | the catalog | live, refreshed, admin-curated |
| `questionTypes`, `calibrated` | your `listDecisionModels` | no `/models` payload reports them, and claiming calibration for a chat model in a costume silently changes what every threshold an author sets means |

Your declaration is the **spine**: a decider absent from it is never offered,
however many catalog rows mention it, because `getDecider` could not resolve it.
Before the first refresh the declaration passes through untouched.

### Provider spend budgets (optional)

Implement `fetchProviderBudget` and the SDK renders, per provider, how much
credit is left and what limits the key carries — as a strip on each provider card
on the Models page, and as a **Providers** panel on the dashboard. Skip the hook
and neither appears.

```ts
// your-host/src/model.ts
import type { ModelListContext, ProviderBudget } from '@stevepeak/007'

export async function fetchProviderBudget(
  ctx: ModelListContext,
  providerId: string,
): Promise<ProviderBudget | null> {
  if (providerId !== 'openrouter') return null // no balance API → "not reported"
  const apiKey = (ctx.env as HostEnv).OPENROUTER_API_KEY
  const res = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (!res.ok) throw new Error(`OpenRouter /key failed: ${res.status}`)
  const { data } = (await res.json()) as {
    data: {
      limit?: number | null
      limit_remaining?: number | null
      limit_reset?: string | null
      usage?: number
      label?: string
      is_free_tier?: boolean
    }
  }
  return {
    providerId,
    status: 'ok',
    remaining: data.limit_remaining ?? null,
    limit: data.limit ?? null,
    usage: data.usage ?? null,
    resetInterval: data.limit_reset ?? null, // e.g. 'monthly'
    keyLabel: data.label,
    isFreeTier: data.is_free_tier,
  }
}
```

Then register it beside the other model hooks:

```ts
export const wfConfig = defineWfConfig<HostDeps>({
  getModel,
  listModels,
  listProviders,
  fetchModelCatalog,
  fetchProviderBudget, // ← optional
  // …
})
```

Rules that matter:

- **Return `null`, don't throw, for a provider with no balance endpoint.** Neither
  Anthropic nor OpenAI publishes one, so a direct-key provider returns `null` and
  its card reads "doesn't report a balance". `null` is a normal answer; a throw is
  reserved for a call that actually failed.
- **Errors are contained per provider.** The SDK wraps each call in its own
  try/catch and turns a throw into `status: 'error'` with the message on that one
  card — a revoked key can't blank the others. You don't need to catch inside the
  hook.
- **Report `remaining` as the provider reports it — never derive it from
  `limit - usage`.** On a resetting key those disagree: OpenRouter's `usage` is
  all-time while `limit_remaining` respects `limit_reset`, so a key at $2.15
  all-time against a $20 monthly cap has spent $0.56 this period, not $2.15.
  (The SDK draws its meter from `limit - remaining` for the same reason.)
- **`limit: null` means uncapped**, not unknown — the UI drops the meter and shows
  spend-to-date instead. Same for `remaining`.
- **Nothing is persisted.** Unlike `fetchModelCatalog` (which upserts into
  `wf_model`), this is read live on every request and cached only in the browser
  (60s). The figure on screen is the one the provider will bill against, and
  credentials stay in your env.
- **It must not be slow-path-critical.** The UI requests budgets on their own
  round-trip, separate from the model catalog and the dashboard, so a sluggish
  provider API delays only the money — never the page.

**Trigger modes.** A workflow declares how it starts on its trigger node
(`config.triggerKind`). Three modes exist:

- `manual` — a person starts each run. Built in; no registry entry.
- `periodic` — a cron schedule starts it (`config.cron`). Built in; no entry.
- an **event** kind — one of your `triggers` keys above; the engine validates the
  run's `triggerInput` against that event's `inputSchema`.

The create-workflow dialog (`WorkflowsList` → **New workflow**) offers all three
and, for events, lists the fields reflected from each `inputSchema`. Only events
live in your config; `manual`/`periodic` are SDK constants
(`MANUAL_TRIGGER_KIND`, `PERIODIC_TRIGGER_KIND`).

### Decision providers — decision agents, calibrated evals (optional)

A **decider** is the SDK's second kind of provider. Where `getModel` resolves a
chat model — messages in, text out — `getDecider` resolves something that judges
one shared **state** against several typed **questions** and answers with
probability distributions. It is not a chat model in a hat: there are no
messages, no tool calls and no stream, and a purpose-built decision endpoint will
not answer a `/chat/completions` request. Keep decision models out of
`listModels` — an author who picks one there gets a 404 mid-run.

Wire one and two things light up at once:

| Surface                          | What it is                                                           |
| -------------------------------- | -------------------------------------------------------------------- |
| **Decision agents**              | A question set as a reusable entity — a second kind of agent: versioned, change-logged, rolled up to one verdict by ordered rules, and graded by its own Goals. A workflow runs one through an ordinary **agent node** |
| The **`decision_judge`** eval check | Grades a Goal on a probability and your threshold, instead of an LLM writing a verdict and then rating its own confidence in it |

Leave it unwired and both are simply absent: the eval check's panel says what to
wire, and nothing fails at run time because nothing offered itself.

#### Running a decision agent from a workflow

There is no separate node kind. An **agent node** points at either kind of agent
through `config.agentId`, and the run manifest settles which one it got:

|                | generation agent                                | decision agent                                       |
| -------------- | ----------------------------------------------- | ---------------------------------------------------- |
| Runs as        | a prompt and a tool loop                        | one provider call — no prompt, no tools              |
| Input          | `config.inputs` → `${variables}`, `conversation`| `config.source` → the value judged; `config.inputs` → `${variables}` in its questions |
| Output         | its declared output                             | `{ verdict, because, reasoning, answers }`           |

A decision agent does not route. A Switch below the node binds `verdict` — the one
named outcome the agent's ordered rollup **rules** produced — instead of you
re-deriving those rules as edge conditions over `answers.*`. The raw answers stay
addressable (`answers.<questionId>.value`) for anything finer.

`config.source` is a ref into an upstream node's output; leave it unset to judge
the whole incoming input. The reference floats to the agent's latest published
version (or a pinned `version`) and is frozen into the run manifest at run start,
exactly like a generation agent's pointer.

#### The rule that makes a decider portable

**Providers report distributions. The engine decides.**

A `Decider` returns probabilities and nothing else. It never says "yes", never
picks a winner, never decides whether an answer was confident enough to act on.
Thresholding, the winning option, a scale's weighted index and `confidence` are
all computed by `resolveVerdicts` in `src/engine/decision.ts`. Three things fall
out of that split, and they are the reason to respect it in your adapter:

- a provider that only reports a distribution is a **complete** provider;
- two providers' `confidence` values are comparable, so a threshold an author set
  against one still means the same thing against the other;
- swapping providers cannot silently move a threshold, because no provider ever
  saw one.

`confidence` is the **margin between the top two probabilities**, on one scale
for every question type and every provider. For a binary that works out as
`|p − 0.5| × 2`, so a confidence floor written against a yes/no question keeps
its meaning when the question later becomes a `category`.

#### Option A — toggle it on over your existing chat models

If you have no decision endpoint, you do not have to go without. One flag and
`defineWfConfig` synthesizes all three hooks over your own `getModel` /
`listModels` / `listProviders`, using `createChatDecider` (structured output, one
generation per batch):

```ts
export const wfConfig = defineWfConfig<HostDeps>({
  // …the rest of your config
  decisionsViaChatModels: true,
})
```

Models **known** to lack structured output are filtered out; the rest are offered
marked `calibrated: false`, and the editor says so on the agent. It is opt-in
rather than a default on purpose: an emulated decider's probabilities are a chat
model's self-report, every threshold an author sets is a threshold on those
numbers, and a deployment that hasn't thought about that shouldn't quietly
acquire them. Setting the flag **and** `getDecider` is a construction error, not
a silent preference.

The flag fills in the config's hooks, which is everything decision agents and the
**eval check** need.

#### Option B — provide a real decision provider

Three hooks, all-or-nothing (`defineWfConfig` refuses a partial set: a factory
with no catalog is an agent the author can't configure, a catalog with no factory
is a dropdown that resolves to nothing at run time):

```ts
export const wfConfig = defineWfConfig<HostDeps>({
  // …the rest of your config
  getDecider: (modelId, ctx) =>
    createMyDecider({ apiKey: (ctx.env as HostEnv).DECISION_API_KEY, modelId }),
  listDecisionModels: () => [
    {
      id: 'my-provider:judge-1',
      label: 'Judge 1',
      providerId: 'my-provider',
      questionTypes: ['boolean', 'category', 'scale'],
      // True only if the numbers are genuinely calibrated rather than a model's
      // self-report — it is what the editor badges, and what tells an author
      // what kind of 0.8 they just typed.
      calibrated: true,
    },
  ],
  listDecisionProviders: () => [
    { id: 'my-provider', label: 'My Provider', kind: 'native' },
  ],
})
```

And the adapter itself — the only place your vendor's vocabulary exists:

```ts
// your-host/src/decider.ts
import type { Decider, DecisionAnswer, DecisionQuestion } from '@stevepeak/007'

export function createMyDecider(opts: { apiKey: string; modelId: string }): Decider {
  return async (request) => {
    const res = await fetch('https://api.example.com/v1/decisions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: opts.modelId,
        state: request.state, // a string, or any JSON value
        questions: request.questions.map(toVendorQuestion),
      }),
    })
    if (!res.ok) throw new Error(`decisions failed: ${res.status}`)
    const body = (await res.json()) as VendorResponse
    return {
      // What ACTUALLY answered — a floating id like `latest` drifts, and the run
      // record wants whatever answered, not what you asked with.
      modelId: body.model,
      answers: request.questions.map((q) => toAnswer(q, body.answers[q.id])),
      usage: { inputTokens: body.usage?.in, outputTokens: body.usage?.out },
    }
  }
}
```

Four things to get right in `toAnswer`, each of which fails quietly if you don't:

1. **Answer with the question's own keys.** Providers often index a scale's
   distribution by ordinal (`{"0": 0.1, "1": 0.9}`) or return a separate legend.
   Map those back through the question's `levels` array — through the ORDER, not
   through the legend's labels, which collide the moment two levels share a
   description. A distribution whose keys the question never declared is dropped,
   and every answer then resolves to the first choice while looking healthy.
2. **Preserve the question's order** for a `scale`. The order *is* the scale:
   `resolveVerdict` computes the weighted index positionally, so an answer
   returned in a different order produces a plausible number that is simply
   wrong. (The engine re-aligns to the question, so getting this right is about
   not fighting it.)
3. **Report `confidence` only if you genuinely have one.** Leave it undefined and
   the engine derives the margin. Inventing one — or passing through a chat
   model's self-rating — is your adapter quietly disagreeing with every other
   provider about what the number means.
4. **Answer every question you were asked, with the type it was asked as.**
   `resolveVerdicts` throws on a missing or mistyped answer rather than skipping
   it, because a skipped question reaches a downstream comparison as `undefined`
   — and `undefined >= 0.5` is `false`, so a Branch routes with total confidence
   having been told nothing.

Optionally set `maxQuestionsPerCall` on the returned function (`Object.assign`)
and the engine chunks a larger request rather than failing. Leave it off when
your provider caps by tokens rather than by question count — a made-up number
there splits requests that would have fit while still failing the ones that
don't.

#### Calibrated eval grading

With a decider wired, a scored Goal check can be graded by it: in the eval
editor, switch **Graded by** to *A calibrated decider*. The check stores the raw
probability beside `pass`, which is the reason to prefer it — `0.52` and `0.99`
are both a pass, and only one of them is worth a second look. The threshold is
yours (default `0.5`), the rubric is put to the model **as the question itself**,
so phrase it so that "yes" means the row passed.

---

### Inline references (optional) — `referenceKinds`

Let agents write clickable references into their answers — "open this record",
"jump to this passage" — without any author learning a link syntax. The host
declares the KINDS once; an agent opts in per kind in its editor (References
section, text-output agents only).

```ts
import type { ReferenceKind } from '@stevepeak/007/references'

const recordKind: ReferenceKind = {
  id: 'record', // written into links: [a-z][a-z0-9_-]*
  label: 'Record',
  description: 'A stored record. Opens in the side panel.', // editor copy
  guidance: 'Reference every record you relied on; the id is the `recordId` of a search result.', // told to the model
  anchor: 'The `partId` of the passage, when you have one.', // optional
  quote: true, // allow a verbatim excerpt
  example: { id: 'rec-123', anchor: 'p2', quote: 'the exact words', label: 'Order history' },
}

defineWfConfig({ /* … */ referenceKinds: [recordKind] })
// and on a tool that hands out record ids:  produces: ['record']
```

The grammar is a plain markdown link, so un-decorated surfaces still read fine:
`[label](#ref:<kind>/<id>[/<anchor>] "<quote>")`. For an opted-in agent the
engine:

1. appends a generated "Referencing sources" section (grammar + each kind's
   `guidance` + example) after the author's system prompt;
2. checks every reference against what the generation actually SAW — its
   interpolated prompt (so an upstream agent's references bound into it are
   valid), its messages, and every tool result — and unwraps any other to its
   plain label, logging a `warn`;
3. returns `{ text, references }`: the structured `references[]` can be bound
   by downstream nodes like any output field.

`@stevepeak/007/references` is dependency-free (`parseReferences`,
`stripReferences`, `referenceHref`, …): render chips in the host UI, or strip
references before text leaves for a surface that can't show them.

### Managing agents/workflows: the spec CLI (recommended over seed files)

Agents, workflows and evals are edited in the UI and live in D1. To move that
state into version control and between environments (local ↔ prod, or another
host project) — instead of hand-writing seed files — the SDK ships `wf-spec`, an
import/export CLI over slug-keyed JSON **spec files** (`specs/*.json`). Export
pulls the DB into `specs/`, import reconciles `specs/` back into any DB, diff is
a drift guard. See **`docs/sync.md`** for the full reference.

For AI/agent workflows, drop **`docs/wf-spec-sync.mdc`** into the host repo's
`.claude/rules/` (adjust the host-specific paths) so agents know to edit in the
UI, `export` into `specs/`, and only touch production when explicitly asked.

### Seed helper (legacy — prefer the spec CLI above)

To auto-provision the workspace's first workflow, ship a seed that assigns a
template graph to a trigger kind, using SDK storage primitives. Assignment is
one workflow per trigger kind per database — there is no tenant argument:

```ts
import {
  resolveAssignedVersion,
  createWorkflow,
  assignWorkflow,
  type WfDb,
} from '@stevepeak/007'

export async function seedChatWorkflow(db: WfDb) {
  const existing = await resolveAssignedVersion(db, {
    triggerKind: 'chat_message',
  })
  if (existing) return existing
  const { workflowId, versionId } = await createWorkflow(db, {
    name: 'Chat',
    graph: CHAT_TEMPLATE, // a valid WorkflowGraph
  })
  await assignWorkflow(db, {
    triggerKind: 'chat_message',
    workflowId,
  })
  return { workflowId, versionId }
}
```

The template graph is plain JSON validated by `workflowGraphSchema`; see the
README's **graph model** section for the node shapes (`trigger → agent → output`).

---

## 3. Step 2 — storage & D1 migrations

The SDK owns the `wf_*` tables (defined under `src/storage/schema-*.ts`, barrelled
by `schema.ts`). The core set is the workflow/agent lifecycle — `wf_workflow`,
`wf_workflow_version`, `wf_workflow_draft`, `wf_agent`, `wf_agent_version`,
`wf_agent_draft`, `wf_workflow_assignment` — plus the run tables `wf_run`,
`wf_run_step`, and `wf_run_log`. Later slices add models (`wf_model`,
`wf_model_provider`), evals (`wf_eval_set`, `wf_eval_row`, `wf_eval_run`,
`wf_eval_result`), and feedback (`wf_feedback`). Workflows and agents share one
lifecycle shape (entity + 1:1 editable draft + immutable published versions). All
tables use **opaque text identity** (no foreign keys into your tables), and the
SDK never reads or writes a non-`wf_` table — so it is fully self-contained. The
generated SQL lives in `migrations/` (append-only; regenerate with
`bun run db:generate`).

> **Give the SDK its own D1.** Because it is self-contained, the `wf_*` tables
> _can_ sit in a host's database — but don't. Two reasons, in order of how much
> they will hurt:
>
> 1. **Migration ledgers collide.** D1 tracks applied migrations in a single
>    `d1_migrations` table per database. Point two Drizzle migration sets at one
>    database and they share that ledger while numbering independently from
>    `0000_`. Drizzle's random filename suffixes come from one word list, so two
>    sets will eventually generate the same name — at which point the ledger
>    reports an unapplied migration as already applied and the schema silently
>    diverges. Nothing warns you.
> 2. **Write contention and blast radius.** D1 is SQLite: one writer per
>    database. `wf_run_step` and `wf_run_log` are the highest-volume writes the
>    SDK makes, and they will contend with your user-facing queries. A separate
>    database also means the SDK's 10 GB ceiling, backups, and read replication
>    are yours to tune independently — and that a bad `wf_*` migration cannot
>    reach your data.
>
> Cost is not a factor: D1 bills on rows read/written and total storage, not per
> database.

The generated SQL lives in this repo's `migrations/` dir. **Applying it is the
host's job.** This repo's CI only validates (lint/typecheck/test) and never
touches a database — the committed `wrangler.jsonc` carries generic placeholders,
so no specific host's Cloudflare IDs or secrets ever live in this (potentially
public, multi-consumer) repo. Wire it up in your **host** repo instead.

### Setup: apply the `wf_*` migrations from your host (recommended)

Assumes you consume this SDK as a git submodule (mounted at, say,
`packages/wf-sdk`) or vendored dir; adjust paths to match.

**1. Create a D1 for the SDK** — `wrangler d1 create your-wf-db` — then **add a
host-owned wrangler config** next to your host glue (e.g.
`packages/wf-host/wrangler.jsonc`). It binds that D1 with real IDs — safe because
it lives in your **private** host repo — and points `migrations_dir` at this
package's `migrations/`. `migrations_dir` is resolved relative to this file:

```jsonc
// packages/wf-host/wrangler.jsonc  (../wf-sdk == the submodule mount)
{
  "account_id": "<your-account-id>",
  "name": "wf-sdk-migrations", // not a deployable Worker; migrations-only
  "d1_databases": [
    {
      // WF_DB, not DB — your Workers generally need their own database in the
      // same request, so the two bindings must not share a name.
      "binding": "WF_DB",
      "database_name": "your-wf-db", // dedicated to the SDK; see the box above
      "database_id": "<your-wf-db-id>",
      "migrations_dir": "../wf-sdk/migrations",
    },
  ],
}
```

**2. Apply from your host's CI** with your host's own secrets. If the SDK is a
submodule, the checkout **must** fetch it (else `migrations/` is empty):

```yaml
# host repo .github/workflows/*.yml — gate on your deploy branch
- uses: actions/checkout@v4
  with:
    submodules: recursive # required, or migrations_dir is empty
- uses: ./.github/actions/setup # your normal install (bun/pnpm/npm ci)
# Invoke the workspace-hoisted wrangler with YOUR package manager — NOT
# cloudflare/wrangler-action. See the caveat below.
- name: Apply wf_* D1 migrations
  working-directory: packages/wf-host
  env:
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }} # HOST repo secret
    CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }} # HOST repo secret
  run: bunx wrangler d1 migrations apply your-db --remote
```

The only secrets needed are your host's existing `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` — set them on the **host** repo, never here.

> ⚠️ **Caveat (`cloudflare/wrangler-action` + workspace deps):** don't reach for
> `cloudflare/wrangler-action` here unless your host-glue package declares
> `wrangler` as a direct dependency. When the action can't find a local wrangler
> it falls back to `npm i wrangler@<pinned>` **in `workingDirectory`**, and npm
> cannot parse a monorepo host package's `workspace:*` deps — it fails with
> `npm error code EUNSUPPORTEDPROTOCOL / Unsupported URL Type "workspace:"`. The
> `wrangler-action` you may have for _other_ steps works only because those
> packages happen to declare wrangler directly. Running the hoisted binary via
> your own package manager (`bunx wrangler …`, `pnpm exec wrangler …`) sidesteps
> the npm shell-out entirely. wrangler reads `CLOUDFLARE_API_TOKEN` /
> `CLOUDFLARE_ACCOUNT_ID` from the env, so no extra flags are needed.

**3. Local dev:** point wrangler at the same config against your local D1:

```sh
wrangler d1 migrations apply your-db --local \
  --persist-to .wrangler/state --config packages/wf-host/wrangler.jsonc
```

> ⚠️ **Shared local D1 across processes.** In dev the data route (web, running
> under `next dev`/OpenNext miniflare) and the workflows Worker (`wrangler dev
--persist-to X`) are **separate processes** that must open the **same** local
> SQLite, or the editor writes rows the runtime can't see (and vice versa).
> Miniflare keys local D1 by `database_id`, so both bindings need the **same
> id**, and the web side must be pointed at the Worker's persist dir — with
> OpenNext that's `initOpenNextCloudflareForDev({ persist: { path: X + '/v3' } })`
> in `next.config` (note the `v3` segment asymmetry: `wrangler --persist-to X`
> writes under `X/v3/…`, but `getPlatformProxy({ persist: { path } })` treats
> `path` as the already-`v3` root). Apply the migrations against that shared dir
> once, before either process reads it (a one-shot task in your dev orchestrator
> works well). Symptom when it's wrong: an empty editor or "no such table:
> wf_workflow" despite a Worker that boots fine.

**Regenerating** after a schema bump (edit `src/storage/schema.ts`):
`bun run db:generate` inside this package (drizzle-kit; needs no credentials),
then commit the new SQL here and let the host apply it.

> ⚠️ **Two migration sets, two databases.** Your host almost certainly has its
> own migrations dir. You cannot put two `migrations_dir` on one binding, so the
> `wf_*` migrations always need a **separate** config + `apply` step (exactly
> step 2 above). Point that step at the SDK's own database — then each set owns
> its own `d1_migrations` ledger and the collision described at the top of this
> section cannot happen. Worked example: a host runs two `apply` steps in its
> `deploy-migrations` job, one for its app config → `newco-db`, one for the wf
> config → `newco-wf`, and wraps both in a single `bun run db:migrate`.
>
> **Migrating from a shared database?** The order that matters is: create the new
> D1 and apply the migrations to it _first_ (inert — nothing reads it yet), then
> deploy the `WF_DB` binding, and only then ship code that reads `env.WF_DB`. A
> binding with no reader is harmless; a reader with no binding is
> `createWfDb(undefined)` and a live outage. Copy the data with a data-only
> `wrangler d1 export --table wf_… --no-schema` into
> `wrangler d1 execute <new-db> --file=` (there is no `d1 import`), and **never
> copy the `d1_migrations` rows** — the new database already has its own correct
> ledger. Leave the old `wf_*` tables in place until you are confident, then drop
> them; while they exist, resist adding a `env.WF_DB ?? env.DB` fallback, which
> would silently read and write the stale copy.

You can also **skip CI** and apply manually via this package's `db:migrate`
script — fill the `wrangler.jsonc` placeholders with real IDs first, or pass
`--config` to your host config as in step 3.

> 🔌 **Injecting the host DB (keep this package generic).** This package is a
> submodule shared across companies, so its `db:migrate[:local]` scripts must not
> hardcode any one host's D1. They read three optional env vars (with defaults)
> and, before doing so, source an optional `../../.wf-migrate.env` at the **host
> repo root** — so both the shipped `.githooks/post-merge` and a manual
> `cd packages/007 && bun run db:migrate:local` pick up the same target:
>
> | var            | default                 | meaning                                                   |
> | -------------- | ----------------------- | --------------------------------------------------------- |
> | `WF_D1_NAME`   | `WF_DB`                 | D1 name **or binding** to migrate                         |
> | `WF_D1_CONFIG` | `./wrangler.jsonc`      | wrangler config providing that binding + `migrations_dir` |
> | `WF_D1_STATE`  | `../../.wrangler/state` | local persist dir (repo-root state)                       |
>
> Paths are **relative to `packages/007`** (the CWD the scripts run in). Point
> `WF_D1_CONFIG` at a host config whose `migrations_dir` resolves back to this
> package's `./migrations` — `migrations_dir` is resolved relative to that config
> file, not the CWD. The host keeps `.wf-migrate.env` gitignored in its own repo;
> nothing host-specific is committed here. Examples:
>
> ```sh
> # newco/.wf-migrate.env   (apps/workflows binds WF_DB → newco-wf, migrations_dir → 007)
> export WF_D1_NAME=WF_DB
> export WF_D1_CONFIG=../../apps/workflows/wrangler.jsonc
> export WF_D1_STATE=../../.wrangler/state
>
> # otherco/.wf-migrate.env (packages/db/wrangler.wf.jsonc binds WF_DB → otherco-wf, migrations_dir → ../007/migrations)
> export WF_D1_NAME=otherco-wf
> export WF_D1_CONFIG=../../packages/db/wrangler.wf.jsonc
> export WF_D1_STATE=../../.wrangler/state
> ```
>
> ⚠️ This file is **gitignored in the host repo**, so a change to which database
> the wf migrations target cannot reach a teammate through a pull. If
> `bun run db:migrate:local` inside this package starts writing an unexpected
> database, a stale `.wf-migrate.env` is the first thing to check. Committing a
> `.wf-migrate.env.example` alongside it makes the current value discoverable.
>
> With no `.wf-migrate.env` present the scripts fall back to this package's own
> placeholder `wrangler.jsonc`, which is a template only — fill it in, or (better)
> inject a host config as above.

> 💡 **Auto-apply on `git pull` (local convenience).** So teammates don't run
> stale schemas after pulling, wire a `post-merge` git hook that applies new
> local migrations only when the merge touched a `migrations/` dir:
>
> - **This package (a submodule):** hooks live in the submodule's git dir, so
>   drop `.githooks/post-merge` and activate it once per clone with
>   `git config core.hooksPath .githooks` (run inside the submodule). The hook
>   runs `bun run db:migrate:local` when `migrations/` changed.
> - **The host repo:** if it uses Husky, add `.husky/post-merge` — no per-clone
>   config needed (Husky wires `core.hooksPath` on `bun install`). Gate it on the
>   host's own migrations dir and run that package's `db:migrate:local`.
>
> Both guard on `git diff-tree ORIG_HEAD HEAD` so ordinary pulls stay fast, and
> `wrangler d1 migrations apply --local` is idempotent (only the missing
> migrations run). Note a parent-repo pull that only bumps the submodule pointer
> won't fire the submodule's hook — apply `wf_*` migrations after
> `git submodule update` in that case.

Get a `WfDb` handle from a D1 binding inside the request/step path:

```ts
import { createWfDb } from '@stevepeak/007/storage'
const db = createWfDb(env.WF_DB) // never at module load — a request binding
```

---

## 4. Step 3 — the workflows Worker (Cloudflare runtime)

In a Worker, build the durable graph interpreter from your config and export it
plus the `RunRoom` DO:

```ts
// apps/workflows/src/index.ts (or your equivalent)
import { wfConfig, type HostDeps } from 'your-host'
import { startGraphRun } from '@stevepeak/007/cloudflare'
// Durable classes from the Worker-only `/runtime` subpath (they import
// `cloudflare:workers`). This is the ONE place that subpath may be imported.
import {
  makeGraphWorkflow,
  RunRoom as RunRoomImpl,
} from '@stevepeak/007/cloudflare/runtime'

// makeGraphWorkflow is generic over <TDeps, Env> so it satisfies any wrapper's
// (env: Env) signature (e.g. a Sentry instrumenter).
export const GraphWorkflow = makeGraphWorkflow<HostDeps, Env>(wfConfig)
export const RunRoom = RunRoomImpl

// Expose a way to start runs — RPC (WorkerEntrypoint) and/or an HTTP route.
export default {
  async fetch(req: Request, env: Env) {
    if (req.method === 'POST' && new URL(req.url).pathname === '/graph-runs') {
      const input = await req.json()
      return Response.json(await startGraphRun(env, input))
    }
    // GET /runs/:id/ws, /runs/:id/stream are served from the RUN_ROOM DO
  },
}
```

`startGraphRun(env, input)` (`src/cloudflare/start-run.ts`) requires these exact
binding names on `env`:

```ts
interface GraphRunBindings {
  WF_DB: D1Database
  RUN_ROOM: DurableObjectNamespace<RunRoom>
  GRAPH_WORKFLOW: Workflow<GraphWorkflowParams>
  // Optional deploy-time pins, recorded on every run it creates (top-level,
  // iteration item, callee) as wf_run.host_release / sdk_release — so a failed
  // run can say whether it predates a fix. Leave unset in local dev.
  WF_HOST_RELEASE?: string // e.g. the host repo's git sha
  WF_SDK_RELEASE?: string // e.g. `git rev-parse HEAD:packages/007`
}
```

Pin them at deploy rather than in `wrangler.jsonc`:

```sh
wrangler deploy \
  --var "WF_HOST_RELEASE:$(git rev-parse HEAD)" \
  --var "WF_SDK_RELEASE:$(git rev-parse HEAD:packages/007)"
```

Its input:

```ts
type StartGraphRunInput = {
  workflowVersionId: string // already tenant-authorized when you resolved it
  triggerKind: string
  triggerInput: unknown // validated against your trigger's inputSchema
  subjectId?: string
  correlationId?: string // carry your org/tenant scope here if a tool needs it
  promptVariables?: Record<string, string | undefined>
  label?: string
}
// returns { runId, workflowRunId, instanceId }
// (there is no `tenantId` anywhere — tenant isolation is which D1 database this
//  Worker is bound to; the run is keyed by workflowVersionId.)
```

`workflowRunId` is the `wf_run.id` — poll it via `getRun`, or key the UI's
`RunViewer` on it. `runId` is the `RunRoom` address for live WebSocket/SSE.

### wrangler bindings

```jsonc
// apps/workflows/wrangler.jsonc
{
  "workflows": [
    {
      "name": "graph-workflow",
      "binding": "GRAPH_WORKFLOW",
      "class_name": "GraphWorkflow",
    },
  ],
  "durable_objects": {
    "bindings": [{ "name": "RUN_ROOM", "class_name": "RunRoom" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RunRoom"] }],
  // Two: your own app database, plus the SDK's dedicated one (see §3).
  "d1_databases": [
    { "binding": "DB", "database_name": "your-db", "database_id": "…" },
    { "binding": "WF_DB", "database_name": "your-wf-db", "database_id": "…" },
  ],
}
```

Secrets are per-Worker, so anything BOTH runtimes read has to be set twice with
the same value — `WF_CONNECTOR_KEY` most of all, since the web Worker encrypts a
connector credential and this one decrypts it mid-run (§5c).

### Scheduled catalog refresh (cron)

Two catalogs are cached in `wf_*` and go stale on their own: each model
provider's `/models` (`fetchModelCatalog`, §2) and each connector's tool list
(§5c). The Refresh buttons re-read them on demand; a **cron trigger** keeps them
current without anyone pressing one. The SDK owns the pass, your Worker owns the
schedule:

```jsonc
// wrangler.jsonc — every three hours
"triggers": { "crons": ["0 */3 * * *"] },
```

```ts
import { refreshAllCatalogs } from '@stevepeak/007/server'
import { createWfDb } from '@stevepeak/007/storage'

export default {
  // Awaited, not `waitUntil` — a scheduled invocation lives as long as this
  // promise.
  async scheduled(_controller: ScheduledController, env: Env) {
    await refreshAllCatalogs({
      config: wfConfig,
      db: createWfDb(env.WF_DB),
      env,
    })
  },
}
```

If the Worker already serves other schedules, branch on `controller.cron`.

The same pass also deletes expired connector OAuth attempts
(`wf_connector_oauth_state` rows a user abandoned mid-connect). They are
single-use and can never be consumed once expired.

- **It runs wherever the secrets are.** `env` is handed to `fetchModelCatalog`
  and `resolveConnectorSecret`, so the Worker with the cron needs the provider
  API keys and `WF_CONNECTOR_KEY`. With no `fetchModelCatalog` the model half is
  skipped; with no connector key the connector half is.
- **Nothing is auto-enabled.** New models still arrive disabled. A new connector
  tool reaches only agents that attached the whole connector (`mcp:<id>:*`),
  exactly as with a manual Refresh.
- **One failure costs nothing else.** Each provider and connector is tried on
  its own; a failure goes to `config.logger.error` and into the returned report
  (`{ models, connectors }`, each entry `ok: true | false`).
- **Disabled connectors are skipped**, and connectors are read with the
  workspace credential.
- **The activity feed stays quiet.** A connector pass writes a `system` change
  row only when tools were added, updated, withdrawn or drifted.

Skip the cron and everything still works — the catalogs just move only when
someone presses Refresh.

If your web Worker starts runs, add a **service binding** from web → workflows
(this repo calls it `WORKFLOWS`) and call `startGraphRun` over RPC, falling back
to `POST /graph-runs` in local dev. For that fallback, don't hand-roll the fetch —
use `createHttpGraphRunClient({ baseUrl })` (from `@stevepeak/007/cloudflare`),
which implements the `WfGraphRunClient` interface so the binding and the HTTP
client are interchangeable at the call site.

> 🔁 **Expose a generic `startGraphRun` RPC method — the editor's Retry and Eval
> buttons need it.** Two SDK host hooks in the data-API route (§5) —
> `retryRun` and `startEvalRun` — resolve a run to a **specific
> `workflowVersionId`** and hand it back with the full option set (`resumeFromRunId`
> for resume; `simulate`/`isEval`/`fixtures`/`freezeTools`/`agentOverride` for
> evals). They can't go through a trigger-based `startRun(triggerKind, …)`, which
> resolves the version _for_ you. So the workflows Worker should expose a thin RPC
> method that forwards straight to the SDK helper:
>
> ```ts
> class WorkflowsService extends WorkerEntrypoint<Env> implements WorkflowsRpc {
>   // …startRun(triggerKind, input, opts) for your own feature triggers…
>
>   /** Start a specific version with the full option set (retry/resume/eval). */
>   async startGraphRun(input: GraphRunInput): Promise<GraphRunResult> {
>     return await startGraphRun(this.env, input) // @stevepeak/007/cloudflare
>   }
> }
> ```
>
> `GraphRunInput` mirrors the SDK's `StartGraphRunInput` (redeclare it on your RPC
> contract so the wire type stays decoupled from SDK internals). Return the
> **`workflowRunId`** (`wf_run.id`) from the hooks — that's the id the run viewer
> routes by and `getRun` reads; `runId` is the RunRoom address and would 404 if
> you navigated to it. See this repo's `packages/wf-host/src/rpc.ts` +
> `apps/workflows/src/index.ts` for the worked pair. (Add a matching HTTP route —
> `POST /graph-runs` taking the raw `GraphRunInput` — for the `next dev` fallback.)

---

## 5. Step 4 — the data API route (editor/run-viewer backend)

Mount **one POST route** that the UI talks to. `createWfSdkHandlers` dispatches
every `WfDataClient` method; you supply the D1 handle (the workspace) and gate
the route with your own auth. The SDK stays auth-free — it never trusts identity
from the client; the only thing it reads back is an optional `{ userId }` for
attribution (who created/published a version).

This route runs **in the host web app**, against the web app's **own D1 binding**
to the same database the workflows Worker uses (bind it in the web app's
`wrangler.jsonc` too — it's a plain D1 read/write path, available in `next dev`
via miniflare). Do **not** proxy this data plane to the workflows Worker: only
run-_starting_ needs the cross-Worker service binding (§4, §7); the editor/
run-viewer only needs D1. Tunnelling it through the Worker forces a dev-only HTTP
endpoint you'd have to re-secure — avoid that. (If you were pushed toward a proxy
by a `cloudflare:workers` crash when importing `wfConfig`, that's the
barrel-import trap — fix it per §0, don't work around it.)

```ts
// apps/web/app/api/wf/route.ts
import { createWfSdkHandlers } from '@stevepeak/007/server'
import { createWfDb } from '@stevepeak/007/storage'
import { wfConfig } from 'your-host'

export const POST = createWfSdkHandlers({
  // Uses listModels + listProviders + toolRegistry (editor dropdowns), triggers
  // (the create-workflow event picker) and the optional fetchModelCatalog /
  // fetchProviderBudget hooks. Passing the whole wfConfig is fine.
  config: wfConfig,
  resolveDb: (req) => createWfDb(getEnv().DB), // the tenant's workspace database
  resolveContext: async (req) => {
    const session = await getSession(req.headers) // your auth — gate access here
    if (!session) throw new Error('Unauthorized')
    return { userId: session.user.id } // attribution only; no tenant field
  },
  // Your live bindings. REQUIRED if any config hook reads a key out of ctx.env —
  // listModels/listProviders, fetchModelCatalog (Refresh) and
  // fetchProviderBudget (the budget cards) all receive this as their env. Omit it
  // and those see `env: undefined`.
  resolveEnv: () => getEnv(),
  // Optional: AI-generated changelog for the publish dialog. Omit → heuristic
  // structural summary. Use wfConfig.getModel to stay within the injection contract.
  summarizeChanges: async ({ previousGraph, nextGraph, ctx }) => {
    /* generate a one-line note; race an 8s timeout against a fallback */
    return 'Updated workflow.'
  },
})
```

- **The route gate is your security boundary.** The SDK is single-workspace per
  database, so isolation is which D1 `resolveDb` returns plus whatever auth you
  put in front of the route — not an SDK-level tenant filter. `resolveContext`
  returns only `{ userId? }`, used to attribute edits (`created_by`/
  `published_by`), never to scope reads.
- **`resolveDb` → `WfDb`** per request. In dev, gate it once with
  `assertWfSchema(db)` (from `@stevepeak/007/storage`) — it throws a
  migrate-me hint if the bound D1 has no `wf_*` tables, turning an unmigrated
  database from a confusing empty-editor symptom into a clear error.
- The wire protocol is `{ method, params }` over POST; the full method set is the
  `WfDataClient` interface in `src/server/protocol.ts`.
- **Typecheck:** this route imports SDK source (`createWfDb`, `createWfSdkHandlers`,
  and your `wfConfig`) that references ambient Cloudflare globals (`D1Database`,
  `R2Bucket`, `Ai`). Add `@cloudflare/workers-types` to your host **web app's**
  tsconfig `types` (it coexists with the DOM libs under `skipLibCheck`, since the
  app runs on the Workers runtime via OpenNext), or `tsc` fails with
  `Cannot find name 'D1Database'`. Keep it out of the browser bundle by scoping it
  to this app's config, not the shared base.

### 5a. Run-execution hooks (Retry, Evals, the two playgrounds)

The config above stands up the editor + run viewer, but four features stay
**dark** until you wire their optional hooks — and if the UI reaches one that
isn't wired, `createWfSdkHandlers` answers with `"… is not configured for this
host."` (the SDK's `requireHook` guard). They split into two kinds by _what
runtime binding they need_:

| Hook                                   | What it does                                  | Where it must run                                                         |
| -------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------- |
| `retryRun`                             | Run viewer's **Retry** (restart / resume)     | **Workflows Worker** — needs `GRAPH_WORKFLOW` / `RUN_ROOM` to start a run |
| `startEvalRun`                         | **Evals** — start one graded sample run       | **Workflows Worker** — same durable bindings                              |
| `runAgentPreview`                      | Agent editor **playground** (tools simulated) | **In-process** — needs only the model seam (`config.getModel`)            |
| `runToolPreview` + `toolContextFields` | Tool detail **playground** (real execution)   | **In-process** — needs the tools' _real per-run deps_ (`buildRunDeps`)    |

> ⚠️ **The default `createWfSdkHandlers` config wires none of these.** Omitting
> them isn't an error at mount time — the data plane (editor, lists, run viewer)
> works fine — so it's easy to ship a host where Retry, Evals, and both
> playgrounds silently 500 on first click. Wire all four (below), or consciously
> decide to leave a feature off.

**Run-starting hooks → delegate to the Worker's `startGraphRun` RPC (§4).** The
SDK resolves the run to a concrete `workflowVersionId` and hands you a
descriptor; you forward it and return the `workflowRunId`:

```ts
retryRun: async ({ mode, source }) => {
  const resume = mode === 'resume'
  const started = await getWorkflowsClient().startGraphRun({
    workflowVersionId: resume
      ? source.originalVersionId
      : (source.latestVersionId ?? source.originalVersionId),
    triggerKind: source.triggerKind,
    triggerInput: source.triggerInput,
    subjectId: source.subjectId ?? undefined,
    correlationId: source.correlationId ?? undefined,
    resumeFromRunId: resume ? source.runId : undefined,
  })
  return { runId: started.workflowRunId } // wf_run.id — NOT started.runId (RunRoom addr)
},
startEvalRun: async ({
  workflowVersionId, triggerKind, triggerInput, promptVariables,
  fixtures, freezeTools, modelId, promptBody, configOverride,
}) => {
  const started = await getWorkflowsClient().startGraphRun({
    workflowVersionId, triggerKind, triggerInput, promptVariables,
    simulate: true,   // neutralize write tools
    isEval: true,     // hide from the Runs explorer
    fixtures,         // stub read tools
    freezeTools,      // synthesis mode (agent answers from seeded messages)
    label: 'Eval run',
    // `modelId`/`prompt` are the matrix axes; `config` is the agent editor
    // running its goals against an UNSAVED draft (nothing published).
    agentOverride: modelId || promptBody || configOverride
      ? { modelId, prompt: promptBody, config: configOverride }
      : undefined,
  })
  return { wfRunId: started.workflowRunId }
},
```

**Playground hooks → run in-process with the SDK helpers.** `executeAgentPreview`
and `executeToolPreview` (from `@stevepeak/007/server`) reuse the exact node
executors a real run uses. Build a `RunContext` carrying live `env` + identity;
the agent preview simulates tools (no deps), the tool preview builds the **real**
deps via your `buildRunDeps` and executes for real:

```ts
runAgentPreview: async ({ config, input, promptVariables }) => {
  const { env } = getCloudflareContext()
  return await executeAgentPreview({
    config, input, wfConfig,
    runContext: { triggerKind: 'playground', promptVariables, env },
  })
},
// The ambient run scope the tool playground collects up front — NOT tool
// arguments (an agent never sets these); they're what the tools read from their
// per-run deps. Map each key into the RunContext identity buildRunDeps reads.
toolContextFields: [
  { key: 'organizationId', label: 'Organization',
    description: 'Scope the tool to this org; blank = unscoped.', placeholder: 'org id' },
],
runToolPreview: async ({ toolId, args, context }) => {
  const { env } = getCloudflareContext()
  return await executeToolPreview({
    toolId, args, wfConfig,
    runContext: { triggerKind: 'playground', correlationId: context.organizationId || undefined, env },
  })
},
```

**Calling an agent from app code → `runAgent`.** When your own code (a save
path, a request handler, a tool) needs ONE published agent's answer and will
wait for it, call `runAgent` from `@stevepeak/007/server`. It resolves the agent
by **slug**, runs it in-process on whichever Worker calls it (it needs only the
SDK's D1, your `wfConfig` and `env` — no Durable Object, no Workflows binding),
and records it as a real `manual` run, so the call shows up in the agent's
Recent calls, the run viewer and `draft_sample_from_run`. Unlike the playground,
nothing is simulated: tools run for real.

```ts
const { output, workflowRunId } = await runAgent({
  db: createWfDb(env.WF_DB), wfConfig, env,
  slug: 'estimate-ingredient-quantities',
  promptVariables: { lines: JSON.stringify(lines) },
  correlationId: orgId,
  hostContext: { caller: 'recipes.upsert' }, // tells direct callers apart
  timeoutMs: 10_000,                          // default; the run is failed past it
})
```

It throws on an unknown slug, an agent with no published version, a failed
model call and the timeout — treat any of them as "no answer" if the agent is
optional to your caller. The timeout is the agent's model budget too, so the
provider call is aborted at the deadline rather than left running behind it.
`onRunComplete` / `onRunFailed` fire once the run row records the outcome, as
on both engines. The run is the agent's hidden eval wrapper, so it floats to
the latest published version unless that wrapper is pinned.

> ⚠️ **In-process previews require the web Worker to hold the tools' runtime
> bindings.** `runToolPreview` runs `buildRunDeps(runContext)` and the tool's real
> `execute` **inside the web Worker**, not the workflows Worker — so the web
> Worker's `env` must carry every binding a tool reads (DB, model API keys,
> vector store, and any Cloudflare product binding like Workers `AI`). List them
> in the web app's `wrangler.jsonc` and secrets. In this repo the web Worker
> already had the DB + model secrets (the main app uses them), so the only
> addition was `"ai": { "binding": "AI" }` for the `extract_text` tool's OCR path.
> If a host can't or won't give the web Worker a tool's binding, either that tool
> is un-previewable there, or route `runToolPreview` through the workflows Worker
> over RPC instead (mirroring the run-starting hooks). The agent preview is
> unaffected — it simulates tools, so it needs only `getModel`'s key.

**Optional:** `sentryTraceUrl(traceId)` builds the run viewer's "View trace in
Sentry" deep-link (return `null` to omit it) — the host owns the URL shape since
only it knows its Sentry org/region. `releaseUrl(kind, release)` does the same
for the release chip (`host@abc1234 · sdk@def5678`): it turns the sha the host
pinned into `WF_HOST_RELEASE` / `WF_SDK_RELEASE` into a commit link, one call
per side, since only the host knows which repository each belongs to.
`evalJudgeModelId` pins which model grades `llm_judge` eval checks (defaults to
`listModels()[0]`).

### 5b. Headless access: the MCP server

The same handler options back an MCP server, so an AI client (Claude Code,
Claude Desktop) can read and — behind a scope — author agents, workflows, runs
and evals. It is a thin shell over `WfDataClient`: every call goes through the
same dispatcher as the mounted route, so it gets the same input validation, the
same `wf_change` audit log, and every host hook you wired above.

It is served over **Streamable HTTP**, as a route in your own app. It used to
ship as a stdio bin (`wf-mcp`) admitted by one shared secret, and the change
was not about transport: a stdio server runs on the reader's machine and can
only carry a credential someone put there by hand, so every caller collapsed
into one service identity and the change feed could never name a person. An
HTTP endpoint can sit behind your app's own authorization and learn who is
calling from the token.

> ⚠️ **If your host app also ships an MCP server of its own, name the two apart
> now.** They are unrelated servers with unrelated tool catalogs. "Connect the
> MCP" is otherwise an ambiguous sentence, and the wrong answer looks plausible
> right up until every call 403s. The reference host calls them "kitchen MCP"
> and "007 MCP" and keeps a table of which is which.

**Mount it behind your own auth.** `createWfMcpHandler` is a plain fetch
handler; `createLocalWfDataClient` dispatches against the handler options you
already built, with a context you supply rather than one resolved from a
cookie. Verify the caller however your app does, then hand the identity over:

```ts
// app/api/mcp/route.ts
export const POST = async (req: Request) => {
  return await requireAuth(req, async (request, claims) => {
    const userId = await resolveStaffUser(claims) // your check; throw to refuse
    const client = createLocalWfDataClient(wfSdkOptions, {
      // `source: 'mcp'` is what lets the activity feed tell an edit this person
      // made by clicking from one their AI client made on their behalf. The
      // actor is a real user either way.
      ctx: { userId, source: 'mcp' },
      req: request,
    })
    return await createWfMcpHandler({ client, write: claims.canWrite })(request)
  })(req)
}
```

Two things are worth copying from the reference host. **Dispatch in-process**
rather than POSTing to your own `/api/wf` — a self-fetch costs a subrequest per
tool call and re-derives an identity you just verified. And **let the token
decide `write`**, not the client: `write: false` means the mutating tools are
not registered at all, so a read-only session has none to be talked into
calling. Mounting a second route that demands a higher scope is the cleanest
way to make stepping up deliberate.

Clients then register a URL, with no credential to distribute:

```bash
claude mcp add --transport http 007 https://your-app.example.com/api/mcp
```

...or as an `.mcp.json` block, which now holds nothing secret:

```jsonc
{
  "mcpServers": {
    "007": {
      "type": "http",
      "url": "https://your-app.example.com/api/mcp",
    },
  },
}
```

#### Setting up the authorization

007 does not ship an authorization server — `createWfMcpHandler` takes a client
and a `write` boolean and has no opinion about where they came from. What
follows is the reference host's setup, because MCP authorization has a handful
of traps that each cost an afternoon, and none of them are 007's to fix.

It uses [Better Auth](https://www.better-auth.com)'s `mcp()` plugin, which turns
an existing auth instance into an OAuth 2.1 authorization server. Any OAuth
server works; the shape below is what the protocol requires either way.

```ts
// lib/auth.ts
import { mcp } from '@better-auth/mcp'
import { jwt } from 'better-auth/plugins'

export const MCP_RESOURCE = `${APP_URL}/api/mcp`
export const MCP_SCOPES = { read: 'wf:read', write: 'wf:write' } as const

betterAuth({
  plugins: [
    // Signs the access tokens and publishes the JWKS the MCP route verifies
    // them against. Both halves then agree with no shared secret to configure.
    jwt(),
    mcp({
      resource: MCP_RESOURCE,
      scopes: ['openid', 'profile', 'email', 'offline_access',
               MCP_SCOPES.read, MCP_SCOPES.write],
      loginPage: '/login',
      consentPage: '/oauth/consent',
      // MCP clients discover the server and register themselves — nobody hands
      // out a client id by hand. This grants nothing on its own: a client still
      // has to send a real person through login and consent, and your own staff
      // check still runs before a single tool is registered.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
    }),
  ],
})
```

Then two routes, one per scope. Splitting them is what makes stepping up to
write deliberate: an unauthenticated call to either answers `401` with a
`WWW-Authenticate` naming *that endpoint's* scope, so a client asking for the
write endpoint gets its own consent prompt in one round trip.

```ts
// app/api/mcp/route.ts        → requireMcpAuth(..., { requiredScopes: ['wf:read'] })
// app/api/mcp/write/route.ts  → requireMcpAuth(..., { requiredScopes: ['wf:write'] })
```

Point both at the **same** `resource` identifier. Deriving it from the request
URL instead makes the write endpoint its own audience, and a token minted for
the read URL is then refused for no good reason.

**Four traps, in the order they bite:**

1. **Discovery must be served at the origin ROOT.** RFC 9728 puts a protected
   resource's metadata at `/.well-known/oauth-protected-resource/api/mcp`, and
   RFC 8414 §3.1 puts an authorization server whose issuer has a path at
   `/.well-known/oauth-authorization-server/<that path>` — the path is
   *inserted*, not appended. Auth libraries typically mount their handler under
   a base path like `/api/auth` and serve discovery beneath it, so the URL your
   own `401` advertises 404s and no client can start the flow. Rewrite the root
   paths to the handler. On Next.js this must be a `next.config` rewrite, not a
   route file: the router skips dot-directories, so `app/.well-known/…` is never
   served.

2. **The consent endpoint returns `{ redirect, url }`.** Better Auth's OpenAPI
   metadata for `/oauth2/consent` advertises `redirect_uri`, which the
   implementation does not return. Read `url`. Getting this wrong fails *after*
   the consent row is written, so the symptom is a dead end on a flow that
   looks like it worked — and because consent is then remembered, a retry skips
   the screen and hides the bug.

3. **Native clients must say so.** A client registering with an
   `http://127.0.0.1` redirect URI is rejected as a web client unless it sends
   `application_type: "native"`. MCP clients do; a hand-rolled `curl` test
   won't, and the error blames the loopback URI rather than the missing field.

4. **An OAuth token proves an account, not an entitlement.** Verify the
   subject is staff before registering tools. The reference host reuses the
   exact check its browser route makes, which works unmodified because with no
   session cookie it falls back to the user's own staff edge — and a token
   caller never has a cookie.

The provider also needs its own tables (clients, consents, access and refresh
tokens, resources, and the JWKS). They belong in your app's database, not in
the 007 one: they describe *people and clients*, which is host territory, and
`wf_*` deliberately knows nothing about either.

**What a person does, once:** register the URL, run `/mcp`, choose
Authenticate. The browser opens, they are already signed in, they approve the
scopes, and the client stores and silently refreshes the token from then on.
`offline_access` is what makes that a one-time cost rather than a prompt at
every expiry.

**What it exposes.** Sixty-four tools — thirty-one reads, and thirty-three writes
registered only for a session whose token carries the write scope.

| Tool                              | Gate      | What it does                                                        |
| --------------------------------- | --------- | ------------------------------------------------------------------- |
| `get_docs`                        | read      | the manual: the TL;DR, a dictionary of node kinds and tools, engine semantics (joins, `fastTrack`, race), every node kind's config, agents, evals, limits. Pass `topic` or `query`. Also served as `wf-docs://<topic>` resources |
| `list_agents` / `get_agent`       | read      | the reusable agents, published version + unsaved draft, and the workflows referencing them. Check `kind`: a **generation** agent has a prompt, tools and an output contract; a **decision** agent has questions, verdicts and rollup rules |
| `list_agent_versions`             | read      | an agent's publish history; pass `versionNumber` for that config    |
| `list_agent_calls`                | read      | its recent REAL executions — turns, tokens, cost, per-tool counts, early stops |
| `list_workflows` / `get_workflow` | read      | the graphs, published + draft                                       |
| `list_workflow_versions` / `get_workflow_version` | read | the version history and any one published graph — what a publish changed |
| `validate_workflow_graph`         | read      | the editor's lint plus Tool-node args against the live tool catalog |
| `list_trigger_events`             | read      | how a workflow can START — the host's event kinds, their payloads and output contracts |
| `list_runs`                       | read      | run history; filter by `status` to hunt failures                    |
| `get_run`                         | read      | one run's trace — steps, errors, reasoning, tool I/O, cost. Clipped |
| `get_run_step`                    | read      | one step unclipped, by the `cursor` `get_run` showed                |
| `list_feedback`                   | read      | customer thumbs; the down rows name the run that earned them        |
| `get_feedback_context`            | read      | one complaint **plus** the run that caused it, in one call          |
| `list_insights`                   | read      | recorded investigation requests — what people want an agent to look into. Nothing runs them yet |
| `get_settings`                    | read      | the workspace runtime settings — node timeouts and retries, agent model budget, provider request timeouts, Wait polling, inline heartbeat, connector call timeout, eval limits — with defaults, allowed and suggested ranges |
| `get_key_pools`                   | read      | the API key pools (named sets of host credential labels), the default pool, and every credential label the host can serve |
| `get_tool_catalog`                | read      | every tool an agent could be given: what it does, whether it writes, and whether it is the SDK's, the host's or a connector's. Pass `toolIds` for argument schemas |
| `list_connectors`                 | read      | the third-party MCP servers we consume tools from, with connection HEALTH. Pass `connectorId` for its tools + schemas |
| `list_tool_invocations`           | read      | what one tool was really called with, across runs — args, output, failures |
| `list_models`                     | read      | the catalog, enabled-only unless asked; filter by capability/vendor/price. Pass `id` verbatim wherever one is named |
| `list_decision_models`            | read      | the DECISION models — a separate catalog from `list_models`; where a `decision_judge` check's or a decision agent's `modelId` comes from |
| `set_model_enabled`               | **write** | offer or withdraw one model workspace-wide. Refused while an agent still uses it |
| `refresh_model_catalog`           | **write** | re-read a provider's `/models`. New models arrive DISABLED            |
| `refresh_connector`               | **write** | re-read a connector's `tools/list`; reports `drifted` schemas. Grants no new trust |
| `run_tool`                        | **write** | execute one catalog tool FOR REAL — the playground. A `write`/untagged tool needs `allowWrite: true` |
| `list_changes`                    | read      | the `wf_change` feed — the only who-touched-this record             |
| `get_dashboard`                   | read      | the health rollup — failures, spend, in-flight, feedback queue      |
| `list_eval_sets` / `get_eval_set` | read      | Goals and their Samples                                             |
| `list_eval_runs` / `get_eval_run` | read      | eval results, per-check, with the `drift` block                     |
| `draft_sample_from_run`           | read      | a run → a proposed Sample, returned rather than written             |
| `create_eval_set`                 | **write** | a new Goal, target preflighted                                      |
| `update_eval_set`                 | **write** | rename, repoint, pin/unpin the target version, archive or restore a Goal |
| `upsert_eval_sample`              | **write** | write one Sample. Editing is a patch — an omitted field keeps its value |
| `delete_eval_sample`              | **write** | archive one Sample, or `restore` an archived one                    |
| `run_eval`                        | **write** | launch a sweep. Spends real model calls; returns before it finishes |
| `resume_eval_run`                 | **write** | push a sweep nothing is driving — one tick of its persisted plan     |
| `cancel_eval_run`                 | **write** | stop a sweep that is still launching cells. Keeps the verdicts it has |
| `create_agent`                    | **write** | a new agent, model/tools/capabilities preflighted. Starts at v1, referenced by nothing |
| `update_agent_draft`              | **write** | replace an agent's unsaved draft, preflighted; or restore one with `fromVersion`. Never publishes |
| `publish_agent`                   | **write** | an agent's draft → its next version. Called once without `confirm` it is a dry run naming every workflow that floats on the agent; publishing echoes the dry run's token. Refused on a stale `baseVersionNumber` or a draft that would not run |
| `discard_agent_draft`             | **write** | drop the draft; says what was lost                                  |
| `update_agent`                    | **write** | rename or restyle an agent. Cosmetic; no version created            |
| `archive_agent`                   | **write** | retire an agent. Refused while a live workflow still references it  |
| `triage_feedback`                 | **write** | acknowledge a complaint and write the staff-only resolution note    |
| `create_insight`                  | **write** | record a question for an agent to investigate. Saved as a request only |
| `update_settings`                 | **write** | change runtime settings for every run started afterwards. Out-of-range values and broken cross-field rules are rejected; `dryRun` previews; each save lands in the change log |
| `update_key_pools`                | **write** | replace the key pools document. A credential label the host lacks is rejected; `dryRun` previews; each save lands in the change log |
| `run_agent_preview`               | **write** | one throwaway run of a GENERATION agent. **Every tool simulated**   |
| `run_decision_preview`            | **write** | judge one state with a DECISION agent — verdict, which rule fired, and the raw distributions |
| `retry_run`                       | **write** | re-execute a finished run — `restart` on latest, or `resume` the original version. **Real side effects** |
| `cancel_run`                      | **write** | stop a queued or running run (and its children) before its next node; its On Failure `cancelled` arm runs after |
| `prune_runs`                      | **write** | delete settled, non-eval runs older than a cutoff, one page at a time. **Irreversible**; a dry run + `confirm` token first |
| `create_workflow`                 | **write** | a new workflow: the chosen trigger wired to an Output, published as v1 |
| `update_workflow`                 | **write** | rename, or archive/restore — archiving is how a workflow is retired    |
| `patch_workflow_draft`            | **write** | named ops on a workflow's draft — add a node, set a tool arg, an edge, a progress note, a retry policy. Reaches into iteration subgraphs. Lints the result |
| `update_workflow_draft`           | **write** | replace a workflow's draft graph outright, or roll it back with `fromVersion` |
| `publish_workflow`                | **write** | the draft → a new version. Refused on a lint error or a stale `baseVersionNumber` |
| `discard_workflow_draft`          | **write** | drop the draft; says what was lost                                  |
| `update_description`              | **write** | rewrite what a workflow, agent, Goal or Sample is *for*, or a run's triage note. Unversioned; changes nothing a run does |

**The manual travels with the server.** The server's MCP `instructions` tell
a client to call `get_docs` before authoring, and `get_docs` serves pages from
`src/mcp/docs/topics/` — compiled into the bundle, because a Worker has no
filesystem to read them from. The node-kind and tool dictionaries in it are
generated from the registry and this catalog, so they cannot drift; the prose
is held to the code by `src/mcp/docs.test.ts` (every node kind has a page, every
config key is named on it, every tool a page names exists). The pages are
host-neutral: a host's own tools are documented by their descriptions, which
`get_tool_catalog` serves.

`run_eval`, `run_agent_preview` and `run_decision_preview` are writes not
because they edit a definition but because they **spend money** — which is the
line the flag is actually drawing.

**Documenting the surface.** The table above is hand-written and will drift the
day someone adds the twenty-fifth tool, so nothing else should retype it.
`describeToolCatalog()` (from `@stevepeak/007/server`) returns the same
definitions as plain JSON — name, title, the description the model is shown, the
`readOnly` flag, and each argument's type, optionality and `.describe()` text.
Documentation only: no handler, no client, nothing callable.

The console already renders it. **MCP** is a section of `WfApp` (`<basePath>/mcp`,
a card on the hub under Feedback): the registration snippets for Claude Code,
`.mcp.json` and Claude Desktop, the env/flag table, and every tool with its real
description. The origin comes from `window.location`, the tool list from the
catalog, so the page describes the deployment it is being read on and cannot
document a server that isn't running.

**Development / Production is a picker, not two setups.** `wf-mcp` speaks stdio:
the client spawns it on the reader's own machine, so there is no deployed copy
of it and "connect to production" is one environment variable. Readers reliably
assume the opposite — a local path next to an origin looks like a local-only
recipe — so the page says it outright and lets you flip the target.

Only ONE target is ever knowable: the deployment serving the page. The other is
labelled `placeholder` and filled with `localhost:3000` or an RFC 2606
`example.com` host, and the page says which is which. Nothing here guesses a
deployed hostname or a checkout path — a plausible-looking wrong URL is worse
than an obvious stand-in, because it gets pasted. Open the page on the
deployment you want and it fills its own URL in.

Being inside the console rather than at a host route is deliberate: this is the
_workflow_ MCP, and a host that later exposes an MCP for its own product needs
that not to be the same page. The one thing the SDK cannot know is where you
mounted the endpoints, so pass `mcpPath` to `WfApp` if it is not `/api/mcp`
(the write endpoint is assumed to be that path plus `/write`):

```tsx
<WfApp basePath="/wf" path={path} navigate={navigate} mcpPath="/api/mcp" />
```

Keep the checkout path a placeholder like that one. It is per-machine — nobody
clones to the same directory — so a real path is right for exactly one reader
and silently wrong for everyone else, surfacing only as a server that never
starts.

`McpConnect` is also exported from `@stevepeak/007/ui` for a host that wants it
somewhere else. It renders no credential — only the variable's name.

**Two things are withheld on purpose**, and both are about who holds the
consequence. `publish_agent` is not in the catalog: a published version floats
into every workflow referencing that agent, so it is the one action here that
changes what customers get, and `update_agent_draft` deliberately stops one step
short of it. `create_agent` is not a way around that — creating an agent seeds a
published v1 exactly as the console's "New agent" button does, but a brand-new id
is referenced by no graph, so the version floats into nothing until someone wires
an agent node to it. (`publish_workflow` IS here, because a workflow version changes
only its own trigger — and the two ways a workflow publish went wrong in
practice were gaps a person fell through as well: a Tool node whose args had
drifted from the tool's schema, and a second author publishing from a stale
draft over the first author's fix. So it refuses while `validate_workflow_graph`
reports an error, and requires the `baseVersionNumber` the caller read, refusing
if a newer one is live.) And `run_agent_preview` does not accept `liveToolIds`, so a
previewed run touches nothing outside the process — the UI playground does offer
live tools, behind a per-tool toggle a person flips having read the warning, and
a tool call has no equivalent of that moment. Running one real tool on purpose is
`run_tool`, the playground's counterpart: a `read`-tagged tool runs on the write
surface alone, and a `write` or untagged one is refused unless the call passes
`allowWrite: true`.

**Why HTTP and not D1 directly.** `wf-spec` reaches D1 straight, and copying
that here is the tempting mistake. Direct-DB bypasses the
dispatcher, losing per-method input validation, the `wf_change` log and every
host-wired hook — and eval runs become structurally impossible, since
`startEvalRun` is a **host** hook that needs live Workers bindings and rejects
with "not configured" without them. One HTTP path keeps all ~70 methods working
identically, local or remote.

**Payloads are clipped.** A run step's `meta` carries the full LLM prompt, the
reasoning trace and every tool call's I/O; `get_run` truncates fat fields and
keeps only the newest steps, and says so where it does. Whatever it dropped is
reachable — `get_run_step` returns one step in full — so the truncation is a
narrowing, not data loss.

**The surface is a queue, not a checklist.** `WfDataClient` has ~70 methods and
the server exposes thirty-one. A tool description is prompt and a bloated
registry degrades selection, so a method earns a tool only when something that
already shipped is unusable without it — which is how `list_models` (nothing told
the model which ids `run_eval` would accept, and a composite id that loses its
`provider:` prefix 404s only after the sweep is launched), `list_changes`
(`get_eval_run` reports that the target agent was republished, and `wf_change` is
the only record of who did it — 007 keeps no per-table `updated_by`) and
`get_dashboard` (every other read answers a question you already knew to ask;
nothing answered "what is wrong right now") got in. `list_tool_invocations`,
`get_model_catalog` and `summarize_agent_changes` are on the queue and have not.

**The edit loop.** `get_eval_run` → `update_agent_draft` → `run_agent_preview`
→ `run_eval({ draftAgentId })` is the one path these tools were added to make
possible: read a graded failure, change the agent, smoke-test it for one model
call, then grade the change against every sample — all of it against the DRAFT,
so nothing a customer runs moves until a person publishes.

Two things about that loop are load-bearing and neither is obvious:

- **`draftAgentId` checks whose draft it is.** The server applies a
  `configOverride` to every cell without checking which agent the config belongs
  to — the editor can't hit that, since it only ever runs its own agent's goals,
  but one stray `setId` in a tool call would grade agent A's draft against agent
  B's samples and file the result under B, passing plausibly and about nothing.
- **A draft row is not evidence of an edit.** 007 keeps one alongside nearly
  every agent and publishing leaves it matching the version it published, so
  `draft !== null` is true almost always. Both tools therefore report
  `unsavedFields` — the config keys that actually differ from the live version —
  and say so loudly when it is empty. Without that, "ran the unsaved draft" is a
  sentence that is simultaneously accurate and useless: the caller reads it as
  evidence their change was measured when the run measured what is already live.

`update_agent_draft` reports the same diff for the opposite reason. It REPLACES
the draft, so a config re-sent with one field quietly dropped writes something
wrong that nothing else would report — the write succeeds, and the loss surfaces
later as an eval regression. Listing every field that now differs from published
turns that into something visible one line after causing it.

**Authoring evals is what the write scope is for.** `create_eval_set` /
`upsert_eval_sample` / `delete_eval_sample` let a model turn what it just read in
a trace into a Goal that runs tomorrow. Four details make generated Samples land
clean rather than half-right:

- A Sample's `input` is a discriminated union with exactly one legal variant per
  target — `task` and `conversation` agents take different shapes, and a
  workflow takes its raw trigger payload. So the target is **resolved first**:
  `create_eval_set` and `get_eval_set` both return a `target` block carrying the
  `sampleInputKind`, a ready-to-fill `inputTemplate` with the agent's declared
  `${vars}` already named, and the trigger kind read off the workflow's own
  graph. The next call needs no second lookup and no guess.
- That preflight also refuses a target that doesn't exist. `wf_eval_set.targetId`
  is an opaque string with no foreign key, so without it a hallucinated id stores
  a Goal that fails only when someone runs it.
- **Two fields are keyed against the target, so the contract carries those too.**
  `tools.byTool` is keyed by tool id and a judge's `path` addresses a field of
  the declared output — and an entry for a tool the agent doesn't have is simply
  dead, while a `path` that doesn't resolve grades `undefined` and reads as a
  wrong answer. Both validate, store and are never reported, which is the
  ART-146 failure class. So `target` also returns `toolIds` and `outputSchema`,
  and the write lints what was authored against them.
- **Editing a Sample is a PATCH.** An omitted `input` / `tools` / `checks` keeps
  what the row already holds. It used to reset them: `upsert_eval_sample({ id,
  setId, name })` — the obvious way to rename a Sample — blanked its input, its
  tools and **every check on it**, and a 0-check Sample grades as `error`, so the
  loss surfaced in the next report as an infrastructure problem rather than as a
  deleted test. Fixed at the single write boundary (`upsertEvalRow`), so the
  read-back-and-merge `update_description` was doing by hand is now the default
  everywhere. Clear a field by passing its empty value. The reply's `replaced`
  names what the call actually overwrote.

**Mining samples from real runs.** `draft_sample_from_run` converts one run into
a draft Sample and returns it without writing — the model reviews it, rewrites
the rubric, then saves it with `upsert_eval_sample`. It is a **read** tool;
only saving needs the write scope. Paired with `list_feedback`, whose thumbs-down rows
name the run whose answer a human called bad, it turns a complaint into a test.
Two layers produce different samples from the same trace: `trajectory` pins the
run's real tool results as each tool's mocked output (keyed on the same tool id
the grader looks them up under), while `synthesis` folds those results into a
seeded assistant turn and pins nothing, so the sample grades the answer alone.
Synthesis needs a thread to stage the context in, so it is refused for a `task`
agent rather than silently degraded. The seeded rubric is never the run's own
output: on a thumbs-down run that would enshrine the failure as correct, and on
any run it makes the sample a regression test for one exact phrasing. The
conversion itself lives in `eval/from-run`, shared with the run viewer's
"Create sample" button.

**Running what it wrote, and reading the report.** `run_eval` executes a Goal's
Samples for real and `get_eval_run` reads the result, which is what makes the
authoring half self-checking rather than a write-and-hope. Four things shape
those two tools:

- **It does not block.** A sweep waits up to fifteen minutes per cell, so
  `run_eval` returns the `evalRunId` the moment the umbrella run row exists
  (`onStart`) and the model polls `get_eval_run`. Same behavior as the launch
  dialog, whose report page is a poller.
- **The sweep outlives the caller.** The plan is persisted on the run row, so
  ending the MCP session mid-sweep doesn't strand it: the host's resume backstop
  drives whatever is left, exactly as it does for a closed browser tab. (This
  paragraph used to claim the opposite, which was true only before plans were
  persisted.) On a host with no backstop wired, `resume_eval_run` is the manual
  equivalent — one tick per call — and `cancel_eval_run` stops one that should
  never have been launched, keeping the verdicts it already has.
- **`error` is not `fail`.** A `fail` is the target answering wrongly; an `error`
  is the run never producing an answer to grade — provider refused, wrapper timed
  out, the circuit breaker skipped the rest. So `passRate` is computed over
  **graded** cells only and the errored ones are listed separately with their
  messages. Rolled together, an outage reads as a total regression.
- **The roll-up is complete even when the list isn't.** `get_eval_run` bounds its
  `results` at 60 rows worst-first (page with `offset`, narrow with `status` /
  `modelId` / `promptLabel`), but `summary`, `cost` and the `matrix` block are
  computed over every cell — so "which model won?" and "what did this cost?" stay
  answerable on a sweep larger than the page. `matrix` carries one row per
  model × prompt cell plus the `bestAccuracy` / `cheapest` / `fastest` winners,
  from the same arithmetic the console's grid uses (`eval/report.ts`).
- **The judge is pinnable, and worth pinning.** Unpinned it is the host's
  `evalJudgeModelId` or else whatever sorts first in the enabled catalog — so
  enabling a model can silently re-grade a whole suite, and the drift report will
  attribute the move to the agent. `run_eval`'s `judgeModelId` freezes it onto
  the plan, so every cell (including the ones a later driver picks up) is graded
  the same way.
- **Drift has two axes and they are reported apart.** `previousSnapshotHash`
  compares the Sample's own definition, so it catches an edited check and is
  structurally blind to the target agent being republished under a floating
  `targetVersion` — which changes everything under test and leaves the hash
  identical. `get_eval_run`'s `drift` answers both: `samplesEdited` and
  `agentRepublishedSinceLastRun`.

The sweep is bounded on both ends: node execution is already capped server-side
by `EVAL_NODE_EXECUTION` (7-minute timeout, no retries), concurrency is clamped
to the same 1–8 the launch dialog offers, and the tool refuses a request over 100
cells — a person picking models in a dialog sees the count before pressing Run,
and a tool call has no such moment. The orchestrator itself is `eval/run-eval`,
framework-free and shared with the dialog.

`upsert_eval_sample` passes `input` / `tools` / `checks` through unparsed — the
dispatcher validates them against the same schemas the grader reads, and its
message names the exact path that is wrong, which is what the model needs to fix
itself. On success it answers with the testing **layer** the Sample landed in
(io / trajectory / integration) and warns about combinations that store fine but
grade nothing — a check keyed on a tool the target cannot call, or a judge `path`
that names no declared field.

### 5c. Inbound: MCP connectors

The mirror image of 5b. `wf-mcp` points an outside client at YOUR deployment;
a **connector** points your deployment at an outside MCP server, and its tools
become ordinary 007 tools — pickable in an agent's tool list, droppable as Tool
nodes, visible on the Tools page, runnable in the playground. Nothing about a
particular service ships in code: a connector is a row, added in the UI at
`/connectors`. They are named apart everywhere for this reason — **Connectors is
inbound, MCP is outbound**.

Four things to wire, and the first one is the switch.

**1. An encryption key (`resolveConnectorSecret`).** Connector credentials are
the one secret the SDK persists itself — an OAuth token is minted by a user
clicking Connect and rotates on refresh, so unlike a model provider's key it
cannot live in your env. They are stored AES-GCM-encrypted under a key you
supply, on `WfSdkConfig` so BOTH runtimes see it:

```ts
// host config — read late off the live env, like resolveTelemetry
resolveConnectorSecret: ({ env }) => (env as HostEnv | undefined)?.WF_CONNECTOR_KEY,
```

Omit it and connectors are **off**: the catalog resolves to nothing, no
connector tool is registered, and the Connectors page says what to configure
rather than failing at the moment somebody presses Connect. That is deliberate —
a deployment that has not thought about key management does not get token
storage by default.

The value must be **identical on the web Worker and the workflows Worker**. The
web one encrypts at Connect time; the workflows one decrypts inside a run
(`graph-workflow` reads it per wake). A mismatch surfaces as an unreadable
credential mid-run, not as a config error at startup. Generate it with
`openssl rand -base64 32` and set it on each Worker:

```bash
openssl rand -base64 32          # once — the same value for both
wrangler secret put WF_CONNECTOR_KEY --config apps/web/wrangler.jsonc
wrangler secret put WF_CONNECTOR_KEY --config apps/workflows/wrangler.jsonc
```

Rotating the key loses no data, but every connector must be reconnected: the old
ciphertext becomes unreadable, on purpose.

**2. The OAuth callback route.** One GET, because a redirect cannot go through
the JSON data plane — the browser arrives from a server you do not control,
carrying `code` and `state` as query parameters:

```ts
// app/api/wf/connectors/callback/route.ts
export const GET = createWfConnectorCallback({
  resolveDb,
  resolveContext,                     // gate it exactly as tightly as the editor
  resolveSecret: () => env.WF_CONNECTOR_KEY,
  defaultReturnTo: '/workflows/connectors',   // wherever YOUR UI is mounted
})
```

Then tell the data handler where you put it:

```ts
connectorCallbackPath: '/api/wf/connectors/callback',
```

**The two must match.** That path is registered with each authorization server
as the redirect URI, so a mismatch is rejected at authorization time rather than
at startup. The route stores a credential — gate it with the same check as
`/api/wf`, not a looser one.

**3. The playgrounds.** `executeAgentPreview` and `executeToolPreview` each take
an optional `{ db, secret }`. Skip it and the playground quietly disagrees with
production about what an agent can call, because `mcp:*` tools are merged into
the registry per run:

```ts
connectors: secret ? { db: wfDb, secret } : undefined,
```

**4. Migrations + peer dep.** Apply migration `0030_wf_connectors.sql`
(§3 covers how); `assertWfSchema` probes one of its tables, so a dev server tells
you if you forget. `@cfworker/json-schema` is an optional peer of the MCP SDK
and the client will not start without it.

For pointing a local build at an MCP server on `http://localhost:…`, pass
`connectorAllowInsecureUrls: true` on the data handler — an explicit opt-in
rather than an environment sniff, so nothing decides on its own that a
deployment is "dev enough".

#### Credentials per tenant

By default a connector has one credential, the workspace's, connected from the
connectors page. When each of your tenants (an org, a brand, a client) must
use its own account, keep the connector shared and store a credential per
tenant:

```ts
// host config — whose credential this run uses
resolveConnectionOwner: (ctx) => {
  const brandId = ctx.hostContext?.brandId
  return brandId ? { scope: 'tenant', id: brandId } : undefined
},
```

A tenant with no credential fails the call with a message naming it; there is
no fallback to the workspace credential. `undefined` means the workspace's.

Tenants connect from YOUR UI, not the connectors page: call
`startOwnerConnectorAuth`, `listOwnerConnectors`, `refreshConnectorCatalog` and
`disconnectOwnerConnector` (`@stevepeak/007/server`) from routes that first
check the caller may act for that tenant. `ensureConnector` creates a connector
your app knows by id. The same callback route finishes every flow, and only for
the user who started it.

#### What to expect once it is on

- **Agents choose their tools; the connector does not gate them.** An agent
  names single tools (`mcp:<connector>:<tool>`) or the whole connector
  (`mcp:<connector>:*`), and can mark either searchable (`deferredToolIds`: the
  model sees the name and loads the schema through `search_tools`) or exclude
  single tools (`disabledToolIds`). The flip side: a refresh that adds a tool
  hands it to every agent that attached the whole connector, with no notice
  yet.
- **`authKind` is `oauth2`, `bearer` or `none`.** A pasted API key / PAT is a
  first-class option, and the only one for servers that publish no OAuth
  metadata at all — including, usually, your own app's MCP endpoint.
- **Tool ids are namespaced `mcp:<connector>:<tool>`** and the connector id is
  permanent — it is frozen into published agent configs, so renaming is a delete
  and a re-create.
- **The catalog is frozen per run**, in its own durable step, exactly as prompts
  and agents already are. A refresh mid-run cannot change what that run is doing.
- **Remote tool descriptions are untrusted text that reaches your model.** They
  are rendered as text and never as markup, and only reach an agent that names
  them or their whole connector.
- **A server's own icon is used, but kept at arm's length.** Servers on MCP
  2025-11-25+ may advertise `icons` on `initialize`; a Refresh stores the best
  `https:` / `data:image/*` candidate as `iconUrl` and the UI shows it as an
  `<img>` — never inlined — behind the admin-set `icon` (SVG) and `iconName`.
  Set either of those to override whatever the server sends.
- **A withdrawn tool is marked, not deleted.** An agent may still reference it,
  and "the server withdrew this" is a better answer than an unresolvable id.

---

## 6. Step 5 — the UI

The UI is React (separate `tsconfig.ui.json`, DOM+JSX). It ships behavior, not
chrome: a router adapter and design-system primitives are injected.

### Provider

```tsx
// components/wf/provider.tsx
'use client'
import { createHttpWfDataClient, WfSdkProvider } from '@stevepeak/007/ui'
import { useState } from 'react'

export function WfProvider({ children }) {
  const [client] = useState(() =>
    createHttpWfDataClient({ baseUrl: '/api/wf' }),
  )
  return (
    <WfSdkProvider
      client={client}
      components={{ Button, Badge, Input, Label, Textarea }} // your design system (optional)
    >
      {children}
    </WfSdkProvider>
  )
}
```

- `client` is the browser-side `WfDataClient` pointed at your route (§5).
- `components` overrides the five injectable primitives (`Button`, `Badge`,
  `Input`, `Label`, `Textarea`). Omit to use the SDK's neutral Tailwind defaults.
- Brings its own React Query client unless you pass `queryClient`.

### The whole interface behind one component

`WfApp` owns all internal routing (hub, workflows list, editor, runs explorer,
run page). Mount it at a **catch-all route** and inject location +
navigate from your router:

```tsx
// app/(app)/wf/[[...slug]]/page.tsx
'use client'
import { WfApp } from '@stevepeak/007/ui'
import { usePathname } from 'next/navigation'
import { WfProvider } from '@/components/wf/provider'

const BASE_PATH = '/wf'

export default function WfPage() {
  const pathname = usePathname()
  const path = pathname.replace(BASE_PATH, '').replace(/^\//, '')
  return (
    <WfProvider>
      <div className="h-[calc(100vh-3.5rem)]">
        <WfApp
          basePath={BASE_PATH}
          path={path}
          // pushState, NOT router.push — see the ⚠️ note below.
          navigate={(to) => {
            const url = to ? `${BASE_PATH}/${to}` : BASE_PATH
            window.history.pushState(null, '', url)
          }}
        />
      </div>
    </WfProvider>
  )
}
```

The nav seam (`src/ui/nav.tsx`) is router-agnostic: the SDK never imports a
router. All internal links are relative to `basePath`; `navigate` receives a
path relative to `basePath`.

> ⚠️ **Navigate with `window.history.pushState`, not `router.push`.** `WfApp`
> owns its own browser-style tab strip and internal sections; it drives the URL
> **only** to keep deep links, refresh, and back/forward working — it does **not**
> want an App Router route change. With `router.push` every asset click triggers a
> full Next navigation: an RSC round-trip that re-executes the `(app)` layout and
> **visibly remounts the whole tree under the tab strip** (the page appears to
> refresh/flicker on each tab switch). `pushState` updates the URL client-side
> only; Next keeps `usePathname()` in sync with it (and with back/forward via
> `popstate`), so the injected `path` still updates with **no refetch and no
> remount**. You therefore don't need `useRouter` at all — `usePathname` alone
> reads the manually-pushed URL reactively. Symptom when this is wrong: switching
> tabs inside `WfApp` reloads/flashes the surrounding app shell.

### Embedding just the run viewer

To surface a single run's trace elsewhere (e.g. a chat's "inspect thinking"),
render `RunViewer` inside the same provider, keyed on the `workflowRunId`
(= `wf_run.id`) returned by `startGraphRun`:

```tsx
import { RunViewer } from '@stevepeak/007/ui'
;<WfProvider>
  <RunViewer runId={workflowRunId} />
</WfProvider>
```

`RunViewer` streams live progress when a `RunRoom` socket is available, otherwise
polls `getRun`.

### Styling setup

- **Tailwind v4 (recommended):** after your `@import 'tailwindcss';`, add one line:

  ```css
  @import '@stevepeak/007/ui/styles.css';
  ```

  This ships-with-the-package entry registers the SDK's own source with Tailwind
  (`@source`, resolved relative to the package — v4 doesn't scan `node_modules`
  and ignores the legacy JS `content`) **and** bundles the editor-canvas
  (`@xyflow/react`) CSS from the package's own dependency. So you write no
  `@source` path and don't need `@xyflow/react` as a direct dependency. Symptom
  when the SDK source isn't scanned: the editor/list render with correct
  structure but **no styling** (utilities like `flex`, `text-neutral-500` were
  never emitted).

- **Tailwind v3:** the CSS `@source` entry above is v4-only. Instead add
  `./node_modules/@stevepeak/007/src/**/*.{ts,tsx}` (or the workspace path) to
  your `content` array, and `@import '@xyflow/react/dist/style.css';` yourself
  (make `@xyflow/react` a direct dep of the host web app, or the CSS `@import`
  won't resolve from a transitive copy).
- The agent editor's prompt body uses **Tiptap**; its CSS comes with the components.

---

## 7. Step 6 — trigger a run from a feature

The end-to-end pattern (this repo's chat route): resolve the workflow assigned to
the trigger kind (seeding on first use), then start a run.

```ts
import { resolveAssignedVersion } from '@stevepeak/007'
import { createWfDb } from '@stevepeak/007/storage'
import { seedChatWorkflow } from 'your-host'

const db = createWfDb(env.WF_DB) // the tenant's workspace database
let assigned = await resolveAssignedVersion(db, { triggerKind: 'chat_message' })
if (!assigned) {
  await seedChatWorkflow(db)
  assigned = await resolveAssignedVersion(db, { triggerKind: 'chat_message' })
}

const run = await workflowsClient.startGraphRun({
  workflowVersionId: assigned.versionId,
  triggerKind: 'chat_message',
  triggerInput: { chatId, userText, messages }, // matches your inputSchema
  subjectId: chatId,
  correlationId: orgId, // your org/tenant scope, read back in buildRunDeps
  promptVariables: { userId },
})
// run.workflowRunId → poll getRun / key RunViewer
```

---

## 7b. Run telemetry (Cloudflare Analytics Engine)

**Entirely optional.** Wire nothing and runs behave exactly as before: the SDK
writes to a no-op sink and the dashboard answers from D1. Wire it and you get
cheap spend/volume aggregation plus the one number D1 cannot produce — how many
Cloudflare Workflows **steps** your runs actually burn.

### Why steps, specifically

A graph's step count is not proportional to its size. Every node costs three
(`enter:` + `run:` + `record:`), an **iteration spends one step per ITEM**
instead of one per node, a durable sub-workflow adds `spawn:` + `await:`, and the
run envelope adds ~8. A 6-node graph iterating a 50-item list is ~70 steps, not 18. That is the Workflows billing line, and nothing in SQL counts it — the SDK
counts real `step.*` calls with a proxy over `WorkflowStep`, so the number cannot
drift as steps are added.

### Two halves, two credentials

The write side and the read side are deliberately separate, and neither Worker
holds the other's credential.

|            | Writes points                              | Reads points                                      |
| ---------- | ------------------------------------------ | ------------------------------------------------- |
| Where      | the Worker that EXECUTES runs              | the Worker that serves the data API               |
| How        | an `analytics_engine_datasets` **binding** | the AE **SQL API** over HTTPS                     |
| Credential | the binding itself                         | an API token scoped to **Account Analytics Read** |
| Hook       | `WfSdkConfig.resolveTelemetry`             | `createWfSdkHandlers({ resolveAnalytics })`       |

Write side — in the executing Worker's `wrangler.jsonc`:

```jsonc
"analytics_engine_datasets": [
  { "binding": "WF_TELEMETRY", "dataset": "wf_telemetry" },
],
```

…and on your host config:

```ts
import { createAnalyticsEngineTelemetry } from '@stevepeak/007/cloudflare/analytics-engine'

resolveTelemetry: ({ env }) => {
  const dataset = (env as HostEnv | undefined)?.WF_TELEMETRY
  // A THUNK, not the binding: a live binding cannot cross a `step.do`
  // boundary, and `run()` re-executes with a fresh `env` on every wake.
  return dataset
    ? createAnalyticsEngineTelemetry({ dataset: () => dataset })
    : undefined
},
```

Read side — in the data-API route:

```ts
import { createAnalyticsQuery } from '@stevepeak/007/analytics'

resolveAnalytics: () => {
  const env = getCloudflareContext().env
  // Null in local dev (AE is unreadable there) → the dashboard uses D1.
  if (!env.CF_ANALYTICS_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) return null
  return {
    dataset: 'wf_telemetry',
    query: createAnalyticsQuery({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CF_ANALYTICS_TOKEN,
      dataset: 'wf_telemetry',
    }),
  }
},
```

Mint a **dedicated** token for that secret. Do not reuse a general Cloudflare API
token — the read side has no business holding anything that can invoke Workers AI
or edit a Worker.

### What it changes, and what it doesn't

- **AE records ATTEMPTS; D1 records FINAL STATE.** A retried step upserts the same
  D1 row (its failed attempt's cost is discarded) but appends a second AE point.
  For spend that is the more truthful record — those tokens really were spent
  twice — so no suppression is attempted. Anything needing exactness (the run
  inspector, the failures list) stays on D1.
- **Dollars are priced when the tokens are spent**, from a price table frozen in
  the run's existing `load-graph` step — the same freeze the run manifest applies
  to prompts. The D1 path re-prices history against today's catalog; the two
  paths therefore disagree by design, and the UI says which one it showed.
- **Every panel falls back independently.** An AE outage, an expired token, or a
  window past AE's ~3-month retention costs one chart, not the page. Each panel
  reports its `source` on the wire.
- **Retention is ~3 months.** AE is a rolling operational window, never an
  archive. D1 remains the durable run trace.

Local dev needs no configuration: `writeDataPoint` is a no-op there and AE is
unreadable, so both hooks return nothing and the dashboard behaves as it always
has.

---

## 8. The identity model (get this right)

**There is no tenant column.** The SDK is single-workspace per database: one D1
holds one logical set of workflows/agents/runs. A multi-tenant host isolates
tenants by giving each its own database (or logical D1 scope) and pointing
`resolveDb` (§5) at the right one; the SDK never filters by a tenant field.

What the SDK _does_ carry is **run identity** — opaque text that `startGraphRun`
puts on the run and `buildRunDeps` reads back. You choose what maps to what; keep
the mapping consistent across the two. Carry your org/tenant scope in
`correlationId` if a tool needs it.

| Field             | Meaning                                                              | Example in this repo        |
| ----------------- | -------------------------------------------------------------------- | --------------------------- |
| `subjectId`       | the host entity a run is about                                       | `chatId`                    |
| `correlationId`   | free-form host reference (org/tenant scope for tools)                | `clientOrgId`               |
| `promptVariables` | `${name}` interpolation in agent system prompts + arbitrary run vars | `{ userId, clientOrgName }` |

`userId` reaches the editor/API layer separately, via `resolveContext` → `{ userId }`
(§5), where it attributes who created or published a version — it is not run
identity. `RunContext.env` carries your live bindings through the `step.do`
boundary; it is `unknown` to the SDK and you cast it in `getModel` /
`buildRunDeps`.

---

## 9. Testing without Cloudflare

The same entry point exports **`runEval`**, the Goal orchestrator: it creates the
umbrella eval run, starts a real run per Sample, waits for each to reach a
terminal status, and grades it — concurrency-capped, with `onStart` /
`onProgress` callbacks. It lived in the eval report's React hook until `wf-mcp`
needed it, and nothing in it was ever browser code (a `WfDataClient` and
`setTimeout`); only the module was. `package-exports.test.ts` now walks every
non-`/ui` entry point's import closure and fails if React or `@tanstack/*`
reappears in it, because that regression is one added import and is otherwise
silent — both tsconfig projects still compile.

Note what it is NOT: durable. The orchestration runs in the CALLER's process, so
if that process exits mid-sweep the remaining cells never launch and the
umbrella run sits at `running`. A browser tab closing and a CLI being Ctrl-C'd
are the same failure.

`@stevepeak/007/eval` runs a graph through the in-process executor with a mock model
and mock tools — no D1, no Workers:

```ts
import { runWorkflowUnderConditions } from '@stevepeak/007/eval'
import { MockLanguageModelV3 } from 'ai/test'

const run = await runWorkflowUnderConditions({
  name: 'happy path',
  graph: myGraph,
  triggerInput: { chatId: 'c1', userText: 'hi', messages: [] },
  config: {
    getModel: () =>
      new MockLanguageModelV3({ doGenerate: async () => ({ text: 'hi' }) }),
    listModels: () => [],
    listProviders: () => [],
    toolRegistry: new Map(),
    triggers: {
      chat_message: { description: '', inputSchema: chatMessageInputSchema },
    },
    buildRunDeps: () => ({}),
  },
})

expect(run.output).toEqual({ text: 'hi' })
expect(run.steps.map((s) => s.nodeKind)).toEqual(['trigger', 'agent', 'output'])
```

---

## 10. Portability — de-hardcode before extracting

The package is _architecturally_ independent (engine depends only on `ai` +
`zod`; identity/provider/tools/UI-chrome are all injected). But a few things are
still wired to **this** monorepo and must be changed when you lift it into a new
project:

1. **Package scope `@stevepeak/007`.** Rename the package + all subpath imports for
   your scope, or keep `@app/*` and add it to your workspace.
2. **`catalog:` dependency versions.** `package.json` uses the workspace catalog
   for `ai`, `zod`, `drizzle-orm`, `@tanstack/react-query`, `@types/node`. Pin
   real semver versions if you're not in a bun/pnpm catalog workspace.
3. **Build-config workspace deps.** `tsconfig` (`tsconfig/bun.json`) and
   `@law/eslint-config` are workspace packages. Inline or replace them.
4. **`wrangler.jsonc` in the package is dev/migration-only and generic.** It
   carries **placeholders** (`<CLOUDFLARE_ACCOUNT_ID>`, `<D1_DATABASE_NAME>`,
   `<D1_DATABASE_ID>`) — no host's real IDs are committed. It is _not_ a deployed
   Worker; it only lets a manual `wrangler d1 migrations apply` run against
   `./migrations` once you fill the placeholders. This repo's CI never applies
   migrations — that's the host's job (see §3).
5. **Migrations wiring.** Create a **dedicated D1** for the SDK (§3) rather than
   reusing your app's — sharing a database means sharing one `d1_migrations`
   ledger between two independently-numbered migration sets, which silently
   corrupts schema state when their filenames eventually collide. Then decide how
   `wf_*` migrations reach it: a host-owned config + CI step pointing at this
   repo's `migrations/` (§3 option 1), or a manual step (§3 option 2). Keep the
   host's Cloudflare secrets in the host repo — never here.
6. **Tailwind + React 19.** Hard requirements for the UI. The SDK's markup uses
   Tailwind utility classes directly, so Tailwind must scan the package's files.
7. **`RunContext.env` is untyped (`unknown`).** You own the `HostEnv` type and the
   casts in `getModel` / `buildRunDeps`. Keep them in your host package.
8. **The `extract_text` tool (`/cloudflare/extract-text`) is heavy and optional.**
   It pulls `@cloudflare/puppeteer` and expects an R2 bucket + a Workers AI vision
   binding (`getBucket` / `getAI`) for OCR. Register it only if you ingest
   documents; a fork that doesn't can ignore the subpath (the dependency still
   installs). Because it spills large output to R2 as a `WfBlobRef`, pair it with a
   `resolveBlobRef` (see next).
9. **Blob-ref (`resolveBlobRef` / `WfBlobRef`) is a live, R2-backed feature.** The
   engine plumbing is complete _and_ used: `extract_text` produces refs and the SDK
   ships `createR2BlobResolver` (`@stevepeak/007/cloudflare/blob-resolver` — the narrow
   subpath, **not** the barrel; see §0) to read them back. If you register
   `extract_text` (or any ref-producing tool), also set `config.resolveBlobRef` —
   point `createR2BlobResolver` at the same R2 bucket, or write your own resolver
   for non-R2 storage. Tools with no large outputs can leave it unset.

Once those are addressed, dropping the SDK into a new Cloudflare + React 19
project is: write a `WfSdkConfig`, mount one API route, mount `WfApp`, export
`GraphWorkflow` + `RunRoom`, add the D1/Workflow/DO bindings, and apply the
`wf_*` migrations.

---

## Reference: the reference implementation in this repo

| Piece                                  | File                                                |
| -------------------------------------- | --------------------------------------------------- |
| Host config (`WfSdkConfig`)            | `packages/wf-host/src/config.ts`                    |
| Provider registry + budgets            | `packages/wf-host/src/model.ts`                     |
| Sync agents/workflows (spec CLI)       | `docs/sync.md` + agent rule `docs/wf-spec-sync.mdc` |
| Seed helper + template (legacy)        | `packages/wf-host/src/{seed,template}.ts`           |
| RPC contract (`WorkflowsRpc`)          | `packages/wf-host/src/rpc.ts`                       |
| Data API route + run-exec hooks        | `apps/web/app/api/wf/route.ts`                      |
| Connector OAuth callback               | `apps/web/app/api/wf/connectors/callback/route.ts`  |
| RPC client (binding + HTTP fallback)   | `apps/web/lib/workflows.ts`                         |
| UI provider                            | `apps/web/components/wf/provider.tsx`               |
| UI mount (catch-all)                   | `apps/web/app/(app)/wf/[[...slug]]/page.tsx`        |
| Run viewer embed                       | `apps/web/components/wf/run-sheet.tsx`              |
| Workflows Worker + `startGraphRun` RPC | `apps/workflows/src/index.ts` + `wrangler.jsonc`    |
| Chat consumer                          | `apps/web/app/api/chat/route.ts`                    |

</content>
</invoke>
