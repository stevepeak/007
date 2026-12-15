import type { WfAgentKind } from '../engine/agent-kind'
import type { DecisionQuestionType } from '../engine/decision'
import type { DecisionAgentResult } from '../engine/decision-agent'
import type {
  AnyAgentConfig,
  DecisionAgentConfig,
} from '../engine/decision-agent-schema'
import type { AgentConfig, AgentInputKind, AgentOutput } from '../engine/graph'
import type { ModelCapabilities } from '../engine/model-catalog'
import type { AgentNodeMeta } from '../engine/nodes/agent'

export type { AgentNodeMeta } from '../engine/nodes/agent'

export type { AgentConfig, AgentOutput } from '../engine/graph'
export type { WfAgentKind } from '../engine/agent-kind'
export type {
  AnyAgentConfig,
  DecisionAgentConfig,
} from '../engine/decision-agent-schema'

export type WfAgentSummary = {
  id: string
  name: string
  /**
   * Which of the two agent shapes this is (`wf_agent.kind`) — and therefore
   * which schema `config` parses with everywhere below.
   *
   * Every surface that assumes one shape gates on this: the eval editor
   * branches its Sample form on it, the model pickers read a different catalog
   * (`listDecisionModels`) for a decision agent, and the workflow editor's agent
   * node shows a "Judge this" field instead of a conversation link. (An agent
   * node points at either kind through `config.agentId`; the run manifest
   * settles which one it got.)
   */
  kind: WfAgentKind
  description: string | null
  icon: string | null
  color: string | null
  createdAt: number
  /**
   * The `${variables}` the agent's latest published prompt requires, inferred
   * from its body — for a decision agent, from its questions and yes/no definitions.
   * Drives the "requires" side of agent-node data-mapping. Empty when the agent
   * has no published version yet or has no variables.
   */
  inputVariables: string[]
  /**
   * The agent's declared output contract (from its latest published version) —
   * used to show what data an agent node produces. Null when unpublished.
   */
  output: AgentOutput | null
  /**
   * The model id the agent's latest published (or, in {@link WfAgentDetail},
   * current) config resolves through `getModel`. Null when unpublished or the
   * config is malformed. Pair with {@link WfDataClient.listModels} for a label.
   */
  modelId: string | null
  /**
   * The tool ids the agent's config enables. Empty when it uses none, is
   * unpublished, or the config is malformed. Resolve to names/icons via
   * {@link WfDataClient.listTools}.
   */
  toolIds: string[]
  /** Tools a whole connector in `toolIds` would include but this agent may
   * not call. */
  disabledToolIds: string[]
  /**
   * What the agent's model must support (`agentModelRequirements` over the
   * same config). Lets a picker standing in for the agent's model — the eval
   * matrix — gate its rows without fetching the full config. Null when
   * unpublished or the config is malformed, which gates nothing.
   */
  modelRequirements: ModelCapabilities | null
  /**
   * Where the agent's messages come from (`AgentConfig.inputKind`).
   * `'conversation'` → a node pointing at it MUST bind the `conversation` input.
   * `'task'` → it runs on its own rendered user message alone.
   * `'structured'` → it takes a typed object (`inputSchema`); each field is an
   * input. Defaults to `'task'` when the agent is unpublished or its config is
   * malformed.
   */
  inputKind: AgentInputKind
  /** A structured agent's input JSON Schema; null for the other kinds. */
  inputSchema: Record<string, unknown> | null
  /**
   * What a parent agent is told about this one (`AgentConfig.exposedDescription`)
   * — the synthesized `spawn_*` tool's description. Empty when unwritten.
   */
  exposedDescription: string
  /**
   * The agent's newest version number, or null when it has never been
   * published. This is what a float-to-latest reference (an agent node with no
   * version pin) currently resolves to, so the editor can show the version an
   * agent node WOULD run without an extra per-agent fetch.
   */
  latestVersionNumber: number | null
  /**
   * The workflows whose draft or latest published version reference this agent
   * (via an agent node). Populated by {@link WfDataClient.listAgents}; empty in
   * the single-agent {@link WfDataClient.getAgent} summary.
   */
  workflows: { id: string; name: string }[]
  /**
   * Decision agents only — a card's worth of the matrix without its config: how
   * many questions it asks and what verdicts it can reach. Null for a
   * generation agent, and for a decision agent whose config is unreadable.
   */
  decision: WfDecisionAgentSummary | null
  /**
   * Set on an agent that is part of 007 itself rather than a `wf_agent` row —
   * today only the built-in compactor. `getAgent` returns one so it can be
   * shown; `listAgents` never does, so no picker can offer it, and every write
   * to its id is refused.
   */
  builtIn?: { prompt: string; version: number }
}

/** The decision half of {@link WfAgentSummary} — see its `decision` field. */
export type WfDecisionAgentSummary = {
  questionCount: number
  verdicts: string[]
  /** Question ids, in order — what an eval expectation and a rule address. */
  questionIds: string[]
  /**
   * Each question's type and choice keys, in order. The type decides which
   * answer fields exist downstream — a scale routes on `level`, since its
   * `value` is a weighted index that never equals a level key.
   */
  questions: WfDecisionQuestionSummary[]
  /** Every `${name}` the questions interpolate, across prompts and yes/no definitions. */
  inputVariables: string[]
}

/** One question of {@link WfDecisionAgentSummary}. */
export type WfDecisionQuestionSummary = {
  id: string
  type: DecisionQuestionType
  /** Category options or scale levels (lowest first); `[]` for a boolean. */
  choiceKeys: string[]
}

// Structurally identical to `WfVersionSummary` — deliberately, so one
// `VersionsMenu` renders the history of either entity.
export type WfAgentVersionSummary = {
  id: string
  versionNumber: number
  /** The human's own note about the change (may be empty). */
  changeNote: string | null
  /** The AI's git-style summary — null until generated. */
  aiSummaryShort: string | null
  aiSummaryLong: string | null
  createdAt: number
  publishedAt: number | null
}

export type WfAgentDetail = {
  agent: WfAgentSummary
  // `config` is of whichever shape `agent.kind` declares. Narrow on that, not
  // on a field's presence — the two shapes share no field, so a structural test
  // would read as a type guard while actually testing for a typo.
  draft: { config: AnyAgentConfig } | null
  currentVersion: {
    id: string
    versionNumber: number
    config: AnyAgentConfig
  } | null
}

/**
 * Playground: judge one state with a decision agent's DRAFT config, so unsaved
 * question wording is testable before it is published.
 *
 * The decision twin of {@link AgentPreviewInput}, and deliberately much
 * smaller: there is no tool loop to stand in for, no conversation to seed and
 * nothing live to touch, so the whole safety apparatus that surrounds an agent
 * preview has nothing to guard here. One provider call, in and out.
 */
export type DecisionPreviewInput = {
  config: DecisionAgentConfig
  /** The state every question is judged against. Any JSON value. */
  state: unknown
  /** Values for `${…}` tokens in the question prompts and yes/no definitions. */
  variables?: Record<string, string>
  /** Run on this key pool instead of the agent's own. See `engine/key-pools`. */
  keyPoolId?: string
}

export type DecisionPreviewResult = DecisionAgentResult

/**
 * One authored turn in the playground's scratch conversation. Only what a chat
 * thread carries before the agent runs — a role and its text; tool calls belong
 * to the run, not to the history you hand it.
 */
export type AgentPreviewMessage = {
  role: 'user' | 'assistant'
  text: string
}

// Playground: run one agent in isolation. `config` is the editor's live draft
// (so unsaved edits are testable). An agent's inputs are its prompt `${…}`
// variables (`promptVariables`); `input` is the free-form conversational message
// for agents that take one instead. At least one is provided.
export type AgentPreviewInput = {
  config: AgentConfig
  /** Free-form message for a conversational agent (no `${…}` variables). */
  input?: string
  /** Values for the prompt's `${…}` variables, keyed by variable name. */
  promptVariables?: Record<string, string>
  /**
   * Tool ids to execute FOR REAL in this run instead of simulating them. Every
   * other tool is stood in for by the model. Omitted → the whole run is
   * simulated (the safe default): no live call is made and no real data moves.
   */
  liveToolIds?: string[]
  /**
   * Prior turns for an agent whose `inputKind` is `'conversation'` — the history
   * that precedes `input`, in order. Stands in for what a chat trigger's
   * `messages` would supply in a real run; `input` is appended as the current
   * user turn. Omitted/empty → the agent answers with no prior context. Ignored
   * for a task agent, whose only turn is its own `userPrompt`.
   */
  messages?: AgentPreviewMessage[]
  /**
   * The ambient run scope for the tools running live, keyed by
   * {@link ToolContextField} `key` (e.g. `clientOrgId`). The host maps these into
   * the RunContext its `buildRunDeps` reads. Only the keys the live tools
   * declare via `requiresContext` are collected; a simulated run sends none.
   */
  context?: Record<string, string>
  /** Run on this key pool instead of the agent's own. See `engine/key-pools`. */
  keyPoolId?: string
}

/**
 * One agent's executions inside ONE run node, folded into a single row — what
 * the agent editor's "Recent calls" tab lists. The unit is the CALL SITE, not
 * the individual execution: an agent inside an iteration runs once per item, so
 * `callCount` says how many times it ran there and the metrics are the totals
 * across them. No input/output on purpose: the tab answers "how hard did it
 * work, and what did it cost"; the run holds the data, one click away.
 */
export type WfAgentCall = {
  /** The run these calls happened in — links to the run page. */
  runId: string
  /** The graph node that ran them, or a `sub:<primary>:<n>` id for a sub-agent. */
  nodeId: string
  /** How many executions this row folds — >1 only for an iteration fan-out. */
  callCount: number
  /** The 0-based iteration item indexes covered, ascending; empty outside a
   *  fan-out. Lets the caller address each individual call's recorded step. */
  itemIndexes: number[]
  /** The group's worst status — one failed item makes the whole row failed. */
  status: string
  /** The first error across the group, when any call failed. */
  error: string | null
  /** How many of the `callCount` executions failed. */
  failedCount: number
  /** Earliest start, falling back to the run's creation time for a queued call. */
  startedAt: number | null
  /** Latest finish; null while any call is still running. */
  finishedAt: number | null
  /** Summed wall-clock ACROSS the calls; null when no timing was recorded. */
  durationMs: number | null
  workflowId: string | null
  workflowName: string | null
  versionNumber: number | null
  /** Provider-native model id the calls ran on. */
  model: string | null
  /** The agent version resolved from the run manifest, when stamped. */
  agentVersion: number | null
  /** Rounds of the tool loop, summed across the calls. */
  turns: number
  inputTokens: number
  outputTokens: number
  /** Derived USD cost; null when no call ran on a priced model. */
  costUsd: number | null
  /** Per-tool call counts across every call and turn, most-called first. Ids
   *  resolve to names/icons via {@link WfDataClient.listTools}; a `spawn_*` /
   *  `await_subagents` id is a synthesized delegation tool, not a registered one. */
  toolCalls: { toolId: string; count: number }[]
  /** Any call stopped researching early — its token budget, or the model's
   *  context window, ended the loop before `maxTurns` did. */
  stoppedOnTokenBudget: boolean
  stoppedOnContextLimit: boolean
  /** Set when these calls were a SPAWNED sub-agent rather than a graph node. */
  subAgentName: string | null
}

export type AgentPreviewResult = {
  output: { text: string } | Record<string, unknown>
  meta: AgentNodeMeta
}

/** A workflow that points at an agent, and how — see {@link WfAgentBlastRadius}. */
type WfAgentBlastRadiusRef = {
  workflowId: string
  workflowName: string
  /** Labels of the published nodes that point at the agent, subgraphs included. */
  nodes: string[]
  /** Pinned versions in use, when any of those nodes pins one. */
  pinnedVersions: number[]
}

/** What publishing an agent changes, workflow by workflow. */
export type WfAgentBlastRadius = {
  /** Published graphs with an unpinned reference — these change on their next run. */
  floating: WfAgentBlastRadiusRef[]
  /** Published graphs that reference the agent only through a version pin. */
  pinned: WfAgentBlastRadiusRef[]
  /** Workflows that reference it only in an unpublished draft — not live. */
  draftOnly: { workflowId: string; workflowName: string }[]
}
