import { z } from 'zod'

import { keyPoolIdSchema } from './key-pools'
import type { ModelCapabilities } from './model-catalog'
import { inferPromptVariables } from './prompt-variables'

// The versioned behavior of a reusable **agent** (a `wf_agent`): its model,
// prompt, tools, output contract, and delegation whitelist. This is a distinct
// domain from the node/edge graph model in `graph-schema.ts` — a workflow agent
// *node* is only a pointer at one of these by id — so it lives on its own and is
// re-exported through `graph-schema.ts` for existing importers.

// An agent's "expected output" contract, versioned with the rest of its config.
//   • text    — the tool-calling loop's final text (`{ text }`).
//   • boolean — a YES/NO decision (`{ answer, confidence, reason, feedback }`
//               via generateObject; see BOOLEAN_OUTPUT_SCHEMA).
//   • object  — a structured object matching a JSON Schema (`schema`). The
//               author writes it as a Zod schema in the editor, which compiles
//               to `schema`; only `schema` is persisted.
export const agentOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text') }),
  z.object({ kind: z.literal('boolean') }),
  z.object({
    kind: z.literal('object'),
    // The compiled JSON Schema fed to `generateObject` — the SINGLE source of
    // truth. The editable Zod source shown in the editor is derived from this on
    // demand (`zodSourceFromJsonSchema`) and never persisted, so the two can't
    // drift. Legacy rows/specs may still carry a `source` key; Zod strips it.
    schema: z.record(z.string(), z.unknown()),
  }),
])
export type AgentOutput = z.infer<typeof agentOutputSchema>

// One agent/workflow an agent may DELEGATE to. The author whitelists these on
// the primary agent; at run time the engine synthesizes a `spawn_*` tool per
// target (named/documented from the target) plus a shared `await_subagents`
// join tool. A target is a pure pointer by id — the run manifest freezes the
// referenced agent config / workflow graph transitively (see resolveRunManifest),
// so a sub-agent replays against an exact version even as the target drifts.
export const subAgentTargetSchema = z.object({
  // Whether this target is a reusable agent (`wf_agent`) or a workflow
  // (`wf_workflow`). Drives how the spawn tool's input schema is derived and how
  // the sub-run executes (inline agent loop vs. inline subgraph).
  kind: z.enum(['agent', 'workflow']),
  // The target's stable `wf_agent.id` / `wf_workflow.id`.
  id: z.string().min(1),
  // Agent version pin, mirroring an agent node: `null` (default) floats to the
  // target's latest published version; a number pins that exact version. Ignored
  // for workflow targets (they always float to latest, like a workflow node).
  version: z.number().int().positive().nullable().default(null),
  // Optional override for the synthesized tool name (else derived from the
  // target's display name). Must be a valid identifier — it becomes a tool key.
  toolName: z
    .string()
    .regex(/^\w+$/, 'Tool name must be alphanumeric/underscore.')
    .optional(),
  // Optional human label used in the synthesized tool's description (else the
  // target's display name / description).
  label: z.string().optional(),
})
export type SubAgentTarget = z.infer<typeof subAgentTargetSchema>

// Delegation config: the whitelist of sub-agents/workflows this agent may spawn,
// plus the guardrails. Empty `targets` = delegation off (no tools synthesized).
export const subAgentsConfigSchema = z
  .object({
    targets: z.array(subAgentTargetSchema).default([]),
    // Ceiling on how many sub-runs execute concurrently within one primary
    // agent step (a semaphore over the in-flight spawns).
    maxConcurrent: z.number().int().min(1).max(20).default(4),
    // Hard cap on the TOTAL number of sub-agents the primary may spawn in a
    // single run of this node. Once reached, further `spawn_*` calls return an
    // error object so the model can adapt rather than exceed the budget.
    maxSpawns: z.number().int().min(1).max(50).default(10),
    // When true, sub-agents get an injected `signal_stop(reason)` tool; a
    // sub-agent calling it makes the primary's `await_subagents` short-circuit
    // as soon as that sub-agent completes.
    allowStopSignal: z.boolean().default(true),
  })
  .default({
    targets: [],
    maxConcurrent: 4,
    maxSpawns: 10,
    allowStopSignal: true,
  })
export type SubAgentsConfig = z.infer<typeof subAgentsConfigSchema>

/**
 * Turns an agent gets when the author hasn't said. Exported because the editor
 * re-opens a retired loop at this number when the first tool is attached to a
 * one-turn agent — one turn never offers tools (see `runToolLoop`).
 */
export const DEFAULT_MAX_TURNS = 5

/** Failures one tool may have in an agent execution before it is switched off
 * (`maxToolFailures`). Exported for the editor's field bounds. */
export const DEFAULT_MAX_TOOL_FAILURES = 2
export const MAX_TOOL_FAILURES_CEILING = 5

/**
 * Provider-side web search for an agent's completions.
 *
 * - `off`  — the model answers from its prompt, tools and context only.
 * - `auto` — the provider decides per request whether the prompt needs the
 *            web, and searches only then.
 * - `on`   — the provider searches before every reply.
 *
 * This is the PROVIDER's search, not a tool the agent calls: the provider
 * composes the query from the full conversation and runs it before the model
 * answers. The host cannot see or screen that query, so it is only appropriate
 * for agents whose context holds nothing confidential — a host that needs a
 * gate between the model and the network should offer a search TOOL instead
 * and leave this off. Ignored by a model whose catalog lacks `webSearch`; the
 * editor disables the control when it says so.
 */
export const WEB_SEARCH_MODES = ['off', 'on', 'auto'] as const
export type WebSearchMode = (typeof WEB_SEARCH_MODES)[number]

/**
 * The id the hard-coded compactor answers to. It is not a `wf_agent` row: it
 * lives in code (`builtin-compactor.ts`), so a run needs no manifest entry for it
 * and no author can edit it. The `007:` prefix cannot collide with a row id,
 * which is a UUID.
 */
export const BUILTIN_COMPACTOR_ID = '007:compactor'
export const DEFAULT_COMPACT_AT_PERCENT = 60
export const COMPACTION_MODES = ['off', 'auto'] as const
export type CompactionMode = (typeof COMPACTION_MODES)[number]

/**
 * Thread compaction.
 *
 * - `off`  — the conversation grows until the context guard makes the agent
 *            answer with what it has.
 * - `auto` — when the conversation reaches `atPercent` of the model's window,
 *            the older messages are replaced by one summary written by the
 *            compactor agent, and the loop carries on.
 *
 * `agent` null means the built-in compactor, which runs on this agent's own
 * model. A custom compactor is a conversation agent with text output: its
 * system prompt is the guide for what a summary keeps. It runs as one turn with
 * no tools, whatever tools its own config lists.
 *
 * Compaction lasts for one execution of the agent. The next chat turn arrives
 * with the full thread again and compacts again if it is still over the line.
 */
export const agentCompactionSchema = z
  .object({
    mode: z.enum(COMPACTION_MODES).default('off'),
    atPercent: z
      .number()
      .int()
      .min(20)
      .max(90)
      .default(DEFAULT_COMPACT_AT_PERCENT),
    agent: z
      .object({
        id: z.string().min(1),
        // As a sub-agent target: null floats to the latest published version.
        version: z.number().int().positive().nullable().default(null),
      })
      .nullable()
      .default(null),
  })
  .default({ mode: 'off', atPercent: DEFAULT_COMPACT_AT_PERCENT, agent: null })
export type AgentCompaction = z.infer<typeof agentCompactionSchema>

// The versioned configuration of a reusable **agent** (a `wf_agent`). Workflow
// agent nodes don't carry this — they point at an agent by id and the run
// manifest freezes the resolved config. Name/icon/color are display metadata on
// the entity, not part of the versioned behavior.
/** Where an agent's input comes from — see `inputKind` below. */
export const AGENT_INPUT_KINDS = ['task', 'conversation', 'structured'] as const
export type AgentInputKind = (typeof AGENT_INPUT_KINDS)[number]

const agentConfigObjectSchema = z.object({
  // Model id passed to the host `getModel(modelId)` factory.
  modelId: z.string().min(1),
  // Inline system prompt (authored in the TipTap editor). `${name}` tokens are
  // interpolated at execution time from the run's `promptVariables`.
  //
  // INSTRUCTIONS ONLY. Per-call data belongs in `userPrompt`: this string is the
  // provider's cache prefix, so a `${var}` carrying a document or a candidate
  // list here changes that prefix on every call and defeats prompt caching for a
  // workflow that runs the same agent once per item.
  prompt: z.string().min(1),
  // The single user turn a TASK agent runs on, and the ONLY way data reaches it.
  // `${name}` tokens interpolate from the same variable bag as `prompt` — their
  // UNION is the agent's input contract (see `inferPromptVariables`) — with
  // non-string values JSON-stringified by `resolveNodeInputs`.
  //
  // Required and non-empty for `inputKind: 'task'`; see the refinement below.
  // The AI SDK rejects a call carrying no messages outright (`standardizePrompt`
  // — "messages must not be empty"), so an agent that renders no user turn isn't
  // a degraded call, it's a crash.
  //
  // Optional for `inputKind: 'conversation'`, where it is appended after the
  // bound thread as the current turn; empty means the thread IS the whole input.
  userPrompt: z.string().default(''),
  // Tool registry keys. Each id must resolve in the host tool registry, or be a
  // whole connector (`mcp:<connectorId>:*`), which expands at run time to every
  // tool that connector currently advertises. See `resolveAgentToolIds`.
  toolIds: z.array(z.string()).default([]),
  // Entries of `toolIds` the model does NOT see up front. They are offered by
  // name through a `search_tools` tool instead, and join the tool set once the
  // model loads them — so a connector with eighty tools costs eighty names, not
  // eighty schemas. An id here that is not in `toolIds` is ignored.
  deferredToolIds: z.array(z.string()).default([]),
  // Tools a whole connector (`mcp:<id>:*`) would include but this agent must not
  // call. Narrows the connector without freezing it: tools the server adds later
  // still arrive.
  disabledToolIds: z.array(z.string()).default([]),
  // How many turns (rounds of tool-calling) the agent may take before it must
  // give a final answer.
  //
  // The ceiling is a runaway-loop backstop, not a recommendation — the real
  // bound on a long agent is time (the node's ~17-minute in-process budget) and
  // spend (`tokenBudget`), both of which bite well before 100 turns on any
  // normal model. The editor warns past 20 rather than the schema rejecting it,
  // because "too slow for the node budget" depends on the node's timeout and the
  // model's latency, neither of which this schema can see.
  maxTurns: z.number().int().min(1).max(100).default(DEFAULT_MAX_TURNS),
  // Tokens (prompt + completion, summed across every turn) the agent may spend
  // RESEARCHING before it has to write its answer. `null` — the default — means
  // no ceiling, leaving only `maxTurns` and the node's wall-clock budget.
  //
  // It exists to turn the loop's worst failure mode into a graceful one. The
  // node's wall-clock budget (`engine/model-budget.ts`) aborts an overrunning
  // agent, and that abort is classified FATAL and never retried — a run that
  // spent real money and produced nothing. A token ceiling reached first ends
  // the same investigation with a written answer instead, via the same mechanism
  // as the last-turn tool denial.
  //
  // It bounds RESEARCH, not the run: the forced final turn re-sends the
  // conversation and generates an answer on top of this number, and nothing caps
  // that (no `maxOutputTokens` is passed). So it's a floor on spend, not a
  // ceiling — an earlier draft dressed this up as a percentage split with a
  // "reserve" for the answer, which enforced nothing and just made the author do
  // arithmetic to find the only number that mattered. The editor now states the
  // cost as "from $X" for the same reason.
  toolTokenBudget: z.number().int().min(1000).nullable().default(null),
  // How much of the model's context window to keep free for writing the answer,
  // as a percentage. The loop stops calling tools once one more turn would eat
  // into it. Serves a different failure than `toolTokenBudget`: that one is about
  // money and is a soft preference; this one is about overflowing the window,
  // which is a hard provider error.
  //
  // Why a RESERVE and not a "stop at N% full" ceiling, which is the more obvious
  // control: the engine can only read a request's size after sending it, so any
  // occupancy reading is one turn stale. A raw "stop at 90%" leaves 10% to absorb
  // both the next turn's growth AND the answer — and a single large tool result
  // eats that, overflowing on the very turn that was supposed to be the graceful
  // exit. The engine instead MEASURES this agent's real per-turn growth and stops
  // when `lastInput + growth + reserve` would exceed the window, so what the
  // author sets is only the part they can actually reason about: how much room
  // their answers need. See `runToolLoop`.
  answerReservePercent: z.number().int().min(2).max(50).default(10),
  // Replace older messages with a summary once the conversation fills
  // `atPercent` of the model's window, so a long thread keeps going instead of
  // hitting the window guard above. See {@link agentCompactionSchema}.
  compaction: agentCompactionSchema,
  // How many times ONE tool may fail (throw) in a single execution of this agent
  // before it is switched off for the rest of that execution.
  //
  // Every failure is already passed back to the model as the tool's result, so
  // it can correct its arguments or try another route. What this bounds is the
  // retry loop: a tool that is down (a timed-out connector, a provider outage)
  // otherwise gets called again every turn, each call burning the turn's wall
  // clock. Once a tool reaches the limit, further calls to it don't execute —
  // they return an error telling the model the tool is unavailable and to say
  // in its answer what it could not check. Other tools are unaffected.
  maxToolFailures: z
    .number()
    .int()
    .min(1)
    .max(MAX_TOOL_FAILURES_CEILING)
    .default(DEFAULT_MAX_TOOL_FAILURES),
  // Force the FIRST round-trip to call a tool (`toolChoice: 'required'`) instead
  // of letting the model choose. The failure mode this exists for is an agent
  // answering a retrieval question from parametric knowledge — confidently, and
  // without ever searching. A system prompt saying "always search first" is only
  // probabilistic; this makes it structural.
  //
  // Deliberately inert rather than an error in the two cases where it can't
  // hold (see `runToolLoop`): no tools registered, and `maxTurns: 1` (turn 1 is
  // also the final answering turn, which denies tools and must win). The output
  // kind is not one of them — a structured agent runs the same loop and ends it
  // with the schema's object instead of prose.
  requireToolFirstTurn: z.boolean().default(false),
  /**
   * Let the model think before it answers — an extra generation pass, billed and
   * waited for, before a single token of the answer appears.
   *
   * ── Default OFF, and why ───────────────────────────────────────────────────
   * Reasoning is not free and it is not free *by a lot*. Measured on this
   * codebase's ingest pipeline: `document-structurer` — one call, a reasoning
   * model, a strict output schema — averages **127 seconds** with a tail past
   * **17 minutes**, while the extraction agents beside it return in 4–10s. That
   * one node is ~62% of the wall-clock of every document we ingest.
   *
   * So the burden of proof sits with turning it ON, not with leaving it off.
   *
   * ── When you SHOULD enable it ──────────────────────────────────────────────
   * Turn it on when the agent has to *decide* something, and a wrong decision is
   * expensive:
   *   • multi-step analysis — weighing several documents or clauses against each
   *     other, where the answer depends on holding them in mind together;
   *   • judgement calls — conflict checks, risk and competency assessments, any
   *     "should we…" question;
   *   • long tool loops — where the next call depends on reading the last
   *     result properly, and a wrong turn wastes the whole loop;
   *   • open-ended user questions, where the shape of a good answer isn't known
   *     ahead of time.
   *
   * ── When you should NOT ────────────────────────────────────────────────────
   * Leave it off when the task is *transcription* rather than *thought* — the
   * answer is already in the input and the job is to reshape it:
   *   • extraction and structuring against a fixed schema;
   *   • classification into a known set of labels;
   *   • summarizing or titling a single passage;
   *   • per-item work inside an iteration, where the cost multiplies by the
   *     number of items.
   * These are exactly the cases where a reasoning model spends its whole budget
   * in a `<think>` pass and can even return empty content on a tight cap.
   *
   * ── Not the same thing as the node's "reasoning" toggle ────────────────────
   * The workflow node's `informUser.reasoning` decides whether the user SEES the
   * thinking. This decides whether the model DOES any. They are deliberately
   * separate: a display preference must never silently change what the model
   * computes, which is the mistake that got the previous `enableReasoning`
   * deleted. If this is off, that toggle simply has nothing to show.
   *
   * A model that cannot reason ignores this — the editor disables the control
   * when the catalog says so.
   *
   * ── Why this is back, having once been removed ─────────────────────────────
   * The earlier field was removed for two good reasons: it was tangled up with a
   * display switch, and it was DEAD — nothing passed a reasoning intent for
   * agents, so it read like a live control in run dumps while changing nothing.
   * Both are addressed here: it is wired straight into `getModel` at
   * `nodes/agent.ts` and `nodes/sub-agent.ts`, and the display concern stays on
   * the node. What also changed is the evidence — "reasoning materially improves
   * multi-step analysis" is true for analysis agents and simply false for the
   * extraction agents that make up most of a pipeline, and we now have the
   * latency numbers to say so.
   */
  reasoning: z.boolean().default(false),
  // Provider-side web search, see {@link WEB_SEARCH_MODES}. Default off: the
  // query leaves unscreened, so the burden of proof is on turning it on.
  webSearch: z.enum(WEB_SEARCH_MODES).default('off'),
  // Ask the provider to have the model footnote claims with the pages it read
  // (superscript citations in the answer text). Meaningless when `webSearch`
  // is `off`; the editor hides it then.
  webCitations: z.boolean().default(false),
  // The API key pool this agent's model calls use, beating the workflow's own.
  // Unset defers to the workflow, then the workspace default. An eval launch or
  // the playground can still pick another for one run. See `key-pools.ts`.
  keyPoolId: keyPoolIdSchema.optional(),
  // NOTE: `exposeThinking` used to live here and is gone. Zod strips it from
  // stored configs, so old rows still parse. What a step surfaces to the user is
  // a per-PLACEMENT choice, so it lives on the workflow node (`informUser`) —
  // the same agent can stream its work in one workflow and stay quiet in
  // another. Sub-agents, which have no node of their own, inherit the primary
  // node's choice (see `sub-agent.ts`). Keeping it as a dead-but-parsed field
  // cost real debugging time: it showed up in run dumps reading exactly like a
  // live switch.
  //
  // What the agent is expected to produce.
  output: agentOutputSchema.default({ kind: 'text' }),
  // WHERE this agent's messages come from — a declaration about its contract,
  // like `output`. It belongs here rather than on the workflow node because it's
  // a property of the agent's prompt, not of one placement.
  //
  //   • 'task'         — the agent runs on exactly one user turn, rendered from
  //                      `userPrompt` with its `${vars}` mapped on the node. A
  //                      classifier, an extractor, a summarizer.
  //   • 'conversation' — the agent answers a chat thread. Every NODE pointing at
  //                      it MUST bind `conversation` to the message source
  //                      (usually the chat trigger's `messages`); `userPrompt`,
  //                      if set, is appended as the current turn.
  //
  // This replaced `acceptsConversation`, which was inert: nothing in the engine
  // read it. It only made the node's `conversation` input appear in the editor,
  // while at run time an unbound agent silently fell back to JSON-stringifying
  // whatever its incoming edge happened to carry. That fallback is gone — an
  // edge means sequencing and a source for `ref` bindings, never content — so
  // this field now decides how messages are built. See `engine/nodes/agent.ts`.
  //   • 'structured'   — the agent takes a typed object described by
  //                      `inputSchema`. Each top-level field is one input: a
  //                      node maps it like a `${var}`, and a parent agent passes
  //                      it as a typed argument of the `spawn_*` tool, with the
  //                      schema's `.describe()` text telling it what to send.
  //                      `userPrompt` renders the turn from the fields; left
  //                      empty, the turn is the input object as JSON.
  inputKind: z.enum(AGENT_INPUT_KINDS).default('task'),
  // The JSON Schema of a `structured` agent's input — compiled from the Zod
  // source the author writes, exactly like `output.schema`. Always an object
  // schema; null for the other input kinds.
  inputSchema: z.record(z.string(), z.unknown()).nullable().default(null),
  // What a PARENT agent is told about this one when it may delegate to it: the
  // `spawn_*` tool's description. Written for a model choosing whether and how
  // to call it — what it does, what to send, what comes back, its caveats. The
  // agent entity's `description` is internal (cards, pickers) and never reaches
  // a model.
  exposedDescription: z.string().default(''),
  // Delegation whitelist + guardrails. Non-empty `targets` makes the engine
  // synthesize `spawn_*` + `await_subagents` tools into this agent's tool set.
  subAgents: subAgentsConfigSchema,
  // Inline references this agent writes — ids into the host's
  // `WfSdkConfig.referenceKinds`. Non-empty makes the engine append the
  // reference grammar + each kind's guidance to the system prompt, check every
  // reference against what the run saw, and return a `references` array beside
  // `text`. Text output only; ignored for object/boolean agents.
  referenceKinds: z.array(z.string()).default([]),
})

/**
 * Back-compat for configs stored before `inputKind`/`userPrompt` existed.
 *
 * `wf_agent_version` rows are IMMUTABLE snapshots, so this reads raw stored JSON
 * ahead of the parse — the same trick `migrateInformUser` uses for legacy node
 * fields. Without it every pre-existing version fails validation, which would
 * blank the agents list (`buildAgentSummary` safe-parses and degrades) and abort
 * the run manifest for any agent not yet re-published.
 *
 * A legacy config's user turn CANNOT be reproduced: it was the incoming edge's
 * payload, which lives in the run, not the config. So the synthesized turn is an
 * approximation — one `name: ${name}` line per variable the system prompt
 * declares, the same rendering the agent playground has always stood in when an
 * author supplied variables but no test input. Republishing an agent through the
 * editor replaces it with a real authored template.
 */
function migrateInputKind(raw: unknown): unknown {
  if (raw == null || typeof raw !== 'object') return raw
  const config = raw as Record<string, unknown>
  if (config.inputKind != null && config.userPrompt != null) return config
  const inputKind =
    config.inputKind ??
    (config.acceptsConversation === true ? 'conversation' : 'task')
  let userPrompt = config.userPrompt
  if (typeof userPrompt !== 'string' || userPrompt.length === 0) {
    const vars =
      typeof config.prompt === 'string'
        ? inferPromptVariables(config.prompt)
        : []
    // A conversation agent needs no turn of its own — the thread is its input.
    userPrompt =
      inputKind === 'conversation'
        ? ''
        : vars.map((name) => `${name}: \${${name}}`).join('\n\n')
  }
  return { ...config, inputKind, userPrompt }
}

export const agentConfigSchema = z
  .preprocess(migrateInputKind, agentConfigObjectSchema)
  .superRefine((config, ctx) => {
    // A task agent with no user turn cannot be called at all: the AI SDK throws
    // `InvalidPromptError` ("messages must not be empty") before the request
    // reaches a provider. Catching it here turns a run-time crash on the author's
    // most expensive node into a save-time validation error.
    if (config.inputKind === 'task' && config.userPrompt.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['userPrompt'],
        message:
          'A task agent needs a user message — it is the only way data reaches it. Write one, using ${variables} you map on each workflow node.',
      })
    }
    // A structured agent's fields ARE its input; with none, nothing reaches it.
    if (
      config.inputKind === 'structured' &&
      structuredInputFields(config).length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['inputSchema'],
        message:
          'A structured agent needs an input schema with at least one field — e.g. z.object({ query: z.string().describe("…") }).',
      })
    }
    // Compaction has to fire while the window guard would still let the loop
    // run; past that line the guard always wins and compaction never happens.
    if (
      config.compaction.mode === 'auto' &&
      config.compaction.atPercent + config.answerReservePercent >= 100
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['compaction', 'atPercent'],
        message: `Compact at less than ${100 - config.answerReservePercent}% — above that the answer reserve (${config.answerReservePercent}%) stops the agent before compaction can run.`,
      })
    }
  })
export type AgentConfig = z.infer<typeof agentConfigSchema>

/**
 * An agent's input contract: every `${name}` it references, across BOTH prompts.
 *
 * The two templates share one variable bag at run time (`resolveNodeInputs`), so
 * a name used in both is one input mapped once. This is what the workflow editor
 * lists as the node's required bindings and what `runAgentPreview` asks for — it
 * must stay the union, or a variable that appears only in the user message would
 * be silently unmappable and reach the model as a literal `${name}`.
 */
export function agentInputVariables(
  config: Pick<AgentConfig, 'prompt' | 'userPrompt'> &
    Partial<Pick<AgentConfig, 'inputKind' | 'inputSchema'>>,
): string[] {
  return [
    ...new Set([
      ...structuredInputFields(config),
      ...inferPromptVariables(config.prompt),
      ...inferPromptVariables(config.userPrompt),
    ]),
  ]
}

/**
 * A structured agent's input fields — the top-level properties of its
 * `inputSchema`, in declared order. Empty for any other input kind.
 */
export function structuredInputFields(
  config: Partial<Pick<AgentConfig, 'inputKind' | 'inputSchema'>>,
): string[] {
  if (config.inputKind !== 'structured') return []
  const props = config.inputSchema?.properties
  return props && typeof props === 'object' ? Object.keys(props) : []
}

/**
 * An agent's model contract: what its model must be able to do. A tool-calling
 * model when tools are attached, structured output for a Yes/No or structured
 * result (both go through `generateObject`), reasoning when the agent thinks
 * before answering, and provider-side web search when it is switched on.
 *
 * Every model picker that stands in for the agent's model — the editor's Model
 * field, the eval matrix — gates on this, so a model the agent is KNOWN to fail
 * on is never offered.
 */
export function agentModelRequirements(
  config: Pick<AgentConfig, 'toolIds' | 'output' | 'reasoning' | 'webSearch'>,
): ModelCapabilities {
  return {
    tools: config.toolIds.length > 0,
    structuredOutput:
      config.output.kind === 'object' || config.output.kind === 'boolean',
    reasoning: config.reasoning,
    webSearch: config.webSearch !== 'off',
  }
}

/**
 * What an eval run may swap out on an agent node, applied AFTER the frozen run
 * manifest is read and never written back to it.
 *
 * Three fields, layered in this order:
 *   • `config`  — the whole AgentConfig, replacing the published version the
 *     manifest resolved. This is what lets the agent editor run its goals
 *     against an UNSAVED draft: nothing has been published, so there is no
 *     version to point a manifest at, and every field the author is editing
 *     (tools, output, turns, budget, user message) has to travel with the run —
 *     not just the prompt.
 *   • `modelId` / `prompt` — the model × prompt matrix axes, layered on top of
 *     whichever config won above, so a draft run can still sweep models and A/B
 *     alternate system prompts exactly like a published one.
 *
 * Set only by the eval runner, whose target is always the single-agent eval
 * wrapper — so "every agent node in the run" is exactly the one node under test.
 */
export type AgentOverride = {
  modelId?: string
  prompt?: string
  /**
   * Override whether the agent thinks before answering, independently of its
   * saved setting — so an eval can run the SAME agent both ways and compare
   * what the extra generation pass actually buys, in quality and in seconds.
   * That comparison is the intended way to decide the setting rather than
   * guessing at it.
   */
  reasoning?: boolean
  config?: AgentConfig
}

/**
 * The custom compactor an agent points at, or null for the built-in one (or
 * compaction off). Naming the built-in id explicitly means the built-in too, so
 * a picker that hands back {@link BUILTIN_COMPACTOR_ID} needs no special case.
 */
export function customCompactorRef(
  config: Pick<AgentConfig, 'compaction'>,
): { id: string; version: number | null } | null {
  // Optional despite the type: configs frozen into a run manifest before this
  // field existed are read as stored, without the schema's default.
  const setting = config.compaction as AgentConfig['compaction'] | undefined
  const ref = setting?.agent
  if (!setting || setting.mode === 'off' || !ref) return null
  return ref.id === BUILTIN_COMPACTOR_ID ? null : ref
}
