import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers'

import { withRunConnectors } from '../connectors/registry'
import type { RunFlags, WfSdkConfig } from '../engine/config'
import { errorFeedLine } from '../engine/error-detail'
import {
  classifyFailure,
  failedNodeIdOf,
  failureStatusCode,
  type CancelledBy,
  type FailureRoute,
} from '../engine/failure-route'
import {
  toManifestRefs,
  workflowGraphSchema,
  type NodeExecution,
  type WfNodeKind,
  type WfRunManifestRef,
} from '../engine/graph'
import { failureHandlerGraphOf } from '../engine/graph-failure-handler'
import type { WfKeyPools } from '../engine/key-pools'
import { resolveWfLogger } from '../engine/logger'
import { settleOf, type NodeSettlement } from '../engine/node-settlement'
import { iterationSubgraphOf } from '../engine/nodes/iteration'
import type { EvalSweepNotice } from '../engine/run-input'
import { errorMessage } from '../engine/run-node'
import { stepRowFor, type RecordStepArgs } from '../engine/run-recorder'
import { Scheduler, WorkflowStalledError } from '../engine/scheduler'
import type { WfRuntimeSettings } from '../engine/settings'
import type { StreamSink } from '../engine/stream-sink'
import { runTriggerInput } from '../engine/trigger-registry'
import { createWfDb } from '../storage/client'
import {
  failRun,
  getRunCancelRequest,
  getVersionGraph,
  hydrateRunManifest,
  loadResumeSteps,
  loadRunPriceTable,
  markRunCancelled,
  markRunRunning,
  priceMapFromTable,
  resolveRunManifest,
  setRunManifest,
} from '../storage/data'

import type { CalleeParent } from './callee-protocol'
import { spawnFailureHandlerRun } from './child-run'
import type { EvalSweepParams } from './eval-sweep-start'
import {
  deliverOutput,
  dispatchNode,
  notifyHost,
  reportToParent,
  settleRun,
  stepDo,
  type RunCtx,
} from './graph-workflow-dispatch'
import {
  createTelemeteredRecorder,
  emitRunPoint,
  resolveTelemetrySink,
  runDims,
} from './graph-workflow-telemetry'
import type { ReleaseBindings } from './release'
import { runContextFor } from './run-context'
import type { RunRoom } from './run-room'
import { createCountingStep, createRunCounters } from './step-counter'

// The minimal binding contract a host Env must satisfy for the durable backend.
// The host's full Env is a superset; this is what `GraphWorkflow` touches.
export interface GraphWorkflowEnv extends ReleaseBindings {
  /**
   * D1 holding the SDK's `wf_*` tables. This is the SDK's OWN database — give it
   * one, do not point it at a database that also holds host tables.
   *
   * The name is `WF_DB`, not `DB`, for two reasons. A host Worker generally needs
   * BOTH its own database and this one in the same request, so one binding name
   * cannot serve both. And a dedicated D1 keeps the SDK's Drizzle migrations on
   * their own `d1_migrations` ledger: sharing a database means sharing that
   * ledger with the host's migration set, where two generators numbering from
   * `0000_` can eventually emit the same filename and silently mark an unapplied
   * migration as applied.
   *
   * Required, deliberately. If you are migrating from the older shared-`DB`
   * contract, do NOT add a `?? env.DB` fallback: while the old database still
   * carries a copy of the `wf_*` schema, a fallback reads and writes a
   * plausible-looking database and splits your data with no error anywhere.
   * Let the missing property fail typecheck instead.
   */
  WF_DB: D1Database
  /**
   * This same Workflow, so a run can spawn a CHILD instance — one per durable
   * iteration item, or one for a called workflow whose own trigger declares the
   * durable engine — and so the child can reach back to send its completion
   * event. Self-referential by design: parent and child run the exact same
   * entrypoint, differing only in their params.
   */
  GRAPH_WORKFLOW: Workflow<GraphWorkflowParams>
  /** Where a run with a `sweepNotice` reports. Bound by hosts that run evals. */
  EVAL_SWEEP_WORKFLOW?: Workflow<EvalSweepParams>
  /**
   * The RunRoom namespace, for the other half of the same job: a called
   * workflow whose trigger declares the INLINE engine is started in a room of
   * its own, and a child of any engine reports back into a room when the run
   * that called it is itself inline.
   *
   * Required, even for a host that never authors an inline workflow: whether a
   * callee needs this binding is decided by the CALLEE's trigger, so a missing
   * binding would surface as a run-time failure inside somebody else's
   * workflow rather than as a typecheck failure here.
   */
  RUN_ROOM: DurableObjectNamespace<RunRoom>
  /** Optional: pin every RunRoom to a jurisdiction. See `RunRoomBindings`. */
  RUN_ROOM_JURISDICTION?: string
}

// Serializable run context carried in the workflow params (no live `env`).
export type GraphRunContextInput = RunFlags & {
  subjectId?: string
  correlationId?: string
  /** The host principal this run acts for; opaque, see `RunContext.actorId`. */
  actorId?: string
  /**
   * Opaque host scope; see `RunContext.hostContext`. Carried in the params
   * rather than re-read from `wf_run`, which is what makes it survive a resume
   * on either engine and be inherited by a child run for free.
   */
  hostContext?: Record<string, string>
  triggerKind: string
  promptVariables?: Record<string, string | undefined>
  /**
   * Mirrors `wf_run.is_eval`, carried into the run so telemetry can partition on
   * it. Every dashboard query filters `is_eval = false`; without this the
   * analytics numbers would count eval traffic the charts exclude and the two
   * sources could never be reconciled. Nothing about EXECUTION reads it —
   * `simulate` / `freezeTools` are the signals that change behavior.
   */
  isEval?: boolean
  /**
   * Run-scoped step policy, tightening only. Caps what this run may spend
   * without editing anybody's published graph. See `RunContext`.
   */
  executionOverride?: NodeExecution
  /**
   * The workspace runtime settings, snapshotted by `startGraphRun` and
   * inherited by every child run. See `RunContext.settings`.
   */
  settings?: WfRuntimeSettings
  /**
   * The workspace key pools, snapshotted by `startGraphRun` and inherited by
   * every child run. See `RunContext.keyPools`.
   */
  keyPools?: WfKeyPools
  /** The workflow's own key pool (its trigger's). See `RunContext.keyPoolId`. */
  keyPoolId?: string
  /** Stable 32-hex trace id, minted by `startGraphRun`, used to group every
   * per-node Sentry span into one distributed trace. */
  traceId?: string
}

export type GraphWorkflowParams = {
  /** RunRoom address (host-minted). */
  runId: string
  /** `wf_run.id` (host-created via `createRun`). */
  workflowRunId: string
  workflowVersionId: string
  triggerInput: unknown
  runContext: GraphRunContextInput
  /**
   * Resume mode: the id of a prior (failed) run whose completed steps are
   * replayed into this fresh run so the walk skips them and picks up at the
   * node that failed. The prior run must have executed the SAME
   * `workflowVersionId` — the graph shape has to match for node ids to line up.
   */
  resumeFromRunId?: string
  /** See `StartGraphRunInput.sweepNotice`. */
  sweepNotice?: EvalSweepNotice
  /**
   * Set when this run was SPAWNED BY another run — the callee of a
   * workflow-call node, or one item of a durable iteration. It is a first-class
   * run of its own (its own `wf_run`, its own per-node steps) and reports its
   * result back to whoever is waiting.
   *
   * Three things change under it, all so a spawned run behaves exactly like the
   * inlined subgraph it stands in for — being spawned must change *where* the
   * work runs, never *what it means*:
   *   • the trigger input is seeded raw (the inline `executeSubgraph` path does
   *     no trigger-registry validation, and a callee triggered by an event kind
   *     would otherwise start failing the moment it was called rather than
   *     started),
   *   • the Output value skips the trigger's output contract for the same reason,
   *   • completion/failure is reported to the parent before the run settles.
   */
  subRun?: {
    /** Where to report the result — the parent's instance, or its RunRoom when
     * the calling run is itself on the inline engine. See `CalleeParent`. */
    parent: CalleeParent
    /** Event type the parent is parked on — unique per calling node, and per
     * ITEM when this is one item of a durable iteration. */
    eventType: string
    /**
     * Set when this child is ONE ITEM of a durable iteration rather than a whole
     * called workflow. It names the iteration node in the parent's graph whose
     * `config.subgraph` this instance should run.
     *
     * The child is spawned against the PARENT's `workflowVersionId` and digs the
     * subgraph out of it, rather than the subgraph being passed down in params.
     * An iteration's subgraph is not a published entity — it has no version row
     * of its own — and shipping graph JSON through params would put a second,
     * unversioned copy of it on the wire, which could then disagree with the
     * version the parent froze. Reading it back out of the same version is what
     * makes "the item ran the graph the parent was running" true by
     * construction.
     */
    iterationNodeId?: string
  }
  /**
   * The parent's frozen run manifest, passed down as refs instead of
   * re-resolved. A child stores no copy of its own.
   *
   * Load-bearing: re-resolving in the child would float every reference to
   * whatever is published at *that* moment, so a publish landing mid-run would
   * split one logical run across two prompt versions — the exact failure the
   * manifest exists to prevent.
   */
  inheritedManifest?: WfRunManifestRef[]
  /**
   * Set when this run IS a failed run's `on-failure` handler: it runs the arm
   * for `route` cut out of the same version (see `failureHandlerGraphOf`), the
   * same way an iteration item digs its subgraph out of its parent's version.
   * The trigger input is the `RunFailurePayload`.
   */
  failureHandler?: { nodeId: string; route: FailureRoute }
}

export type GraphWorkflowResult = {
  output: unknown
  /** The Output node that produced `output`, or `null` when the run ended on a
   * decision arm that fizzled out (no Output was reached). */
  outputNodeId: string | null
}

/**
 * Build the durable Cloudflare Workflows backend bound to a host {@link
 * WfSdkConfig}. The host re-exports the returned class under the name it
 * registers in `wrangler.jsonc`:
 *
 * ```ts
 * export const GraphWorkflow = makeGraphWorkflow(wfConfig)
 * ```
 *
 * `run()` drives the pure {@link Scheduler}, wrapping each node in `step.do` so
 * Cloudflare owns durability/retry while the engine owns node semantics. Step
 * names are derived from node ids and so are stable across replay, which is
 * what keeps retries and hibernation from corrupting the trace. (`sequence` is
 * NOT replay-stable under the rolling walk — see the note where it is assigned.
 * It is a plain ordering index, and a node whose `record:` step already ran
 * replays that step rather than rewriting it.)
 */
export type GraphWorkflowClass<E extends GraphWorkflowEnv = GraphWorkflowEnv> =
  new (
    ctx: ExecutionContext,
    env: E,
  ) => WorkflowEntrypoint<E, GraphWorkflowParams>

// `E` lets the host specialize the env to its full Worker `Env` (a superset of
// GraphWorkflowEnv), so wrappers like `instrumentWorkflowWithSentry` whose
// options fn is typed `(env: Env) => …` line up.
export function makeGraphWorkflow<
  TDeps,
  E extends GraphWorkflowEnv = GraphWorkflowEnv,
>(config: WfSdkConfig<TDeps>): GraphWorkflowClass<E> {
  return class GraphWorkflow extends WorkflowEntrypoint<
    E,
    GraphWorkflowParams
  > {
    override async run(
      event: WorkflowEvent<GraphWorkflowParams>,
      rawStep: WorkflowStep,
    ): Promise<GraphWorkflowResult> {
      const p = event.payload
      const env = this.env
      // Wrapped ONCE, here, so every `stepDo(ctx.step, …)` — plus the direct
      // `waitForEvent` a workflow-call node parks on — is tallied without any call
      // site knowing. See `step-counter.ts` for why this is a proxy and why it
      // survives replay.
      const counters = createRunCounters()
      const step = createCountingStep(rawStep, counters)
      const traceId = p.runContext.traceId
      // The durable backend has no RUN-LEVEL live channel. Every line a
      // consumer reads is written by a PER-NODE sink in `dispatchNode`, which
      // persists to `wf_run_log` directly; this run-level sink is the terminus
      // those forward to, and it has nowhere further to go.
      //
      // Left deliberately empty rather than deleted, because it is still what
      // `executeSubgraph` receives — the nodes INSIDE an iteration. Those have
      // no per-node writer, and until there is a surface that can show a step
      // running thirty times they are not meant to have one: the loop narrates
      // for its whole body (see `withoutUserProgress`), and its own note and
      // per-item ticks now do persist, through the sink `dispatchNode` builds
      // for it.
      const sink: StreamSink = {}

      // Resolved once per wake, which is exactly the scope of the sink's
      // per-invocation point cap.
      const telemetry = resolveTelemetrySink(config, env)

      // Where this run's swallowed faults go. Resolved once here and threaded
      // (onto `ctx` below) rather than re-derived per site, so the guard that
      // keeps a throwing host logger from taking a run down is allocated once.
      const logger = resolveWfLogger(config.logger)

      // `getVersionGraph` already reads the workflow id — it was simply being
      // discarded. Telemetry indexes on it (a version id fragments a workflow's
      // history across every publish), so it now comes back with the graph.
      //
      // The catalog's prices ride along in this SAME step rather than a new one:
      // freezing them costs no extra durable step, and pricing tokens when they
      // are spent is what stops a later catalog edit from rewriting what this
      // run cost.
      const loaded = await stepDo(step, 'load-graph', async () => {
        const db = createWfDb(env.WF_DB)
        // Independent reads, so they run concurrently. The price table is
        // fetched even when the version is missing; the throw below still wins.
        const [v, priceTable] = await Promise.all([
          getVersionGraph(db, p.workflowVersionId),
          loadRunPriceTable(db),
        ])
        if (!v) {
          throw new Error(`Workflow version ${p.workflowVersionId} not found.`)
        }
        return {
          // One item of a durable iteration runs the container's subgraph, not
          // the whole version. Narrowed HERE, inside the load step, so every
          // line below this point — scheduler, manifest, walk, Output — sees a
          // single graph and needs to know nothing about which kind of run it
          // is in.
          graph: p.subRun?.iterationNodeId
            ? iterationSubgraphOf(v.graph, p.subRun.iterationNodeId)
            : p.failureHandler
              ? failureHandlerGraphOf(
                  v.graph,
                  p.failureHandler.nodeId,
                  p.failureHandler.route,
                )
              : v.graph,
          workflowId: v.workflowId,
          prices: priceTable,
        }
      })
      // An instance that started on the previous deploy resumes with the OLD
      // journal entry — a bare graph. Narrow rather than assume, or every
      // in-flight run breaks the moment this ships.
      const isWidened =
        !!loaded && typeof loaded === 'object' && 'workflowId' in loaded
      const graphJson = isWidened ? loaded.graph : loaded
      const workflowId = isWidened ? (loaded.workflowId ?? '') : ''
      const prices = priceMapFromTable(isWidened ? (loaded.prices ?? []) : [])

      const dims = runDims({
        workflowId,
        workflowVersionId: p.workflowVersionId,
        runId: p.workflowRunId,
        runContext: p.runContext,
      })

      // Each recorder is built inside a step.do closure — `createWfDb` wraps a
      // live binding that cannot cross a step boundary.
      const recordOne = (args: RecordStepArgs) => {
        return createTelemeteredRecorder({
          db: createWfDb(env.WF_DB),
          runId: p.workflowRunId,
          telemetry,
          dims,
          prices,
          logger,
        }).record(args)
      }

      // Resolve every floating reference (prompts) to its latest published
      // version once, freeze it onto the run, and reuse it for the whole walk —
      // so a mid-run publish can't split a run across two prompt versions.
      // A child instance INHERITS the parent's frozen manifest — it must not
      // re-resolve (see `GraphWorkflowParams.subRun`) — and writes no copy onto
      // its own run: its steps record which versions it executed.
      //
      // Only refs cross the step boundary. The content is loaded on every wake,
      // outside any step, so the journal never holds it. An instance that started
      // on an earlier deploy replays a journal entry with the content embedded;
      // hydrating ignores that copy.
      const manifestRefs: WfRunManifestRef[] =
        p.inheritedManifest ??
        (await stepDo(step, 'resolve-manifest', async () => {
          const db = createWfDb(env.WF_DB)
          const graph = workflowGraphSchema.parse(graphJson)
          const m = await resolveRunManifest(db, graph)
          await setRunManifest(db, { runId: p.workflowRunId, manifest: m })
          return toManifestRefs(m)
        }))
      const manifest = await hydrateRunManifest(
        createWfDb(env.WF_DB),
        manifestRefs,
      )

      // Returns the run's start instant so the run telemetry point can bucket on
      // when the run BEGAN — the point is emitted at finish, and bucketing a
      // long run by its end would file it under the wrong hour and stop the
      // volume chart reconciling with `wf_run.created_at`. Journaled, so a
      // replay reuses the original instant. Null on an in-flight instance
      // resuming across this deploy (old journal entry returned void).
      const runStartedAtMs = await stepDo(step, 'begin-run', async () => {
        await markRunRunning(createWfDb(env.WF_DB), {
          runId: p.workflowRunId,
          cloudflareRunId: p.runId,
        })
        return Date.now()
      })

      const scheduler = new Scheduler(graphJson, config.limits?.nodeBudget)
      const trigger = scheduler.trigger
      const validatedTriggerInput = runTriggerInput({
        triggers: config.triggers,
        triggerKind: trigger.config.triggerKind,
        triggerInput: p.triggerInput,
        // A failure handler's input is built by the engine, not a caller.
        spawned: Boolean(p.subRun || p.failureHandler),
      })

      // MCP connector tools join the registry for the length of this run.
      //
      // Snapshotted in its own durable step, so the set of tools a run may call
      // — and the schema each one had — is frozen at run start and survives a
      // replay. A catalog refresh mid-run cannot change what this run is doing,
      // which is the same guarantee `resolve-manifest` gives prompts and agents.
      //
      // The snapshot carries no credential: the token is resolved lazily inside
      // each node's own step (see `connectors/registry`), where a live D1
      // binding is legal. Off entirely unless the host wired an encryption key.
      const runConfig = await withRunConnectors<TDeps, WfSdkConfig<TDeps>>({
        config,
        env,
        runContext: runContextFor(p, env),
        resolveDb: () => createWfDb(env.WF_DB),
        loadCatalog: (load) => stepDo(step, 'load-connectors', load),
      })

      // Shared run-level locals threaded into the hoisted dispatch/log/finish
      // helpers (defined in ./graph-workflow-dispatch) so they can live at
      // module scope instead of nested inside this method.
      const ctx: RunCtx<TDeps, E> = {
        step,
        env,
        config: runConfig,
        logger,
        p,
        manifest,
        sink,
        recordOne,
        scheduler,
        traceId,
        instanceId: event.instanceId,
        counters,
        telemetry,
        dims,
        prices,
        runStartedAtMs,
      }

      // Trace ordering index. Lives in the orchestrator, never across an opaque
      // step boundary. Assigned in dispatch order, so the trace reads in
      // execution order; see the note in the walk about what that means for
      // replay.
      let sequence = 0
      const triggerSeq = sequence++
      await stepDo(step, `step:${trigger.id}`, () => {
        return recordOne(
          stepRowFor({
            node: trigger,
            sequence: triggerSeq,
            input: validatedTriggerInput,
            outcome: {
              ok: true,
              result: { recordedOutput: validatedTriggerInput },
            },
          }),
        )
      })
      scheduler.seedTrigger(validatedTriggerInput)

      // Resume: replay a prior failed run's completed steps into this fresh run
      // so the walk skips them and picks up at the node that failed. Each reused
      // step is copied into THIS run's trace (re-sequenced contiguously after the
      // trigger, preserving order) and reported to the scheduler; the failed node
      // and everything downstream were never completed, so `scheduler.next()`
      // returns them and they re-execute normally below.
      const resumeFromRunId = p.resumeFromRunId
      if (resumeFromRunId) {
        const prior = await stepDo(step, 'load-resume', () => {
          return loadResumeSteps(createWfDb(env.WF_DB), resumeFromRunId)
        })
        for (const s of prior) {
          const seedSeq = sequence++
          await stepDo(step, `seed:${s.nodeId}`, () => {
            return recordOne({
              nodeId: s.nodeId,
              nodeKind: s.nodeKind as WfNodeKind,
              sequence: seedSeq,
              input: s.input,
              status: 'completed',
              output: s.output,
              meta: s.meta,
              branchResult: s.branchResult as RecordStepArgs['branchResult'],
            })
          })
        }
        scheduler.seedResume({ steps: prior })
      }

      // The delivered answer, once an Output (or a fizzled arm) settles it.
      // Non-null flips the loop from "producing the answer" to "draining the
      // arms that never fed it" — the run is `done` but not yet `completed`.
      let delivered: GraphWorkflowResult | null = null

      // Nodes started but not yet settled, keyed by node id. Each entry is
      // written never to reject (see `settleOf`) so the race below always
      // identifies WHICH node ended, and no sibling is left unhandled.
      const inflight = new Map<string, Promise<NodeSettlement>>()
      // A node broke: stop starting NEW work, but keep awaiting what is already
      // running — a `step.do` in flight cannot be cancelled.
      let stopDispatch = false
      // First failure from the drain phase, if any.
      let drainError: string | undefined

      const drainInflight = async (): Promise<void> => {
        await Promise.allSettled(inflight.values())
        inflight.clear()
      }

      try {
        while (true) {
          // 1. The answer, the instant it becomes reachable — polled per settle
          //    rather than once per fully-settled ready-set. Under the batched
          //    walk a slow background node dispatched beside the answer arm
          //    delayed `done` by its own duration, which is precisely what the
          //    `done` state exists to prevent.
          const out = scheduler.pollOutput()
          if (out) {
            const outSeq = sequence++
            const outputNodeId = out.nodeId
            const output = out.output
            await stepDo(step, `step:${outputNodeId}`, () => {
              return recordOne({
                nodeId: outputNodeId,
                nodeKind: 'output',
                sequence: outSeq,
                input: output,
                status: 'completed',
                output,
              })
            })
            // Settle it so the walk moves on to whatever else is ready instead
            // of being handed the same Output forever. A second Output on
            // another arm is recorded for the trace but never re-delivers: the
            // caller already has its answer.
            scheduler.completeOutput(outputNodeId, output)
            if (!delivered) {
              delivered = await deliverOutput(
                ctx,
                output,
                outputNodeId,
                // `hasPendingWork`, not `hasReadyWork`: the background arms are
                // RUNNING here, not merely ready, and reporting nothing pending
                // would settle the run `completed` while they were still going.
                scheduler.hasPendingWork(),
              )
            }
            continue
          }

          // 2. Start everything newly ready, answer-critical nodes first. Every
          //    node in a ready-set is independent, so they run concurrently and
          //    each drives its own durable steps.
          //
          //    Sequence numbers are assigned at dispatch, so the trace reads in
          //    execution order. A replay may assign different numbers to work it
          //    has not yet recorded — harmless: `sequence` is a plain ordering
          //    index, not unique, and any node whose `record:` step already ran
          //    replays that step from the journal rather than rewriting it.
          if (!stopDispatch) {
            const ready = scheduler.takeReady()
            counters.nodes += ready.length
            for (const item of ready) {
              const seq = sequence++
              inflight.set(
                item.node.id,
                settleOf(
                  item.node.id,
                  dispatchNode(ctx, item.node, item.input, seq),
                ),
              )
            }
          }

          // 3. Nothing ready and nothing running.
          if (inflight.size === 0) {
            // Past the answer, this is the ordinary end of the walk.
            if (delivered) {
              return await settleRun(ctx, delivered, drainError)
            }
            // A decision node whose taken arm has no outgoing edge ends that
            // path quietly — an intentional "fizzle out", not a malformed graph.
            // Finalize the run with no output. A stall with no decision ever
            // fired is a genuinely unreachable Output, which stays an error.
            if (!scheduler.canEndWithoutOutput()) {
              throw new WorkflowStalledError()
            }
            return await settleRun(
              ctx,
              await deliverOutput(ctx, undefined, null, false),
            )
          }

          // 4. Wait for the FIRST node to settle, then loop — so the Output
          //    check above runs again as soon as anything has changed.
          const settled = await Promise.race(inflight.values())
          inflight.delete(settled.nodeId)

          if (!settled.ok) {
            // Out of flight but never completed, so this arm stays dead and the
            // node is never re-selected.
            scheduler.abandon(settled.nodeId)
            // Before the answer, a failed node fails the run — but only once the
            // work already running has landed, since a `step.do` cannot be
            // cancelled. After the answer, what the host received cannot be
            // retracted, so the broken arm is recorded beside the delivered
            // result and the drain stops starting new work while its siblings
            // finish. Each failed node already recorded its own failed step
            // inside `dispatchNode`.
            if (!delivered) {
              await drainInflight()
              throw settled.error
            }
            drainError ??= errorMessage(settled.error)
            stopDispatch = true
            continue
          }

          scheduler.report(settled.nodeId, settled.report)
        }
      } catch (err) {
        // `errorFeedLine`, as the inline engine records it: a failed model call's
        // bare `.message` is "Bad Request", and this is the run-level error the
        // chat surface and the run header both read.
        const message = errorFeedLine(err)
        // Whatever the outcome, nothing may still be running when we settle or
        // fail the run — an in-flight `step.do` cannot be cancelled, so the only
        // option is to let it land.
        await drainInflight()
        // Same rule as a rejected drain node, for everything else the drain can
        // throw (the node budget, a recorder step, a second Output's record):
        // once the answer is out the run is not a failure. Settle it with the
        // answer already given and record the broken arm.
        if (delivered) {
          return await settleRun(ctx, delivered, drainError ?? message)
        }
        // Cancelled wins over whatever the last node threw: a run that was
        // asked to stop usually dies of the stop itself, but a child that was
        // cancelled underneath it reports back as an ordinary failure.
        const thrownRoute = classifyFailure(err)
        // The workflow's own `on-failure` arm, as a run of its own. Never for an
        // iteration item (its graph is the container's subgraph, which cannot
        // hold one) or for a handler run (no handler for the handler).
        const runsFailureHandler =
          !p.subRun?.iterationNodeId && !p.failureHandler
        // The route first, then the handler, then the failure itself: the
        // handler run exists BEFORE the run reads `failed`, so a waiter that
        // sees `failed` can already tell whether a fallback answer is coming
        // (`getFailureHandlerRun`).
        const outcome = await stepDo(step, 'failure-route', async () => {
          const cancel = await getRunCancelRequest(
            createWfDb(env.WF_DB),
            p.workflowRunId,
          )
          const route: FailureRoute = cancel ? 'cancelled' : thrownRoute
          const cancelledBy: CancelledBy | undefined = cancel?.by
          return { route, cancelledBy }
        })
        // An instance journaled before the route existed returns nothing here.
        const route = outcome?.route ?? thrownRoute
        if (runsFailureHandler) {
          await notifyHost(
            step,
            'on-failure-handler',
            async () => {
              await spawnFailureHandlerRun(env, createWfDb(env.WF_DB), {
                graph: graphJson,
                workflowVersionId: p.workflowVersionId,
                runContext: p.runContext,
                manifest,
                traceId,
                payload: {
                  route,
                  error: message,
                  runId: p.workflowRunId,
                  failedNodeId: failedNodeIdOf(err),
                  statusCode: failureStatusCode(err),
                  cancelledBy: outcome?.cancelledBy,
                  input: validatedTriggerInput,
                },
              })
            },
            logger,
          )
        }
        await stepDo(step, 'record-failure', async () => {
          const db = createWfDb(env.WF_DB)
          if (route === 'cancelled') {
            await markRunCancelled(db, { runId: p.workflowRunId, error: message })
          } else {
            await failRun(db, { runId: p.workflowRunId, error: message })
          }
          // Counts the optional steps around this one (the handler spawn, the
          // parent report, the host callback), whether they are already decided,
          // so the billing line isn't under-reported on every failure.
          emitRunPoint(ctx, {
            status: 'failed',
            error: message,
            extraSteps:
              (p.subRun ? 1 : 0) +
              (config.onRunFailed ? 1 : 0) +
              (runsFailureHandler ? 1 : 0),
          })
        })
        // Wake the parent BEFORE the host callback and before rethrowing: a
        // spawned callee that dies silently leaves its parent parked until the
        // node's timeout, turning a legible failure into a long stall.
        await reportToParent(ctx, { ok: false, error: message })
        if (config.onRunFailed) {
          await notifyHost(
            step,
            'on-failed',
            () => {
              return config.onRunFailed!(runContextFor(p, env), {
                error: message,
                workflowRunId: p.workflowRunId,
                route,
              })
            },
            logger,
          )
        }
        throw err
      }
    }
  }
}
