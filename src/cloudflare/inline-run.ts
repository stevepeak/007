import { encodeRunPoint } from '../analytics/points'
import { withRunConnectors } from '../connectors/registry'
import type { RunContext, WfSdkConfig } from '../engine/config'
import { errorFeedLine } from '../engine/error-detail'
import { executeWorkflow, type ResumeStep } from '../engine/executor'
import {
  classifyFailure,
  failedNodeIdOf,
  failureStatusCode,
} from '../engine/failure-route'
import type { WfRunManifestEntry } from '../engine/graph'
import { failureHandlerGraphOf } from '../engine/graph-failure-handler'
import {
  notifyHostSafely,
  resolveWfLogger,
  type WfLogger,
} from '../engine/logger'
import { modelBudgetFor } from '../engine/model-budget'
import { resolveNodeTimeoutMs } from '../engine/node-timeout'
import type { ChildWorkflowRunner } from '../engine/nodes/workflow'
import { errorMessage } from '../engine/run-node'
import type { RunLogEntry, StreamSink } from '../engine/stream-sink'
import { safeWrite } from '../engine/telemetry'
import type { TriggerRegistry } from '../engine/trigger-registry'
import { createWfDb, type WfDb } from '../storage/client'
import {
  completeRun,
  createLiveLogWriter,
  failRun,
  getRunCancelRequest,
  getRunStatuses,
  getRunManifest,
  getVersionGraph,
  hydrateRunManifest,
  loadModelPriceMap,
  loadResumeSteps,
  markRunCancelled,
  markRunDone,
  markRunResumed,
  markRunRunning,
  resolveRunManifest,
  setRunManifest,
} from '../storage/data'

import {
  calleeEventType,
  type CalleeDoneEvent,
  type CalleeDoneWire,
  unwrapCalleeWire,
} from './callee-protocol'
import {
  reportCalleeResultBestEffort,
  spawnCalleeRun,
  spawnFailureHandlerRun,
  type SpawnedChildRun,
} from './child-run'
import { notifyEvalSweep } from './eval-sweep-start'
import type { GraphWorkflowEnv, GraphWorkflowParams } from './graph-workflow'
import { logRowOf } from './graph-workflow-dispatch-logs'
import { LIVE_LOG_WINDOW_MS } from './graph-workflow-dispatch-node-sink'
import {
  createTelemeteredRecorder,
  resolveTelemetrySink,
  runDims,
  runPointCounts,
  withRunCounts,
} from './graph-workflow-telemetry'
import { runContextFor } from './run-context'
import { createRunCounters } from './step-counter'
import { flushTraces, nodeSpanInfo, withNodeSpan } from './tracing'

// The INLINE backend — the peer of `graph-workflow.ts`.
//
// Same Scheduler, same `runNode`, same recorder, same output contract; the whole
// difference is who owns the process. The durable backend hands each node to
// Cloudflare Workflows as three journaled `step.do` calls and gets durability,
// step retry, and resume in return. This one runs the walk as plain awaits
// inside the run's own RunRoom Durable Object, and gets latency back:
//
//   • no journal writes, no `enter:`/`run:`/`record:` step trio per node
//   • no multi-step cold start before the first node fires
//   • the sink is a LOCAL call — `log()` broadcasts straight down the room's
//     already-open WebSocket instead of an RPC hop per entry. This is what makes
//     token streaming possible later; it is structurally impossible across a
//     `step.do` boundary, whose body is journaled as JSON.
//
// What it gives up, and why that is the right trade for interactive runs:
//
//   • No step-level retry. A transient provider blip fails the node rather than
//     replaying it. Acceptable where a human is watching and can just ask again;
//     not acceptable for a 20-minute ingestion pipeline.
//   • No retry-as-a-new-run. `resumeFromRunId` naming a DIFFERENT run is
//     rejected outright rather than silently ignored — a caller asking for the
//     durable engine's "retry from the failed node into a fresh run" must not
//     quietly get a fresh run instead.
//   • Durability across eviction is IN PLACE, not journaled: if the DO holding
//     the run is restarted mid-walk (a deploy does this to every DO), the room
//     notices on its next alarm and calls back in here with `resumeFromRunId`
//     set to the run's OWN id. The completed `wf_run_step` rows are the journal;
//     the interrupted node and everything after it re-execute. See
//     `RunRoom.alarm` for the detection, and `resumeSteps` for the seeding.

/**
 * The slice of `RunRoom` the inline backend drives — now just the answer buffer.
 *
 * It was once the run's whole live surface (status, output, error, log and
 * progress fan-out). All of that was removed with the unread WebSocket channel:
 * D1 already carried the same facts for the consumers that actually read them,
 * so the room's copy was written and never looked at. The answer buffer stays
 * because it has a real reader — `getAnswerSince`, polled by the chat bridge.
 */
export interface InlineRunRoom {
  appendAnswer(text: string): void
  /**
   * Park until a called workflow reports its result — this engine's
   * `step.waitForEvent`. Lives on the room rather than in this module because
   * the room is the only thing both halves can address: the walk runs inside
   * it, and the child reaches it by id. See `RunRoomBase.waitForCallee`.
   */
  waitForCallee(eventType: string, timeoutMs: number): Promise<CalleeDoneWire>
  /** Hand a result to whoever is waiting on `eventType`. Used here only to
   *  cancel a wait whose spawn never happened. */
  deliverCallee(eventType: string, wire: CalleeDoneWire): void
}

/**
 * Build the run's sink: every entry the engine emits is persisted to
 * `wf_run_log`.
 *
 * Persisting live (rather than rewriting a node's feed once it settles, as the
 * durable backend's `record:` step does) is what makes a run observable while it
 * runs — every consumer polls the persisted feed, so without it a long agent
 * node is invisible until it finishes.
 *
 * The ordinal bookkeeping the durable path needs — counting a node's existing
 * rows so a replayed attempt lands in a fresh id range — has no analogue here:
 * nothing replays, so a plain per-node counter is enough, and a node's feed is
 * append-only and never rewritten.
 *
 * Lines are held for the durable sink's {@link LIVE_LOG_WINDOW_MS} so a burst
 * shares one write. A microtask window was not enough: an agent's parallel tool
 * calls each log as they resolve, tens of ms apart, and every one of those was
 * its own single-row upsert — an N+1 on every eval run, which runs inline
 * (Sentry WEB-38..3B). Nothing reads this feed faster than the run viewer's
 * poll, and the run is never settled with lines still held: `flush` runs
 * before the answer is published, before completion, and before a failure is
 * recorded. The feed is append-only, so a late batch can't duplicate anything.
 *
 * Both writes are best-effort by contract: a dropped progress line must never
 * fail the node that was merely describing itself.
 */
function createInlineSink(
  db: WfDb,
  room: InlineRunRoom,
  runId: string,
  logger: WfLogger,
): StreamSink & { flush: () => Promise<void> } {
  const ordinals = new Map<string, number>()
  const writer = createLiveLogWriter(db, { windowMs: LIVE_LOG_WINDOW_MS })
  return {
    flush: writer.flush,
    log: async (entry) => {
      const stamped: RunLogEntry = { ...entry, ts: entry.ts ?? Date.now() }
      // Entries with no node id (run-level lines) are dropped — a live row's
      // deterministic id is keyed on the node, so there is nowhere to put them.
      const nodeId = stamped.nodeId
      if (nodeId) {
        const ordinal = ordinals.get(nodeId) ?? 0
        ordinals.set(nodeId, ordinal + 1)
        try {
          await writer.append({
            runId,
            nodeId,
            ordinal,
            entry: logRowOf(stamped),
          })
        } catch (err) {
          logger.warn('[wf] inline sink persist failed', err)
        }
      }
    },
    // Defining this at all is what enables streaming for this run — see
    // `StreamSink.delta`. The inline engine can carry a token stream because
    // the walk runs in one process with no `step.do` boundary between the model
    // and the room; the durable backend's sink deliberately omits it.
    //
    // Synchronous and unpersisted by design: `room` here is the Durable Object
    // instance itself, so this is a local string append, not an RPC or a write.
    // That is the only reason it is affordable per token.
    delta: (text) => {
      try {
        room.appendAnswer(text)
      } catch (err) {
        logger.warn('[wf] inline sink delta failed', err)
      }
    },
  }
}

/**
 * The inline engine's half of a workflow-call node: give the callee a run of its
 * own, then park until it reports back.
 *
 * The shape is the durable backend's `dispatchCallee`, minus the journal —
 * register the wait, spawn, await, unwrap — and that symmetry is the point. A
 * callee behaves the same whichever engine its CALLER happens to be on, and the
 * engine the callee itself runs on is read from its own trigger inside
 * `spawnCalleeRun`, so an inline run can call a durable workflow and vice versa.
 *
 * The wait is registered BEFORE the spawn, so a callee that finishes almost
 * instantly cannot report into an empty room.
 */
export function buildChildWorkflowRunner<E extends GraphWorkflowEnv>(args: {
  env: E
  db: WfDb
  room: InlineRunRoom
  p: GraphWorkflowParams
  manifest: WfRunManifestEntry[]
  triggers: TriggerRegistry
}): ChildWorkflowRunner {
  const { env, db, room, p, manifest, triggers } = args
  return async ({ node, entry, triggerInput }) => {
    const eventType = calleeEventType(node.id)
    // The calling node's own declared timeout, exactly as it bounds a durable
    // parent's `waitForEvent` — so the author's one knob bounds the wait on
    // both engines.
    const settled = room.waitForCallee(
      eventType,
      resolveNodeTimeoutMs(
        node,
        p.runContext.executionOverride,
        p.runContext.settings,
      ),
    )
    let spawned: SpawnedChildRun
    try {
      spawned = await spawnCalleeRun(env, db, {
        entry,
        triggers,
        triggerInput,
        parentRunId: p.workflowRunId,
        nodeId: node.id,
        runContext: p.runContext,
        manifest,
        traceId: p.runContext.traceId,
        // This run lives in a room, not an instance: the child reports by RPC.
        parent: { kind: 'room', roomId: p.runId },
        eventType,
      })
    } catch (err) {
      // Nothing will ever report under this event type now. Settle the wait
      // rather than leave the room holding a timer for a child that was never
      // created.
      room.deliverCallee(eventType, { ok: false, error: errorMessage(err) })
      await settled.catch(() => undefined)
      throw err
    }
    return {
      output: unwrapCalleeWire({
        wire: await settled,
        failed: `Called workflow "${entry.name}" failed`,
      }),
      childRunId: spawned.childRunId,
      engine: spawned.engine,
    }
  }
}

export type RunInlineGraphDeps<E> = {
  /** Host Env (live bindings) — carries `DB` and is passed back to the host. */
  env: E
  /** The run's own RunRoom. Inside the DO this is `this`. */
  room: InlineRunRoom
  params: GraphWorkflowParams
  /**
   * Set when this is the room picking the run back up after a restart: which
   * attempt this is (1-based) and why. Requires `params.resumeFromRunId ===
   * params.workflowRunId`. Absent on a first start.
   */
  resume?: { attempt: number; reason: string }
}

/**
 * Record an inline run as failed (or cancelled, when it was asked to stop) and
 * tell everyone who is waiting — the same writes the run's own catch performs,
 * exposed so the room can perform them for a run it has given up resuming (see
 * `RunRoom.alarm`): the row, the caller parked on this callee, the host's
 * `onRunFailed`, and the workflow's own `on-failure` arm. Never throws.
 *
 * `err` is the thrown value when there is one; the room has only a message.
 */
export async function recordInlineRunFailure<TDeps, E extends GraphWorkflowEnv>(
  config: WfSdkConfig<TDeps>,
  deps: { env: E; params: GraphWorkflowParams },
  message: string,
  err?: unknown,
): Promise<void> {
  const { env, params: p } = deps
  const db = createWfDb(env.WF_DB)
  const logger = resolveWfLogger(config.logger)
  const runContext = runContextFor(p, env)
  try {
    const cancel = await getRunCancelRequest(db, p.workflowRunId)
    const route = cancel ? 'cancelled' : classifyFailure(err ?? message)
    // The handler starts BEFORE the run is marked failed, so anyone who sees
    // `failed` can already see whether a handler — and with it a fallback
    // answer — is coming (`getFailureHandlerRun`). No handler for a handler run.
    if (!p.failureHandler) {
      await notifyHostSafely({
        name: 'on-failure-handler',
        fn: async () => {
          const version = await getVersionGraph(db, p.workflowVersionId)
          if (!version) return
          const manifest =
            (await getRunManifest(db, p.workflowRunId)) ??
            p.inheritedManifest ??
            []
          await spawnFailureHandlerRun(env, db, {
            graph: version.graph,
            workflowVersionId: p.workflowVersionId,
            runContext: p.runContext,
            manifest,
            traceId: p.runContext.traceId,
            payload: {
              route,
              error: message,
              runId: p.workflowRunId,
              failedNodeId: failedNodeIdOf(err),
              statusCode: failureStatusCode(err),
              cancelledBy: cancel?.by,
              input: p.triggerInput,
            },
          })
        },
        logger,
      })
    }
    if (cancel) {
      await markRunCancelled(db, { runId: p.workflowRunId, error: message })
    } else {
      await failRun(db, { runId: p.workflowRunId, error: message })
    }
    // Wake the caller BEFORE the host callback: a callee that dies silently
    // leaves its caller parked until the calling node's timeout, turning a
    // legible failure into a long stall.
    await reportCalleeResultBestEffort({
      env,
      sub: p.subRun,
      payload: { ok: false, error: message },
      runId: p.workflowRunId,
      logger,
    })
    await notifyEvalSweep({
      env,
      notice: p.sweepNotice,
      runId: p.workflowRunId,
      logger,
    })
    if (config.onRunFailed) {
      await notifyHostSafely({
        name: 'on-failed',
        fn: () => {
          return config.onRunFailed!(runContext, {
            error: message,
            workflowRunId: p.workflowRunId,
            route,
          })
        },
        logger,
      })
    }
  } catch (recordErr) {
    // Nothing left to report to — log and let the run sit in whatever state
    // it reached. The host's poller treats a stalled run as failed.
    logger.error(
      '[wf] inline run failed AND could not record the failure',
      recordErr,
    )
  }
  logger.error(`[wf] inline run ${p.workflowRunId} failed: ${message}`)
}

/**
 * Execute one graph run to completion, inline. Owns the same run lifecycle the
 * durable backend's orchestrator owns — manifest freeze, run status, room status
 * — so both backends leave an identical `wf_run` / `wf_run_step` / `wf_run_log`
 * trace and the run viewer cannot tell them apart.
 *
 * Never throws: a failed run is recorded as failed (D1 + room) and swallowed,
 * because the caller is a fire-and-forget DO task with nowhere to report to.
 */
export async function runInlineGraph<TDeps, E extends GraphWorkflowEnv>(
  config: WfSdkConfig<TDeps>,
  deps: RunInlineGraphDeps<E>,
): Promise<void> {
  const { env, room, params: p, resume } = deps
  const db = createWfDb(env.WF_DB)
  // Resolved once for the whole run and threaded into every best-effort helper
  // below, so the guard around a throwing host logger is allocated once.
  const logger = resolveWfLogger(config.logger)
  const sink = createInlineSink(db, room, p.workflowRunId, logger)
  let runContext: RunContext = runContextFor(p, env)

  // Telemetry, on equal footing with the durable backend — this is a real
  // production path (a graph's trigger picks its engine), so leaving it out
  // would silently under-report every number the dashboard shows.
  const telemetry = resolveTelemetrySink(config, env)
  const counters = createRunCounters()
  const startedAtMs = Date.now()
  // `workflowId` is filled in below once the version row is read; a run that
  // dies before that still emits a point, indexed on the version id.
  let dims = runDims({
    workflowId: '',
    workflowVersionId: p.workflowVersionId,
    runId: p.workflowRunId,
    runContext: p.runContext,
  })
  let deliveredOutputNodeId: string | null = null
  const emit = (status: 'completed' | 'failed', args: { error?: string }) => {
    return safeWrite(
      telemetry,
      encodeRunPoint(dims, {
        status,
        outputNodeId: deliveredOutputNodeId,
        // Inline runs bill no Workflows steps — that zero, next to a durable
        // run's count, is the whole point of recording the engine.
        engine: 'inline',
        error: args.error,
        startedAtMs,
        finishedAtMs: Date.now(),
        workflowSteps: 0,
        ...runPointCounts({ counters, telemetry }),
      }),
      logger,
    )
  }

  // The lifecycle callbacks are driven from HERE, not from inside
  // `executeWorkflow`, so they fire in the same order the durable backend's
  // `deliverOutput` fires them: persist the outcome first, notify the host
  // second (see `onOutput` below).
  // Left to the executor, `onRunComplete` would run while `wf_run` still said
  // `running` — a host callback that reads the run back would see a stale row.
  const execConfig: WfSdkConfig<TDeps> = {
    ...config,
    onRunComplete: undefined,
    onRunFailed: undefined,
  }

  // This run may itself BE a callee. Reporting is best-effort from here: unlike
  // the durable backend, which has a retried step to lean on, a failed report
  // has nowhere to be retried — so it is logged and the caller's own wait times
  // out, which is the same outcome as a child that died silently.
  //
  // Size: the answer travels whole, since this engine has no step boundary to
  // spill it at (a durable callee's Output is usually already a blob pointer by
  // the time it reports). A durable CALLER is woken by `sendEvent`, whose
  // payload caps at 1 MiB — fine for the interactive, text-shaped work this
  // engine exists for, and the reason a callee that returns bulk should be on
  // the durable engine, which is its own trigger's call to make.
  const sub = p.subRun
  const report = async (payload: CalleeDoneEvent): Promise<void> => {
    await reportCalleeResultBestEffort({
      env,
      sub,
      payload,
      runId: p.workflowRunId,
      logger,
    })
    await notifyEvalSweep({
      env,
      notice: p.sweepNotice,
      runId: p.workflowRunId,
      logger,
    })
  }

  // Per-node Sentry sends in flight (see `wrapNode`). `flushTraces` never
  // rejects, so these can sit unawaited until the walk ends.
  const traceFlushes: Promise<void>[] = []

  try {
    if (p.resumeFromRunId && p.resumeFromRunId !== p.workflowRunId) {
      // Loud rather than silent: a resume INTO A FRESH RUN replays a prior
      // run's completed steps, which only means anything when a journal
      // recorded them. Quietly starting a fresh run would re-execute
      // side-effecting nodes the caller believed were already done.
      throw new Error(
        'Resume into a new run is not supported on the inline engine — it has no step journal to replay. Switch the workflow to the durable engine to retry a failed run.',
      )
    }
    if (!!p.resumeFromRunId !== !!resume) {
      throw new Error(
        "An in-place resume needs both `resumeFromRunId` (the run's own id) and `resume` — the room sets both.",
      )
    }

    // A durable iteration item is spawned against its PARENT's version and digs
    // the container's subgraph out of it — a narrowing only the durable backend
    // performs, and only for items it spawned itself. Nothing routes one here;
    // say so rather than silently running the parent's whole graph.
    if (p.subRun?.iterationNodeId) {
      throw new Error(
        'An iteration item cannot run on the inline engine — items are spawned as durable child instances.',
      )
    }

    const version = await getVersionGraph(db, p.workflowVersionId)
    if (!version) {
      throw new Error(`Workflow version ${p.workflowVersionId} not found.`)
    }
    dims = { ...dims, workflowId: version.workflowId }
    // Prices frozen at run start, exactly as the durable backend freezes them in
    // `load-graph` — so a catalog edit mid-run can't change what this run cost,
    // and the two engines report dollars the same way.
    const prices = await loadModelPriceMap(db)

    // Resolve every floating reference to its published version once and freeze
    // it onto the run, so a mid-run publish can't split a run across two prompt
    // versions. Identical to the durable backend's `resolve-manifest` step —
    // including the part where a SPAWNED run inherits its caller's manifest
    // instead of resolving its own: re-resolving would float every reference to
    // whatever is published at that instant, splitting one logical run across
    // two prompt versions. A spawned run writes no copy onto its own row: its
    // steps record which versions it executed.
    //
    // A RESUMED run reads the manifest it already froze rather than resolving
    // again — the whole point of freezing is that a publish between the two
    // attempts must not change what the second half of the run executes. Only
    // a first attempt that died before `setRunManifest` has nothing to read,
    // and it also executed nothing, so resolving fresh is then correct.
    const frozen = resume ? await getRunManifest(db, p.workflowRunId) : null
    const existingRefs = frozen ?? p.inheritedManifest
    const manifest: WfRunManifestEntry[] = existingRefs
      ? await hydrateRunManifest(db, existingRefs)
      : await resolveRunManifest(db, version.graph)
    if (!existingRefs) {
      await setRunManifest(db, { runId: p.workflowRunId, manifest })
    }

    // No `cloudflareRunId`: there is no Workflows instance behind this run. The
    // run viewer keys off `wf_run.id` either way; the column stays null, which
    // is itself the marker that a run executed inline.
    //
    // On a resume the run is already `running`; what changes is that the node
    // the dead attempt left mid-flight is closed out as failed, the feed gets a
    // marker saying the run was picked back up, and the steps that DID finish
    // are loaded so the walk can skip them.
    let resumeSteps: ResumeStep[] | undefined
    if (resume) {
      await markRunResumed(
        db,
        {
          runId: p.workflowRunId,
          attempt: resume.attempt,
          reason: resume.reason,
        },
        logger,
      )
      resumeSteps = await loadResumeSteps(db, p.workflowRunId)
    } else {
      await markRunRunning(db, { runId: p.workflowRunId })
    }

    runContext = runContextFor(p, env, { manifest })

    // Connector tools, exactly as the durable backend's `load-connectors` step
    // adds them: a catalog snapshot with no credential in it, each token
    // resolved lazily at call time. Off unless the host wired a key.
    const runConfig = await withRunConnectors<TDeps, WfSdkConfig<TDeps>>({
      config: execConfig,
      env,
      runContext,
      resolveDb: () => createWfDb(env.WF_DB),
    })

    const result = await executeWorkflow({
      // A failure handler runs only its route's arm, cut out of the version.
      graph: p.failureHandler
        ? failureHandlerGraphOf(
            version.graph,
            p.failureHandler.nodeId,
            p.failureHandler.route,
          )
        : version.graph,
      triggerInput: p.triggerInput,
      config: runConfig,
      runContext,
      resumeSteps,
      // Seeded raw, and answering to its caller rather than to its trigger's
      // contract — see `ExecuteWorkflowDeps.spawned`. The durable backend does
      // exactly the same for a run it was handed rather than started.
      spawned: !!sub || !!p.failureHandler,
      // One primary-key read per node — the price of a stop that works while
      // the run is between nodes.
      isCancelled: async () => {
        return (await getRunCancelRequest(db, p.workflowRunId)) != null
      },
      getRunStatuses: (ids) => getRunStatuses(db, ids),
      // Calling another workflow gives it a run of its own, here as much as on
      // the durable engine. This engine has no `waitForEvent`, so the wait is a
      // promise held by the room (see `waitForCallee`) — but everything either
      // side of it is identical, right down to the event type.
      runChildWorkflow: buildChildWorkflowRunner({
        env,
        db,
        room,
        p,
        manifest,
        triggers: config.triggers,
      }),
      // Telemetered, and counted: with no orchestrator and no step journal, the
      // recorder is the only place this backend can learn its own shape.
      recorder: withRunCounts(
        createTelemeteredRecorder({
          db,
          runId: p.workflowRunId,
          telemetry,
          dims,
          prices,
          logger,
        }),
        counters,
      ),
      sink,
      // The only bound this backend has. There is no `step.do` timeout behind
      // it, so a wedged provider call would otherwise hang the run forever with
      // nothing written anywhere. Derived from the SAME declared node timeout
      // the durable backend hands Cloudflare, so an author who tightens
      // `execution.timeoutMs` tightens both engines identically.
      // The run-scoped override applies here too: the two backends must never
      // disagree about how long a node may run, or a workflow behaves one way
      // under an eval and another in production.
      resolveModelBudget: (node) => {
        return modelBudgetFor(
          resolveNodeTimeoutMs(
            node,
            p.runContext.executionOverride,
            p.runContext.settings,
          ),
          p.runContext.settings,
        )
      },
      // One Sentry span per node, pinned to the run's trace id — the same span
      // the durable backend opens inside its `run:` step, so the run viewer's
      // trace link shows the same tree whichever engine ran it. Flushed as each
      // node ends, not just at the end: this walk outlives the client's own
      // flush (see `flushTraces`), and a run that wedges or loses its room
      // mid-walk should still have shipped the nodes it finished. Not awaited
      // here — the send must not sit between one node and the next on a chat
      // turn; the walk's `finally` waits for every one of them.
      wrapNode: async (node, sequence, run) => {
        try {
          return await withNodeSpan(
            nodeSpanInfo({ node, sequence, params: p, manifest }),
            run,
          )
        } finally {
          traceFlushes.push(flushTraces())
        }
      },
      // The answer landed. Publish it and release the reader NOW — the walk
      // may still have arms to drain (a `branch → tool` side effect that the
      // Output never depended on), and making a chat turn wait on those is
      // exactly the coupling the `done` state exists to break.
      //
      // Nothing extra is needed to get that work "off thread": this whole
      // function already runs detached inside the RunRoom DO under
      // `ctx.waitUntil` (see `RunRoom.startInline`), so the drain outlives the
      // HTTP request that started the run without any fire-and-forget promise
      // of its own — and, unlike one, it still keeps the DO alive and still
      // records every step it takes.
      onOutput: async ({ output, outputNodeId, pendingWork, pendingNodes }) => {
        deliveredOutputNodeId = outputNodeId
        // The feed must be whole before the run reads as done.
        await sink.flush()
        await markRunDone(db, {
          runId: p.workflowRunId,
          output,
          settled: !pendingWork,
          pendingNodes,
        })
        // Release the caller HERE, on the answer, not on completion — the same
        // rule the durable backend applies, and for the same reason: arms that
        // don't feed the Output are still draining, and nobody waiting on an
        // answer should wait behind work they never depended on.
        await report({ ok: true, output })
        if (config.onRunComplete) {
          await notifyHostSafely({
            name: 'on-complete',
            fn: () => {
              return config.onRunComplete!(runContext, { output, outputNodeId })
            },
            logger,
          })
        }
      },
    })

    // Every arm has exhausted itself. `markRunDone` already settled the run
    // when there was nothing to drain, so this is a no-op write only in the
    // background-arm case — and it carries a drain failure through, which
    // records a broken background arm WITHOUT retracting an answer the host
    // has already been handed.
    // The background arms may have logged since the answer's flush.
    await sink.flush()
    await completeRun(db, {
      runId: p.workflowRunId,
      error: result.drainError,
    })
    emit('completed', { error: result.drainError })
    if (result.drainError) {
      logger.warn(
        `[wf] inline run ${p.workflowRunId} delivered its output, but a background branch failed`,
        result.drainError,
      )
    }
  } catch (err) {
    // `errorFeedLine`, not `err.message`: a failed model call is an AI SDK
    // `APICallError` whose message is a bare "Bad Request", and the run-level
    // error is the one string the chat surface and the run header both read.
    const message = errorFeedLine(err)
    emit('failed', { error: message })
    // The lines that led up to the failure land before the run reads failed.
    await sink.flush()
    await recordInlineRunFailure(config, { env, params: p }, message, err)
  } finally {
    // The per-node sends, then anything captured outside a node — a run-level
    // failure above, a host lifecycle callback.
    await Promise.all(traceFlushes)
    await flushTraces()
  }
}
