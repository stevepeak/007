import type { WfKeyPools, WfSdkConfig } from '../../engine/config'
import type {
  AgentConfig,
  NodeExecution,
  WorkflowGraph,
} from '../../engine/graph'
import type { EvalSweepNotice } from '../../engine/run-input'
import type { WfDb } from '../../storage/client'
import type { DashboardAnalytics } from '../../storage/data'
import type { WfChangeSource } from '../../storage/schema'
import type {
  AgentPreviewMessage,
  AgentPreviewResult,
  RetryRunMode,
  ToolContextField,
  WfChangeSummary,
  WfEvalTargetKind,
  WfToolPreviewResult,
} from '../protocol'

// Server-side implementation of the data protocol. The host mounts the returned
// handler at one POST route (e.g. `app/api/wf/route.ts`) and supplies:
//   • resolveDb      — the request-scoped WfDb (from its D1 binding)
//   • resolveContext — the authenticated { userId } for attribution
// Workflows and agents are a single global set; the host gatekeeps who may
// reach this route (e.g. admins only), so the SDK itself stays auth-free.

export type WfServerContext = {
  userId?: string
  /**
   * Display name for `userId` (a name or email). Snapshotted onto rows that
   * show their author — the SDK never resolves host users itself.
   */
  userLabel?: string
  /**
   * Which surface the call came in through, recorded on every `wf_change` row
   * this request writes. Defaults to `'ui'` — the console is the overwhelming
   * majority of callers and the one that existed first.
   *
   * It is worth distinguishing because the actor id alone stopped being enough
   * once staff authorize the MCP with their own accounts: the same person's id
   * now appears on edits they made by clicking and on edits an AI client made
   * on their behalf, and only this field tells those apart.
   */
  source?: WfChangeSource
}

export type CreateWfSdkHandlersOptions<TDeps> = {
  config: Pick<
    WfSdkConfig<TDeps>,
    | 'getModel'
    | 'listModels'
    | 'listProviders'
    | 'listDecisionModels'
    | 'listDecisionProviders'
    | 'getDecider'
    | 'fetchModelCatalog'
    | 'fetchProviderBudget'
    | 'listCredentials'
    | 'toolRegistry'
    | 'referenceKinds'
    | 'triggers'
    | 'resolveConnectorSecret'
    | 'logger'
  >
  /**
   * Absolute path the connector OAuth callback route is mounted at. Must match
   * where the host actually routes `createWfConnectorCallback`, because it is
   * registered with the authorization server as the redirect URI — a mismatch
   * is rejected at authorization time, not at startup.
   * Defaults to `/api/wf/connectors/callback`.
   */
  connectorCallbackPath?: string
  /**
   * Permit http / private-address connector URLs. For pointing a local build at
   * an MCP server on localhost — an explicit opt-in rather than an environment
   * sniff, so nothing decides on its own that a deployment is "dev enough".
   */
  connectorAllowInsecureUrls?: boolean
  resolveDb: (req: Request) => WfDb | Promise<WfDb>
  resolveContext: (req: Request) => WfServerContext | Promise<WfServerContext>
  /**
   * Optional: the host's live bindings (Cloudflare `env`). This is how every
   * env-reading seam on the config gets its credentials on a DATA-plane request
   * — `listModels` / `listProviders`, `fetchModelCatalog` (Refresh) and
   * `fetchProviderBudget` (the budget cards) all receive it as
   * `ModelListContext.env` — and how `config.getModel` reaches a model when the
   * SDK generates publish-dialog change summaries itself.
   *
   * Omit it and those hooks see `env: undefined`: a host that reads its API key
   * out of `ctx.env` will then fail the catalog refresh and report every
   * provider budget as an error, and summaries fall back to a heuristic
   * structural diff. Supply it whenever any config hook reads a binding.
   */
  resolveEnv?: (req: Request) => unknown
  /**
   * Optional: read run telemetry from Cloudflare Analytics Engine, which powers
   * the dashboard's spend and run-volume panels and is the ONLY source for the
   * Workflows step count.
   *
   * Returns null when analytics isn't configured — no API token, or local dev,
   * where AE is unreadable — and the dashboard then answers from D1 exactly as
   * it did before. Any per-panel failure falls back the same way, so wiring this
   * can slow a panel down but can never break one.
   *
   * Note this is a READ credential (an `Account Analytics Read` API token over
   * HTTPS), unrelated to the dataset BINDING the executing Worker writes
   * through — see `WfSdkConfig.resolveTelemetry` for the write side.
   */
  resolveAnalytics?: (
    req: Request,
  ) => DashboardAnalytics | null | Promise<DashboardAnalytics | null>
  /**
   * Optional: which model the SDK summarizes changes with. Defaults to the
   * host's first offered model (`listModels()[0]`).
   */
  summaryModelId?: string
  /**
   * Optional: build a "View trace in Sentry" deep-link for a run from its stable
   * trace id. The host owns the URL shape (org slug, region, route) since only it
   * knows its Sentry config. Returns null to omit the link. Surfaced on
   * `WfRunDetail.run.sentryTraceUrl`.
   */
  sentryTraceUrl?: (traceId: string) => string | null
  /**
   * Optional: build a deep-link for a run's recorded release — the commit page
   * for the sha the host pinned into `WF_HOST_RELEASE` / `WF_SDK_RELEASE` at
   * deploy time. Called once per side; only the host knows which repository
   * each identifier belongs to. Returns null to show the bare identifier.
   * Surfaced on `WfRunSummary.release.{host,sdk}.url`.
   */
  releaseUrl?: (kind: 'host' | 'sdk', release: string) => string | null
  /**
   * Optional: report a handler's 500 to the host's error tracker.
   *
   * The dispatcher CATCHES every handler failure and answers a 500 JSON body,
   * so a wrapper that only sees unhandled throws — `Sentry.withSentry` around
   * the Worker's fetch, say — never learns the request failed at all. Without
   * this hook a broken data-plane call is visible only as a console line, which
   * is exactly how a wf D1 outage on 2026-08-20 produced zero Sentry
   * issues. Only genuine faults arrive here: `BadRequestError` / `ZodError`
   * (400), `NotFoundError` (404), and `UnauthorizedError` (403) all return
   * before it.
   *
   * Called synchronously from the catch. Throwing from it is caught and logged,
   * so an outage in the host's reporting path can never turn a 500 response
   * into a dropped one.
   */
  onError?: (input: {
    err: unknown
    /** The `WfDataClient` method that failed, e.g. `listAgents`. */
    method: string
    /**
     * The authenticated caller — so the report says WHO hit this, not just that
     * someone did. Undefined when `resolveContext` itself was what threw, since
     * there is no resolved identity to attribute in that case.
     */
    ctx?: WfServerContext
    req: Request
  }) => void
  /**
   * Optional override for the built-in AI summarizer — supply this only to
   * replace the SDK's summarization entirely (most hosts don't need to). Returns
   * a git-style `{ short, long }`.
   */
  summarizeChanges?: (input: {
    previousGraph: WorkflowGraph | null
    nextGraph: WorkflowGraph
    ctx: WfServerContext
    req: Request
  }) => Promise<WfChangeSummary>
  /**
   * The same override for agent publishes. Separate from `summarizeChanges`
   * because the payload a host would inspect is a different shape — a config,
   * not a graph — and a host may well want to override one and not the other.
   */
  summarizeAgentChanges?: (input: {
    previousConfig: AgentConfig | null
    nextConfig: AgentConfig
    ctx: WfServerContext
    req: Request
  }) => Promise<WfChangeSummary>
  /**
   * Optional background-work scheduler. When a version is published *without* a
   * ready AI summary, the SDK uses this to generate + persist the summary after
   * the response is sent (on Cloudflare, pass `ctx.waitUntil`). If omitted, the
   * summary is simply left null until the next explicit `summarizeChanges` call.
   */
  waitUntil?: (promise: Promise<unknown>) => void
  /**
   * Optional playground runner for the agent editor — runs one agent draft in
   * isolation against a scratch input. The host supplies live bindings (`env`)
   * and typically delegates to the SDK's `executeAgentPreview` helper (per the
   * injection contract, the model + tools come from the host). If omitted, the
   * `runAgentPreview` method rejects with a "not configured" error.
   */
  runAgentPreview?: (input: {
    config: AgentConfig
    input: string
    promptVariables: Record<string, string>
    /**
     * Tool ids the author asked to run FOR REAL; everything else is simulated.
     * Forward this to `executeAgentPreview` — it's the only thing that makes a
     * playground run touch live services or real data.
     */
    liveToolIds: string[]
    /**
     * Prior turns for a conversational agent — the scratch history the author
     * built in the playground, standing in for a chat trigger's `messages`.
     * Empty for an agent that doesn't work on a conversation.
     */
    messages: AgentPreviewMessage[]
    /**
     * The run scope the live tools need, keyed by `toolContextFields` key. Map
     * these into the RunContext handed to `executeAgentPreview` — the same
     * mapping `runToolPreview` performs — or a live tool runs unscoped.
     */
    context: Record<string, string>
    /**
     * The workspace key pools and the pool the author picked for this run, if
     * any. Forward both to `executeAgentPreview`; without them every model call
     * in the playground uses the host's default credential.
     */
    keyPools: WfKeyPools
    keyPoolOverride?: string
    ctx: WfServerContext
    req: Request
  }) => Promise<AgentPreviewResult>
  /**
   * Optional playground runner for the tool detail page — runs one tool FOR REAL
   * against scratch args. Unlike `runAgentPreview` (which simulates tools), this
   * executes the actual tool with the host's live per-run deps, so it can hit
   * external services, incur cost, and mutate real data. The host supplies live
   * bindings (`env`) and typically delegates to the SDK's `executeToolPreview`
   * helper. If omitted, the `runToolPreview` method rejects with a "not
   * configured" error.
   */
  runToolPreview?: (input: {
    toolId: string
    args: Record<string, unknown>
    /**
     * The playground's context inputs (keyed by the `key`s declared in
     * `toolContextFields`). The host maps these into the RunContext it hands
     * `executeToolPreview` — e.g. `context.clientOrgId` → `correlationId`.
     */
    context: Record<string, string>
    ctx: WfServerContext
    req: Request
  }) => Promise<WfToolPreviewResult>
  /**
   * Optional: the context inputs the tool playground should collect before a
   * real run — the ambient scope (client, acting user, …) that a tool reads from
   * its per-run deps rather than from its AI-visible arguments. Surfaced to the
   * UI verbatim via `listToolContextFields`; the values come back through
   * `runToolPreview`'s `context` bag for the host to map into the RunContext.
   * Omit if the host's tools need no ambient context.
   */
  toolContextFields?: ToolContextField[]
  /**
   * Optional re-dispatch hook for the run viewer's Retry button. The SDK loads
   * the finished run, reconstructs its trigger input from the recorded trigger
   * step, and resolves the workflow's latest version, then hands the host a
   * ready-to-run descriptor; the host owns the actual workflow-instance start
   * (it has the runtime bindings) and returns the new run id. Modes:
   * - `restart` → start fresh on `latestVersionId` from the beginning.
   * - `resume`  → start on `originalVersionId` passing `resumeFromRunId` so the
   *   engine replays the prior run's completed steps and picks up at the failure.
   * If omitted, the `retryRun` method rejects with "not configured".
   */
  retryRun?: (input: {
    mode: RetryRunMode
    source: {
      runId: string
      workflowId: string
      /** The version the failed run executed (used by `resume`). */
      originalVersionId: string
      /** The workflow's current latest version (used by `restart`). */
      latestVersionId: string | null
      triggerKind: string
      triggerInput: unknown
      subjectId: string | null
      correlationId: string | null
      /** The original run's opaque host scope; see `RunContext.hostContext`. */
      hostContext: Record<string, string> | null
    }
    ctx: WfServerContext
    req: Request
  }) => Promise<{ runId: string }>
  /**
   * Optional eval-run launcher. The SDK resolves the row, its set's target, and
   * the concrete `workflowVersionId` to run (it creates/reuses the target agent's
   * hidden wrapper workflow), then hands the host a ready descriptor.
   * The host only starts the graph run — `WORKFLOWS.startGraphRun({
   * workflowVersionId, triggerKind, triggerInput, promptVariables, simulate: true,
   * isEval: true, fixtures })` — and returns the new `wf_run` id (its
   * `workflowRunId`, the id `getRun`/`gradeEvalResult` read). The host owns the
   * start because it holds the runtime bindings. If omitted, `startEvalRun`
   * rejects with "not configured".
   */
  /**
   * Start the workflow that runs an eval sweep, or restart one that died: on
   * Cloudflare, `startEvalSweepWorkflow`. If omitted, launching a sweep rejects
   * with "not configured".
   */
  startEvalSweep?: (input: {
    evalRunId: string
  }) => Promise<{ started: boolean }>
  startEvalRun?: (input: {
    evalRunId: string
    rowId: string
    target: { kind: WfEvalTargetKind; id: string }
    /** The concrete version to run — the agent wrapper's. */
    workflowVersionId: string
    /** The trigger kind to start under (a wrapper is always `manual`). */
    triggerKind: string
    /** The row's initial-condition trigger input (`{}` when unset). */
    triggerInput: unknown
    /** The row's initial-condition prompt variables (`{}` when unset). */
    promptVariables: Record<string, string>
    /** Canned read-tool outputs, keyed by tool id (consumed under `simulate`). */
    fixtures: Record<string, unknown>
    /**
     * Integration mode — let read tools EXECUTE instead of returning a fixture
     * (the host passes this into `startGraphRun` as `liveReads`). The DEFAULT
     * for a tool `toolModes` says nothing about; true only on a Sample migrated
     * from the old sample-wide Live mode. Write tools stay neutralized by
     * `simulate` either way.
     */
    liveReads?: boolean
    /**
     * Per-tool mocked-vs-live, keyed by tool id (the host passes this into
     * `startGraphRun` as `toolModes`). This is where a Sample's tool settings
     * actually live — one answer per tool — with `liveReads` as the fallback.
     */
    toolModes?: Record<string, 'mocked' | 'live'>
    /**
     * The run scope the sample's live tools read, keyed by `toolContextFields`
     * key. Map these into `startGraphRun`'s identity/host fields — the same
     * mapping `runAgentPreview` performs — or a live tool runs unscoped. `{}`
     * when the sample sets none.
     */
    context: Record<string, string>
    /**
     * Matrix cell overrides — swap the target agent's model / system prompt for
     * this run (the host passes them into `startGraphRun` as `agentOverride`).
     * Undefined → the agent's saved value (the plain, non-matrix path).
     */
    modelId?: string
    promptBody?: string
    /**
     * The sweep's key pool. Pass it into `startGraphRun` as `keyPoolOverride`;
     * every model call in the run then uses it.
     */
    keyPoolOverride?: string
    /**
     * Draft override — run against this whole agent config instead of the
     * published version the run manifest would resolve. Set when the agent
     * editor tests its goals against unsaved edits; the host passes it into
     * `startGraphRun` as `agentOverride.config`. Undefined → the published
     * version (the normal path).
     */
    configOverride?: AgentConfig
    /**
     * Run-scoped step policy the host must forward to `startGraphRun`. The SDK
     * always sets it for evals, so a host that drops it silently restores the
     * 20-minute / 3-retry production policy — the exact condition that made a
     * failing eval cell take ~21 minutes to report.
     */
    executionOverride: NodeExecution
    /**
     * Who launched the sweep. `ctx` has no user on it inside the sweep's workflow,
     * so a host that limits a sample's `context` to what a person may see has to
     * check this one.
     */
    launchedBy: string | null
    /** Pass to `startGraphRun`, so the run wakes the sweep waiting on it. */
    sweepNotice?: EvalSweepNotice
    ctx: WfServerContext
    req: Request
  }) => Promise<{ wfRunId: string }>
}
