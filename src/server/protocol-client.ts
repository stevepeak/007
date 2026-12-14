import type { WfAgentKind } from '../engine/agent-kind'
import type {
  DecisionModelOption,
  DecisionProvider,
  ModelCatalog,
  ModelOption,
  ModelProvider,
  ProviderBudget,
} from '../engine/config'
import type { AnyAgentConfig } from '../engine/decision-agent-schema'
import type {
  CheckResult,
  CheckTree,
  EvalCheck,
  EvalSampleInput,
  EvalTools,
} from '../engine/eval-schema'
import type { WorkflowGraph } from '../engine/graph'
import type { TriggerEventOption } from '../engine/trigger-registry'
import type { EvalPlan, EvalRunDrive } from '../eval/plan'
import type { RunEvalInput } from '../eval/run-eval'

import type {
  AgentPreviewInput,
  AgentPreviewResult,
  DecisionPreviewInput,
  DecisionPreviewResult,
  WfAgentBlastRadius,
  WfAgentCall,
  WfAgentDetail,
  WfAgentSummary,
  WfAgentVersionSummary,
} from './protocol-agents'
import type { WfChangeDTO, WfChangeListInput } from './protocol-changes'
import type {
  ConnectorCapability,
  ConnectorDetail,
  ConnectorRefreshResult,
  ConnectorSummary,
  WfConnectorAuthKind,
  WfConnectorTransport,
} from './protocol-connectors'
import type { WfDashboardInput, WfDashboardResult } from './protocol-dashboard'
import type {
  WfEvalResultDTO,
  WfEvalRunDetail,
  WfEvalRunSummary,
  WfEvalSetDetail,
  WfEvalSetSummary,
  WfEvalTargetKind,
} from './protocol-evals'
import type {
  WfFeedbackListInput,
  WfFeedbackListResult,
  WfFeedbackRow,
  WfFeedbackSubmitInput,
} from './protocol-feedback'
import type {
  WfInsightCreateInput,
  WfInsightListInput,
  WfInsightRow,
} from './protocol-insights'
import type {
  RetryRunMode,
  WfRunDetail,
  WfRunListInput,
  WfRunListResult,
  WfRunPrunePreview,
  WfRunPurgeResult,
  WfRunStatusDTO,
  WfRunSummary,
} from './protocol-runs'
import type {
  WfRuntimeSettingsDTO,
  WfRuntimeSettingsUpdateInput,
  WfRuntimeSettingsUpdateResult,
  WfKeyPoolsDTO,
  WfKeyPoolsUpdateInput,
} from './protocol-settings'
import type {
  ReferenceKindOption,
  ToolContextField,
  ToolOption,
  WfToolInvocation,
  WfToolPreviewResult,
} from './protocol-tools'
import type {
  WfChangeSummary,
  WfVersionSummary,
  WfGraphValidation,
  WfWorkflowDetail,
  WfWorkflowListItem,
} from './protocol-workflows'

// The data surface the editor + run-viewer consume. Implemented server-side by
// `createWfSdkHandlers` and over HTTP by `createHttpWfDataClient`.
export interface WfDataClient {
  /** The ENABLED models offered in the editor's pickers (a curated subset). */
  listModels(): Promise<ModelOption[]>
  /**
   * The model providers the host wired up (empty when it declares none). The
   * editor shows only these and groups models under them by `providerId`.
   */
  listProviders(): Promise<ModelProvider[]>
  /**
   * The deciders offered in a decision agent's model picker, and the providers
   * they group under. EMPTY when the host wired no decision provider, so the
   * editor can say none is wired rather than offering a picker that cannot run. Unlike the chat catalog these are served straight from the
   * host config: there is no `wf_decision_model` table, because there is nothing
   * to curate (a host declares exactly the deciders it can resolve).
   */
  listDecisionModels(): Promise<DecisionModelOption[]>
  listDecisionProviders(): Promise<DecisionProvider[]>
  /**
   * The full model catalog + provider status for the Models admin page (every
   * model, enabled and disabled, with pricing/metadata).
   */
  getModelCatalog(): Promise<ModelCatalog>
  /**
   * Every provider's live spend budget, one entry per provider the host
   * declares (including those that report none — see {@link ProviderBudget}).
   * Deliberately SEPARATE from `getModelCatalog`: it calls out to each
   * provider's API, so keeping it its own request lets the Models page and the
   * dashboard paint at full speed and fill the balances in when they land.
   */
  getProviderBudgets(): Promise<ProviderBudget[]>
  /**
   * Pull a provider's catalog from its `/models` endpoint and persist it,
   * preserving which models are enabled. Returns how many were cached and when.
   */
  refreshModels(input: { providerId: string }): Promise<{
    count: number
    refreshedAt: number
  }>
  /** Enable or disable a single model for the platform's pickers. */
  setModelEnabled(input: {
    modelId: string
    enabled: boolean
  }): Promise<{ ok: true }>
  listTools(): Promise<ToolOption[]>

  // ---- MCP connectors -----------------------------------------------------
  /** Whether this deployment can store connector credentials at all. */
  getConnectorCapability(): Promise<ConnectorCapability>
  /** Every configured connector, with its connection status and tool counts. */
  listConnectors(): Promise<ConnectorSummary[]>
  /** One connector and its full discovered tool catalog. */
  getConnector(input: { connectorId: string }): Promise<ConnectorDetail>
  /**
   * Create or update a connector. `id` is the permanent slug — it is embedded
   * in every tool id and therefore in published agent configs, so an update
   * never rewrites it. Omit it to create: the server derives one from the
   * label and returns it.
   */
  saveConnector(input: {
    id?: string
    label: string
    url: string
    transport?: WfConnectorTransport
    authKind?: WfConnectorAuthKind
    scopes?: string | null
    icon?: string | null
    iconName?: string | null
    color?: string | null
    note?: string | null
  }): Promise<{
    ok: true
    /** The connector's id — generated from the label on create. */
    id: string
    /**
     * True when the edit changed the server URL or auth kind and the stored
     * credential was dropped with it — the connector needs a fresh sign-in.
     */
    disconnected: boolean
  }>
  /** Remove a connector, its catalog, and its credential. */
  deleteConnector(input: { connectorId: string }): Promise<{ ok: true }>
  /** Platform-level off switch — withdraws every one of its tools at once. */
  setConnectorEnabled(input: {
    connectorId: string
    enabled: boolean
  }): Promise<{ ok: true }>
  /**
   * Pull the server's `tools/list` and persist it, preserving any side-effect
   * overrides.
   */
  refreshConnector(input: {
    connectorId: string
  }): Promise<ConnectorRefreshResult>
  /**
   * Override a tool's read/write classification. Sticky: the next refresh
   * leaves it alone rather than reverting to the server's annotation.
   */
  setConnectorToolSideEffect(input: {
    toolId: string
    sideEffect: 'read' | 'write'
  }): Promise<{ ok: true }>
  /**
   * Begin an OAuth authorization: returns the URL to send the browser to. The
   * caller navigates there; the server finishes at the mounted callback route.
   */
  startConnectorAuth(input: {
    connectorId: string
    /** Where to land once the round trip completes. */
    returnTo?: string
  }): Promise<{ authorizationUrl: string }>
  /** Store a pasted API key / PAT for a `bearer` connector. */
  saveConnectorToken(input: {
    connectorId: string
    token: string
  }): Promise<{ ok: true }>
  /** Forget a connector's credential, leaving its configuration in place. */
  disconnectConnector(input: { connectorId: string }): Promise<{ ok: true }>
  /** Recent times a tool was called across all runs (tool detail page). */
  listToolInvocations(input: {
    toolId: string
    limit?: number
  }): Promise<WfToolInvocation[]>
  /**
   * The host-declared context inputs the tool playground collects (e.g. which
   * client to scope to). Empty when the host wires none. See {@link ToolContextField}.
   */
  listToolContextFields(): Promise<ToolContextField[]>
  /**
   * The host's inline-reference kinds (`WfSdkConfig.referenceKinds`), for the
   * agent editor's References section. Empty when the host declares none.
   */
  listReferenceKinds(): Promise<ReferenceKindOption[]>
  /**
   * Playground — run a tool FOR REAL against scratch args, with the host's live
   * per-run deps. This is not a simulation: the actual tool executes, so it can
   * call external services, incur cost, and mutate real data. Requires the host
   * to wire the optional `runToolPreview` handler; without it the method rejects
   * with a "not configured" error.
   */
  runToolPreview(input: {
    toolId: string
    args: Record<string, unknown>
    /** Values for the host's declared context fields, keyed by field `key`. */
    context?: Record<string, string>
  }): Promise<WfToolPreviewResult>
  /** The host's declared events + their data — offered in the creation flow. */
  listTriggerEvents(): Promise<TriggerEventOption[]>
  listWorkflows(): Promise<WfWorkflowListItem[]>
  getWorkflow(workflowId: string): Promise<WfWorkflowDetail | null>
  createWorkflow(input: {
    name: string
    description?: string
    graph: WorkflowGraph
  }): Promise<{ workflowId: string; versionId: string }>
  updateDraft(input: {
    workflowId: string
    graph: WorkflowGraph
  }): Promise<void>
  saveVersion(input: {
    workflowId: string
    graph: WorkflowGraph
    /** The human's own note about what changed. */
    changeNote?: string
    /**
     * The AI summary, if the publish dialog already had it in hand. When
     * omitted, the server generates one asynchronously after publishing.
     */
    aiSummary?: WfChangeSummary
    /**
     * The live version number the edit was based on (0 if never published).
     * A publish on top of a newer one is refused with a 409.
     */
    baseVersionNumber?: number
  }): Promise<{ versionId: string; versionNumber: number }>
  /** AI-summarize the changes since the latest published version (publish dialog). */
  summarizeChanges(input: {
    workflowId: string
    graph: WorkflowGraph
  }): Promise<WfChangeSummary>
  updateWorkflow(input: {
    workflowId: string
    name?: string
    description?: string | null
    archived?: boolean
  }): Promise<void>
  discardDraft(input: { workflowId: string }): Promise<void>
  listVersions(workflowId: string): Promise<WfVersionSummary[]>
  getVersion(
    versionId: string,
  ): Promise<{ graph: WorkflowGraph; versionNumber: number } | null>
  /** {@link getVersion} by the workflow's own version number; null if never published. */
  getVersionByNumber(input: {
    workflowId: string
    versionNumber: number
  }): Promise<{ graph: WorkflowGraph; versionNumber: number } | null>
  /**
   * Lint a graph the way the editor's Issues panel does, plus the checks only
   * the server can make (Tool-node args against the live tool catalog). Pass
   * exactly one of `graph` (as authored), `versionId`, or `workflowId` — the
   * last resolves to the workflow's draft, falling back to its published
   * version. Never writes.
   */
  validateGraph(input: {
    workflowId?: string
    versionId?: string
    graph?: WorkflowGraph
  }): Promise<WfGraphValidation>
  listRuns(input: WfRunListInput): Promise<WfRunListResult>
  /**
   * The runs one run spawned — a durable iteration's items, or a workflow-call
   * node's callee — ordered by item index, each with its own cost.
   *
   * Its own method rather than a field on {@link WfDataClient.getRun} or on the
   * list rows, because the two surfaces that need it want it on different
   * clocks: the runs explorer fetches it only for the row someone expands, and
   * the run viewer polls it while the parent is live so item rows fill in as
   * children report. Folding it into either load would make every caller of
   * that load pay for it.
   *
   * Reads `wf_run.parent_run_id`, which is written at SPAWN time, so an item
   * appears here the moment its child instance is created — long before the
   * parent's iteration step records anything.
   */
  listChildRuns(input: { parentRunId: string }): Promise<WfRunSummary[]>
  /** Distinct trigger kinds seen across all runs (filter dropdown). */
  listRunTriggerKinds(): Promise<string[]>
  /**
   * The full run-inspector load: the run row, every recorded step, the whole
   * log feed, and the version's serialized graph.
   *
   * Both options are incremental-read hints for pollers, and both are safe to
   * omit — as every one-shot caller does — for a complete response:
   *
   * - `knownVersionId` — the `workflowVersionId` you already hold the version
   *   block for. The server skips reading it and answers `versionOmitted: true`
   *   with null placeholders. Immutable per version id, so this trades a query
   *   and the entire serialized graph for one string on the wire.
   * - `settledStepCursor` — the highest step {@link WfRunStepDTO.cursor} below
   *   which you hold every step and all of them are `completed`/`skipped`. The
   *   server returns only the steps above it and answers `stepsPartial: true`.
   *   Steps at or below the watermark can never change again, so nothing goes
   *   stale; anything still in flight keeps arriving in full on every tick.
   *
   * A run that only needs to be checked for settlement should call
   * {@link WfDataClient.getRunStatuses} instead — none of this load is free.
   */
  getRun(
    runId: string,
    opts?: { knownVersionId?: string; settledStepCursor?: number },
  ): Promise<WfRunDetail | null>
  /**
   * The settle check: one indexed row, three fields, no steps and no graph.
   *
   * This is what a loop that waits for a run to finish must call. `getRun` is
   * the *inspector* load, and calling it on a timer to read `status` costs a
   * full re-serialization of every step's tool IO — per poll, per waiter.
   * Batched so a loop tracking several runs reads them in one statement, keyed
   * by run id; an absent run row is simply missing from the result.
   */
  getRunStatuses(runIds: string[]): Promise<Record<string, WfRunStatusDTO>>
  /**
   * Re-dispatch a finished run as a NEW run (the original stays as history).
   * The same trigger input is reconstructed from the original run's recorded
   * trigger step. Modes:
   * - `restart` — start fresh from the beginning on the workflow's LATEST
   *   version (pick up graph fixes published since the failed run).
   * - `resume` — reuse the run's ORIGINAL version and replay its completed
   *   steps, re-executing only from the node that failed. Best for transient
   *   failures (a network blip) where re-running the whole graph is wasteful.
   *
   * Requires the host to wire the optional `retryRun` handler hook — without it
   * the method rejects with a "not configured" error.
   */
  retryRun(input: {
    runId: string
    mode: RetryRunMode
  }): Promise<{ runId: string }>
  /**
   * Ask a queued or running run — and every run it spawned — to stop. It stops
   * before its next node, once the nodes already running land, then settles
   * `cancelled` and starts its `on-failure` handler's `cancelled` arm. Returns
   * the runs newly marked; empty when the run had already finished or was
   * already stopping.
   */
  cancelRun(input: { runId: string }): Promise<{ cancelledRunIds: string[] }>
  /**
   * Write (or clear, with an empty note) the run's shared Markdown note — why
   * it failed, what was tried, what to check next. Not private and not
   * attributed: anyone looking at the run can read it and edit it, and the last
   * write wins. Long notes are truncated server-side.
   */
  setRunNote(input: {
    runId: string
    note: string | null
  }): Promise<{ ok: true }>
  /**
   * Delete EVERY run and everything derived from it — steps, the log feed, and
   * the eval results/runs that grade those runs. Feedback rows survive with
   * their `runId` cleared. Definitions (workflows, agents, eval sets) are
   * untouched. Irreversible; the UI gates it behind a modifier-hold + a
   * press-and-hold confirm.
   */
  deleteAllRuns(): Promise<WfRunPurgeResult>
  /** Count what {@link pruneRuns} would delete for this cutoff. Deletes nothing. */
  previewRunPrune(input: {
    /** Epoch millis. Runs created at or after this are kept. */
    before: number
  }): Promise<WfRunPrunePreview>
  /**
   * Delete one page of settled, non-eval runs created before the cutoff, oldest
   * first, with the same cascade as {@link deleteAllRuns}. Runs with an unsettled
   * parent or child are kept. Irreversible; call again until `remaining` is 0.
   */
  pruneRuns(input: {
    /** Epoch millis. Runs created at or after this are kept. */
    before: number
    limit: number
  }): Promise<{ runs: number; remaining: number }>
  /**
   * The home dashboard's rollup — run volume per workflow, spend per model, the
   * outstanding feedback queue, and the newest failures — in one round trip.
   * Everything is derived per request; nothing is precomputed. The server clamps
   * the requested window and returns the one it actually charted.
   */
  getDashboard(input: WfDashboardInput): Promise<WfDashboardResult>

  // Agents — reusable, pre-developed agents that workflow agent nodes point at.
  // Same draft/version lifecycle as workflows; publishing floats into every
  // referencing workflow.
  listAgents(): Promise<WfAgentSummary[]>
  getAgent(agentId: string): Promise<WfAgentDetail | null>
  createAgent(input: {
    name: string
    /**
     * Which shape this agent is, and therefore which schema `config` must
     * match. Omitted → 'generation', which is every agent created before
     * ART-238 and the one the console's plain "New agent" still makes.
     *
     * There is no `updateAgentKind`, deliberately: the two configs share no
     * field, so a conversion would have nothing to carry over and would only
     * ever produce a blank agent under an old name.
     */
    kind?: WfAgentKind
    description?: string
    icon?: string
    color?: string
    config: AnyAgentConfig
  }): Promise<{ agentId: string; versionId: string }>
  updateAgentDraft(input: {
    agentId: string
    config: AnyAgentConfig
  }): Promise<void>
  publishAgent(input: {
    agentId: string
    config: AnyAgentConfig
    changeNote?: string
    /** Ridden along when the publish dialog's summary landed in time. */
    aiSummary?: WfChangeSummary
    /** The live version the edit was based on; see `saveVersion`. */
    baseVersionNumber?: number
  }): Promise<{ versionId: string; versionNumber: number }>
  /** AI-summarize the changes since the latest published version (publish dialog). */
  summarizeAgentChanges(input: {
    agentId: string
    config: AnyAgentConfig
  }): Promise<WfChangeSummary>
  listAgentVersions(agentId: string): Promise<WfAgentVersionSummary[]>
  /**
   * One published version's config. `kind` rides along because a version id is
   * often all a caller holds — restoring history into the editor, diffing two
   * versions — and without it there is no way to know which schema the config
   * it just received satisfies.
   */
  getAgentVersion(versionId: string): Promise<{
    config: AnyAgentConfig
    kind: WfAgentKind
    versionNumber: number
  } | null>
  /** {@link getAgentVersion} by the agent's own version number; null if never published. */
  getAgentVersionByNumber(input: {
    agentId: string
    versionNumber: number
  }): Promise<{
    config: AnyAgentConfig
    kind: WfAgentKind
    versionNumber: number
  } | null>
  updateAgentMeta(input: {
    agentId: string
    name?: string
    description?: string
    icon?: string
    color?: string
  }): Promise<void>
  discardAgentDraft(input: { agentId: string }): Promise<void>
  /** For the publish-warning dialog — how many workflows reference this agent. */
  countAgentReferences(agentId: string): Promise<{ workflows: number }>
  /**
   * The workflows that reference this agent in their draft or latest published
   * version — powers the archive dialog's "disconnect these first" block.
   */
  listAgentReferences(
    agentId: string,
  ): Promise<{ workflows: { id: string; name: string }[] }>
  /** What publishing this agent changes: floating, pinned and draft-only workflows. */
  getAgentBlastRadius(agentId: string): Promise<WfAgentBlastRadius>
  /**
   * Soft-delete the agent (drops it from the agents list + node picker). Rejects
   * if any workflow still references it — the UI blocks first, this is a backstop.
   */
  archiveAgent(agentId: string): Promise<void>
  /**
   * This agent's most recent executions across all runs, newest first, each
   * reduced to its metrics (turns, tokens, cost, per-tool call counts). Powers
   * the agent editor's "Recent calls" section. Real runs only — an eval's
   * simulated runs never appear.
   */
  listAgentCalls(input: {
    agentId: string
    limit?: number
  }): Promise<WfAgentCall[]>
  /** Playground — run an agent draft in isolation against a scratch input. */
  runAgentPreview(input: AgentPreviewInput): Promise<AgentPreviewResult>
  /**
   * Playground — judge one state with a DECISION agent's draft config.
   *
   * Pure SDK, unlike `runAgentPreview`: a decision agent is one call through
   * `WfSdkConfig.getDecider`, with no tool registry to build and no run scope
   * to assemble, so there is no host hook to wire. A host with no decision
   * provider gets a clear refusal rather than a broken playground.
   */
  runDecisionPreview(input: DecisionPreviewInput): Promise<DecisionPreviewResult>

  // Evals — sets (Goals) of rows (Samples) run against a target and graded by a
  // check tree. Data methods operate on the global set (host-gatekept at the
  // route); `startEvalRun` is a host-wired hook, `gradeEvalResult` grades a
  // finished run's trace inside the SDK.
  listEvalSets(input?: {
    includeArchived?: boolean
  }): Promise<WfEvalSetSummary[]>
  /**
   * A Goal with its Samples. `includeArchived` is what makes `deleteEvalRow`
   * reversible — without it an archived Sample is unreadable, so "archive" was a
   * delete in all but name. `rowCount` stays over non-archived rows either way.
   */
  getEvalSet(
    setId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<WfEvalSetDetail | null>
  createEvalSet(input: {
    name: string
    description?: string
    /** Defaults to `agent`, the only target kind. */
    targetKind?: WfEvalTargetKind
    targetId: string
    /** Version pin for the target: null/omitted floats to latest. */
    targetVersion?: number | null
    /** Defaults to `manual`: a goal always runs through its manual wrapper. */
    triggerKind?: string
  }): Promise<{ setId: string }>
  updateEvalSet(input: {
    setId: string
    name?: string
    description?: string | null
    targetKind?: WfEvalTargetKind
    targetId?: string
    targetVersion?: number | null
    triggerKind?: string
    archived?: boolean
  }): Promise<{ ok: true }>
  /** Hard-delete a set and its rows (runs/results are kept as history). */
  deleteEvalSet(setId: string): Promise<{ ok: true }>
  /**
   * Create (no `id`) or update (with `id`) a row; validates the JSON payloads.
   *
   * On the update path an OMITTED `input` / `tools` / `checks` means "leave it
   * alone": the field is merged over what the row already holds rather than
   * reset to its empty default. Pass the empty value to clear one.
   */
  upsertEvalRow(input: {
    id?: string
    setId: string
    name: string
    description?: string | null
    input?: EvalSampleInput
    tools?: EvalTools
    checks?: CheckTree
    sortOrder?: number
  }): Promise<{ rowId: string }>
  /** Soft-delete a row (drops out of the set + its row count). */
  deleteEvalRow(rowId: string): Promise<{ ok: true }>
  /** Un-archive a row, putting it back in its Goal. Undo for `deleteEvalRow`. */
  restoreEvalRow(rowId: string): Promise<{ ok: true }>

  /**
   * Create a sweep and start the workflow that runs it. The caller only has to
   * poll `getEvalRun`, and nothing it does can stop or disturb the sweep.
   */
  launchEvalSweep(input: RunEvalInput): Promise<{ evalRunId: string }>
  /**
   * Start the workflow for a sweep that exists, or restart one that died. Answers
   * `started: false` when it is already going or already finished. A host-wired
   * hook; without it the method rejects with a "not configured" error.
   */
  startEvalSweep(input: { evalRunId: string }): Promise<{ started: boolean }>
  /** Create the umbrella eval run over one or more sets (status `queued`). */
  createEvalRun(input: {
    setIds: string[]
    total?: number
    /**
     * The frozen sweep manifest (`EvalPlan`) — every cell this run was launched
     * to produce. Persisting it is what makes the run resumable by a driver
     * other than its launcher; omitted, the run behaves as it did before and
     * only its launcher can finish it.
     */
    plan?: EvalPlan
  }): Promise<{ evalRunId: string }>
  /**
   * The state a sweep needs to run: the frozen plan, its status, and the cell
   * identity of every result already written.
   *
   * Separate from `getEvalRun` because this is polled for the length of a run
   * and that one is a report load — live cost/latency stats per result, snapshot
   * drift, previous-hash lookups. Returns null when the run is missing.
   *
   * The plan never changes after creation, so a sweep that already holds it
   * passes `withPlan: false` and gets `plan: null` back instead of re-reading
   * the largest column on the row every tick.
   */
  getEvalRunDrive(
    evalRunId: string,
    opts?: { withPlan?: boolean },
  ): Promise<EvalRunDrive | null>
  /**
   * Start ONE row's run for real — a `simulate: true, isEval: true` graph run
   * against the set's target, applying the row's tool setting. This
   * is a host-wired hook (mirrors `retryRun`): the SDK resolves the row + target
   * and hands the host a descriptor; the host owns the workflow-instance start
   * (it has the runtime bindings) and returns the new `wf_run` id. Without the
   * hook wired the method rejects with a "not configured" error.
   */
  startEvalRun(input: {
    evalRunId: string
    rowId: string
    /** Matrix cell: override the target agent's model (composite catalog id). */
    modelId?: string
    /** Matrix cell: replace the target agent's system prompt (baseline omits it). */
    promptBody?: string
    /**
     * Run against this whole agent config instead of the target's published
     * version — how the agent editor tests its goals against an UNSAVED draft.
     * Nothing is persisted: the config travels with this one run. Omitted → the
     * published version the run manifest resolves (the normal path).
     */
    config?: AnyAgentConfig
    /** The sweep's key pool, from its plan. See `EvalPlan.keyPoolId`. */
    keyPoolId?: string
    /** Event the run sends its sweep when it settles. See `EvalSweepNotice`. */
    sweepEvent?: string
  }): Promise<{ wfRunId: string }>
  /**
   * Run and grade ONE cell of a DECISION-agent sweep, in a single call.
   *
   * The whole of a decision cell: resolve the target's config (or the caller's
   * draft override), judge the Sample's state in one provider call, grade the
   * answers deterministically and persist the result. There is no `wf_run` to
   * start and poll because a decision agent has no graph — which is also why
   * this returns the finished result rather than a run id.
   *
   * It writes a `wf_eval_result` on every path a verdict is reached, exactly
   * as `gradeEvalResult` does; a THROW means no row was written and the caller
   * records the failure (see `runEvalSweep`), preserving the invariant that
   * every requested cell lands something.
   */
  runDecisionEvalCell(input: {
    evalRunId: string
    rowId: string
    /** Matrix cell: override the agent's decision model (composite catalog id). */
    modelId?: string
    /** Matrix cell: which best-of-N attempt this is. */
    attempt?: number
    /** The run's judge, from its plan; see `gradeEvalResult`. */
    decisionJudgeModelId?: string
    /** Grade this decision config instead of the published version (a draft). */
    config?: AnyAgentConfig
    /** The sweep's key pool, from its plan. See `EvalPlan.keyPoolId`. */
    keyPoolId?: string
  }): Promise<WfEvalResultDTO>
  /**
   * Ask one judge check about an answer, with no run and nothing stored — the
   * check editor's "Try this check". Graded by the same code a run uses, so
   * the probability it shows is the one a run would record.
   */
  previewJudgeCheck(input: {
    check: EvalCheck
    /** The answer to judge: what the target's `output` would be. */
    output: unknown
    /** Omit = the deployment's default decision judge. */
    decisionJudgeModelId?: string
  }): Promise<{ result: CheckResult; decisionJudgeModelId: string | null }>
  /**
   * Grade a finished row run: load the `wf_run` trace, evaluate the row's check
   * tree (judge checks use the host's decider seam), and persist the verdict as a
   * result. Pure SDK — no host hook.
   */
  gradeEvalResult(input: {
    evalRunId: string
    rowId: string
    wfRunId: string
    /** Matrix cell identity to stamp on the result (all optional for a plain run). */
    modelId?: string
    promptLabel?: string
    promptBody?: string
    attempt?: number
    /**
     * The run's judge, from its plan: the decision model every judge check is
     * graded by. The judge is the measuring instrument, so every cell of a
     * sweep is graded by the same one.
     */
    decisionJudgeModelId?: string
  }): Promise<WfEvalResultDTO>
  /**
   * Record a cell that never produced a gradeable run — the run failed, was
   * cancelled, or was still executing when the orchestrator stopped waiting.
   *
   * Separate from `gradeEvalResult` on purpose: that method requires a finished
   * `wf_run` and calls the judge model, whereas this one must be cheap and must
   * work even when `startEvalRun` itself threw and there is no run id at all.
   * Every cell writing SOME row is what keeps the run's `total` honest — a cell
   * with no row silently doesn't count, which is how a provider outage rendered
   * as "0 results" with no explanation.
   */
  recordEvalFailure(input: {
    evalRunId: string
    rowId: string
    /** The run that was started, when one was. */
    wfRunId?: string
    /** Human-readable reason, shown verbatim in the report. */
    error: string
    /** Matrix cell identity to stamp on the result (all optional for a plain run). */
    modelId?: string
    promptLabel?: string
    promptBody?: string
    attempt?: number
  }): Promise<WfEvalResultDTO>
  /** Roll up an eval run's results into its final counts/score + status. */
  finalizeEvalRun(input: { evalRunId: string }): Promise<WfEvalRunSummary>
  /**
   * Call off a sweep that is still queued or running.
   *
   * Nothing is killed: the status is the signal. `runEvalSweep` reads it before
   * starting each cell and stops, so cells already in flight finish and no further
   * cell is launched.
   * A sweep is billed per cell, so being unable to stop one was money that could
   * only be watched.
   *
   * `cancelled: false` means the run had already reached a terminal status;
   * writing `cancelled` over a finished report would rewrite its history, so
   * that is refused rather than applied.
   */
  cancelEvalRun(evalRunId: string): Promise<{
    cancelled: boolean
    /** The run's status after the attempt — the authority on what happened. */
    status: string
    /** Cells that had already recorded a result when it was stopped. */
    settled: number
    total: number
  }>
  /**
   * The change log, newest first — who changed what, and when.
   *
   * Reads across every entity kind, so an empty filter is the global feed and a
   * filled one is an asset's own history.
   */
  listChanges(input?: WfChangeListInput): Promise<WfChangeDTO[]>

  listEvalRuns(input?: { limit?: number }): Promise<WfEvalRunSummary[]>
  getEvalRun(evalRunId: string): Promise<WfEvalRunDetail | null>

  // Feedback — thumbs up/down + optional note a human leaves on an answer, plus
  // the staff-side triage view. Data is a single global set keyed by opaque host
  // ids (like runs); the host gatekeeps the route. The rater is stamped from the
  // authenticated context server-side, never trusted off the input.
  /** Submit / change / clear (`rating: null`) a subject's thumb. */
  submitFeedback(input: WfFeedbackSubmitInput): Promise<{ ok: true }>
  /** The triage list — filtered rated subjects + facet dropdowns. */
  listFeedback(input: WfFeedbackListInput): Promise<WfFeedbackListResult>
  /** Toggle a subject's triage acknowledgement (staff acted on it). */
  setFeedbackAcknowledged(input: {
    subjectId: string
    acknowledged: boolean
  }): Promise<{ ok: true }>
  /**
   * Set (or clear, with `null`) the staff-only internal note — a resolution log
   * kept alongside the customer's `note`, e.g. how the feedback was fixed.
   */
  setFeedbackInternalNote(input: {
    subjectId: string
    note: string | null
  }): Promise<{ ok: true }>
  /** Re-hydrate current rating/note for a set of subjects (host read path). */
  getFeedbackForSubjects(input: {
    subjectIds: string[]
  }): Promise<WfFeedbackRow[]>

  // Insights — questions someone wants an agent to investigate. Recorded only:
  // nothing executes them yet. The author is stamped from the authenticated
  // context server-side.
  createInsight(input: WfInsightCreateInput): Promise<WfInsightRow>
  /** Newest-first; active by default, archived with `archived: true`. */
  listInsights(input: WfInsightListInput): Promise<WfInsightRow[]>
  /** Archive or restore. Archiving hides an insight; it never deletes it. */
  setInsightArchived(input: {
    id: string
    archived: boolean
  }): Promise<{ ok: true }>

  // Workspace runtime settings — timeouts, budgets and retries every new run
  // snapshots when it starts. See `engine/settings`.
  getRuntimeSettings(): Promise<WfRuntimeSettingsDTO>
  /**
   * Merge `values` (after `reset`) over the current settings, validate, and
   * save. Rejected with the errors when any cross-field rule fails; warnings
   * come back in `issues` and do not block. Applies to runs started afterwards.
   */
  updateRuntimeSettings(
    input: WfRuntimeSettingsUpdateInput,
  ): Promise<WfRuntimeSettingsUpdateResult>

  // API key pools — which host credentials serve each model call. See
  // `engine/key-pools`.
  getKeyPools(): Promise<WfKeyPoolsDTO>
  /**
   * Replace the pools. Rejected when the document is invalid or a pool names a
   * credential the host doesn't have. Applies to runs started afterwards.
   */
  updateKeyPools(input: WfKeyPoolsUpdateInput): Promise<WfKeyPoolsDTO>
}

// The RPC envelope. One POST route, dispatched on `method`.
export type WfRpcRequest = { method: string; params: unknown }
