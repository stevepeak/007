import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

import type { CancelledBy } from '../engine/failure-route'

import {
  createdAt,
  TOP_LEVEL_ITEM_INDEX,
  WF_RUN_STATUSES,
  WF_RUN_STEP_STATUSES,
} from './schema-common'

// One execution.
export const wfRun = sqliteTable(
  'wf_run',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    workflowVersionId: text('workflow_version_id').notNull(),
    // Opaque host references (no FK).
    subjectId: text('subject_id'),
    correlationId: text('correlation_id'),
    // The host principal the run acted for. Third opaque reference beside the
    // two above — persisted so a failed run can name its user (and attribute
    // its Sentry trace) without the host re-deriving identity from subject_id.
    actorId: text('actor_id'),
    // Opaque host SCOPE (not identity) — see `RunContext.hostContext`. The run
    // itself carries this in its engine params, so it survives a resume without
    // this column; the column exists because a RETRY rebuilds its input from
    // this row, and a retry that silently dropped the firm would re-run a
    // firm-scoped tool with no credential to authenticate with.
    hostContext: text('host_context', { mode: 'json' })
      .$type<Record<string, string>>(),
    triggerKind: text('trigger_kind').notNull(),
    // Cloudflare Workflows run id — used by RunRoom and to scope writes from
    // concurrent attempts to the right row.
    cloudflareRunId: text('cloudflare_run_id'),
    // Stable 32-hex trace id minted at run start. Every per-node Sentry span is
    // seeded with it so the run groups into one distributed trace; the run
    // viewer builds a "View trace in Sentry" deep-link from it. Null for runs
    // started before tracing was wired.
    sentryTraceId: text('sentry_trace_id'),
    // What was DEPLOYED when this row was written: the host's release and the
    // SDK's, as the opaque strings the host pinned into `WF_HOST_RELEASE` /
    // `WF_SDK_RELEASE` at deploy time (a git sha, typically). Two columns, not
    // one, because the SDK is consumed as a submodule and moves on its own
    // clock — "did this run predate the fix" has to be answerable for either.
    // Captured at creation, never updated: a durable run that resumes after a
    // deploy still reads as the release it STARTED on. Null for runs from
    // before this existed and for local dev, where nothing is pinned.
    hostRelease: text('host_release'),
    sdkRelease: text('sdk_release'),
    status: text('status', { enum: WF_RUN_STATUSES })
      .notNull()
      .default('queued'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    error: text('error'),
    // A cooperative stop: set by `requestRunCancel`, read by the engine before
    // it starts each node. The run settles `cancelled` once its in-flight nodes
    // land — a node already running cannot be interrupted. NULL means nobody
    // asked.
    cancelRequestedAt: integer('cancel_requested_at', { mode: 'timestamp' }),
    cancelledBy: text('cancelled_by', { mode: 'json' }).$type<CancelledBy>(),
    output: text('output', { mode: 'json' })
      .notNull()
      .default(sql`'{}'`),
    // Frozen-at-run-start resolution of every floating reference (agents) to
    // the exact published version used, so a run is fully reproducible even as
    // its leaf agents drift. Holds refs, not version content, and stays `[]` on
    // a spawned run, which uses its parent's. See WfRunManifestRef.
    manifest: text('manifest', { mode: 'json' })
      .notNull()
      .default(sql`'[]'`),
    // A free-form Markdown note anyone can write on this run — why it failed,
    // what was tried, what to look at next. Deliberately not private and not
    // authored-attributed: it is a shared scratchpad on one execution, closer to
    // a whiteboard than a comment thread, and the run's own history (steps,
    // logs, changes) already records who did what. Also matched by the runs
    // explorer's search, so a note is how you find a run again later.
    note: text('note'),
    // Marks a run produced by an eval (simulate=true). Since there is no tenant
    // partition, this flag is how the general Runs explorer keeps eval runs out
    // of a firm's view (default listings exclude it). See wf_eval_result.wfRunId.
    isEval: integer('is_eval', { mode: 'boolean' }).notNull().default(false),
    // Nesting. A run spawned by another run — a workflow-call callee, or one
    // item of a durable iteration — carries the three columns below; a
    // top-level run leaves parent_run_id NULL. This is the ONLY link that
    // answers "list the children of this run": correlation_id is inherited but
    // is a host reference (many unrelated runs can share one), sentry_trace_id
    // groups a trace rather than a tree, and the parent's step `meta.childRunId`
    // only points downward.
    parentRunId: text('parent_run_id'),
    /** The iteration or workflow-call node in the PARENT graph that spawned this run. */
    parentNodeId: text('parent_node_id'),
    // 0-based position within a durable iteration's items; TOP_LEVEL_ITEM_INDEX
    // (-1) for a top-level run and for a single workflow-call callee, matching
    // wf_run_step's convention. Never NULL — same reason given there, and so
    // ordering children by it needs no NULL handling.
    itemIndex: integer('item_index').notNull().default(TOP_LEVEL_ITEM_INDEX),
    // What to CALL this item, resolved from the container's `itemTitle`
    // template against THIS item's value at spawn time. NULL when the author
    // set no template, when it resolved to nothing, or for any run that isn't
    // an iteration item — all of which display as "Item N".
    //
    // Denormalised deliberately. The value it was resolved from lives in the
    // child's own trigger step, and every surface that needs the title is a
    // list of SIBLINGS (the picker, the parent's activity feed): resolving it
    // at read time would mean a step read per child, on a poll, to render a
    // label. Resolved once, where the item value is already in hand.
    itemTitle: text('item_title'),
    createdAt: createdAt(),
  },
  (t) => [
    index('wf_run_created_idx').on(t.createdAt),
    index('wf_run_version_created_idx').on(t.workflowVersionId, t.createdAt),
    index('wf_run_subject_idx').on(t.subjectId),
    index('wf_run_eval_created_idx').on(t.isEval, t.createdAt),
    // Drives the nested run listing and the ordered child fan-out.
    index('wf_run_parent_idx').on(t.parentRunId, t.itemIndex),
  ],
)

// Ordered execution trace — one row per node fired. `node_id` is the stable
// UUID from the graph (joined back to the version's graph JSON for display).
//
// A node inside an iteration's subgraph runs once per item, so a single
// `node_id` can produce many rows in one run. `item_index` disambiguates them:
// top-level steps use the sentinel `-1` (never NULL — SQLite treats NULLs as
// distinct in a unique index, which would break the idempotent upsert), and a
// sub-step of iteration container N carries its 0-based item index plus
// `parent_node_id = N`. The unique (run_id, node_id, item_index) constraint is
// what makes the durable recorder's upsert idempotent across `step.do` retries.
export const wfRunStep = sqliteTable(
  'wf_run_step',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    nodeKind: text('node_kind').notNull(),
    /** Iteration container this step ran inside, or NULL for a top-level step. */
    parentNodeId: text('parent_node_id'),
    /** 0-based item index within an iteration; `-1` for a top-level step. */
    itemIndex: integer('item_index').notNull().default(TOP_LEVEL_ITEM_INDEX),
    sequence: integer('sequence').notNull(),
    status: text('status', { enum: WF_RUN_STEP_STATUSES }).notNull(),
    input: text('input', { mode: 'json' })
      .notNull()
      .default(sql`'{}'`),
    output: text('output', { mode: 'json' })
      .notNull()
      .default(sql`'{}'`),
    branchResult: text('branch_result', { mode: 'json' }),
    meta: text('meta', { mode: 'json' })
      .notNull()
      .default(sql`'{}'`),
    /**
     * What this step cost in USD, priced from the run's frozen price table when
     * it was recorded, so a later catalog edit cannot rewrite it. This is the
     * same price Analytics Engine receives. NULL when no price applied: not an
     * agent step, an unpriced model, or a row older than this column. Readers
     * price a NULL against today's catalog.
     */
    costUsdAtRun: real('cost_usd_at_run'),
    /**
     * The fields queries filter and sum on, copied out of `meta` by the recorder
     * (`stepColumnsFromMeta`) so a read never parses a step's transcript and
     * never needs to know which key an agent kind wrote them under.
     */
    agentId: text('agent_id'),
    toolId: text('tool_id'),
    /** Provider-native for a generation step, composite for a decision step. */
    modelId: text('model_id'),
    /** Non-NULL exactly when the step made a model call, even one reporting 0. */
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /**
     * Tool calls that failed inside this agent step. The step still completes —
     * the model got each error back — so this is the only column that says the
     * agent worked around a failure. NULL for a non-agent step, and for an
     * agent step recorded before this column that had no tool errors.
     */
    toolErrorCount: integer('tool_error_count'),
    startedAt: integer('started_at', { mode: 'timestamp' }),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    error: text('error'),
  },
  (t) => [
    index('wf_run_step_run_sequence_idx').on(t.runId, t.sequence),
    uniqueIndex('wf_run_step_run_node_idx').on(t.runId, t.nodeId, t.itemIndex),
    // One arm of the "who used this agent" attribution in `listAgentCalls`:
    // steps that ran on a node referencing the agent, which is how a call
    // recorded before `meta.agentId` was stamped is still found.
    index('wf_run_step_node_idx').on(t.nodeId, t.startedAt),
    // The other arm, and `listToolInvocations`. `started_at` is the second key
    // because both lookups order by it.
    index('wf_run_step_agent_id_idx').on(t.agentId, t.startedAt),
    index('wf_run_step_tool_id_idx').on(t.toolId, t.startedAt),
    // The Workflows list's tool-error rollup reads only the few steps that had
    // one, so the index holds only those.
    index('wf_run_step_tool_errors_idx')
      .on(t.runId)
      .where(sql`${t.toolErrorCount} > 0`),
  ],
)

// Structured progress feed — the human-readable, run-controlled log stream shown
// in the run viewer's Logs panel, which polls these rows (there is no live push
// channel; see ART-25). One row per emitted entry (a node entered/finished, a line we chose
// to print, an agent's internal reasoning, a tool call). Distinct from
// `wf_run_step` (one row per node, the machine trace): this is the narrative.
// `ts` is the engine-stamped emit time (millis) and drives ordering, since many
// entries share a node and a monotonic wall-clock is a stabler sort than a
// row's write time. No unique key — entries are append-only, replaced wholesale
// per-node on the (idempotent) record step, so a retried step can't duplicate.
export const wfRunLog = sqliteTable(
  'wf_run_log',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text('run_id').notNull(),
    nodeId: text('node_id'),
    nodeKind: text('node_kind'),
    sequence: integer('sequence'),
    level: text('level').notNull(),
    message: text('message').notNull(),
    meta: text('meta', { mode: 'json' }),
    // Engine emit time (epoch millis). Primary sort for the feed.
    ts: integer('ts').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('wf_run_log_run_ts_idx').on(t.runId, t.ts),
    index('wf_run_log_run_node_idx').on(t.runId, t.nodeId),
  ],
)
