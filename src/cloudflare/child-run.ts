import type { RunFailurePayload } from '../engine/failure-route'
import {
  toManifestRefs,
  workflowGraphShapeSchema,
  type WfEngine,
  type WfRunManifestRef,
  type WfWorkflowManifestEntry,
} from '../engine/graph'
import {
  DEFAULT_WF_ENGINE,
  resolveGraphEngine,
  resolveGraphKeyPoolId,
  resolveGraphTriggerKind,
} from '../engine/graph-engine'
import {
  failureHandlerOf,
  failureHandlerRoutes,
} from '../engine/graph-failure-handler'
import type { WfLogger } from '../engine/logger'
import {
  RUN_FAILURE_TRIGGER_KIND,
  type TriggerRegistry,
} from '../engine/trigger-registry'
import type { WfDb } from '../storage/client'
import { createRun } from '../storage/data'

import {
  assertValidEventType,
  toCalleeWire,
  type CalleeDoneEvent,
  type CalleeParent,
} from './callee-protocol'
import type {
  GraphRunContextInput,
  GraphWorkflowParams,
} from './graph-workflow'
import { releaseFromEnv } from './release'
import { runRoomStub } from './room-address'
import type { GraphRunBindings } from './start-run'

// Starting a called workflow as a RUN OF ITS OWN — the one place either backend
// goes to spawn a callee.
//
// Two things are decided here, and nowhere else:
//
//  1. WHICH ENGINE. The callee's own trigger declares it (`resolveGraphEngine`
//     over the graph frozen in the run manifest). The CALLER never gets a say:
//     durability is a property of the workflow that has to survive, and a caller
//     able to override it would mean one published workflow behaves differently
//     depending on who invoked it.
//
//  2. THAT IT IS A CHILD. Every callee gets a `wf_run` linked to the calling run
//     and the calling node, exactly as a durable iteration item does — so the
//     run viewer nests it, `descendantRunIds` rolls its cost up, and a failure
//     three workflows deep is reachable from the run someone actually started.
//
//  3. WHAT IT IS ABOUT. The callee is a run of ITS OWN trigger: its row records
//     that trigger's kind, and if the host declared `resolveIdentity` for it,
//     the callee's `subjectId` / `correlationId` / `actorId` come from the
//     trigger input the caller bound, not from the caller's own context. The
//     caller's identity is the fallback for whatever the input does not name.
//     Without this, every tool inside the callee reads the CALLER's subject —
//     an inbound-email run calling the chat workflow handed the chat tools the
//     email's id, and the first one to write against it hit a foreign key.
//
// Everything else — how the parent WAITS, and how the child reports back — is
// the caller's business (`CalleeParent` names the two answers).

/**
 * The bindings this handshake needs: somewhere to start a child (a Workflows
 * instance or a room) and somewhere to report back to. Narrower than the full
 * run env on purpose — the database is passed separately, because both callers
 * already hold one (the durable backend must build it INSIDE its step, where a
 * live D1 binding is legal).
 */
export type ChildRunBindings = Pick<
  GraphRunBindings,
  'GRAPH_WORKFLOW'
  | 'RUN_ROOM'
  | 'RUN_ROOM_JURISDICTION'
  | 'WF_HOST_RELEASE' | 'WF_SDK_RELEASE'
>

/** What a spawned callee is, once it exists. */
export type SpawnedChildRun = {
  /** The callee's own `wf_run.id`. */
  childRunId: string
  /** The engine it was started on, as its own trigger declared. */
  engine: WfEngine
  /** The Workflows instance id, or null for a callee on the inline engine
   *  (which runs in a Durable Object and has no instance). */
  instanceId: string | null
}

export type SpawnCalleeRunArgs = {
  /** The callee, resolved and frozen into the caller's run manifest. */
  entry: WfWorkflowManifestEntry
  /** The host's event catalog — where the callee trigger's `resolveIdentity`
   *  lives, if it declared one. */
  triggers: TriggerRegistry
  /** What the callee's trigger is seeded with. */
  triggerInput: unknown
  /** The calling run and the workflow-call node inside it — the nesting link. */
  parentRunId: string
  nodeId: string
  /** The caller's context — the callee inherits everything except what its
   *  own trigger names (see `calleeRunContext`). Serializable — the live `env`
   *  is re-attached by whichever host picks the child up. */
  runContext: GraphRunContextInput
  /**
   * The caller's frozen manifest, passed down instead of re-resolved: the
   * callee's own references are already in it (resolution is transitive), and
   * re-resolving would float them to whatever is published at that moment,
   * splitting one logical run across two prompt versions. Only its refs reach
   * the child's params.
   */
  manifest: readonly WfRunManifestRef[]
  /** The caller's Sentry trace, so the callee's spans join one distributed
   *  trace instead of starting a detached second one. */
  traceId?: string
  /** Where the child reports its result, and the event type it reports under. */
  parent: CalleeParent
  eventType: string
}

/**
 * The `wf_run` row for a spawned child — a workflow-call node's callee or one
 * durable iteration item. The one place both are created, so a child row is
 * attributed, eval-marked and nested the same way whichever spawned it.
 */
export async function createChildRunRow(args: {
  db: WfDb
  env: ChildRunBindings
  workflowVersionId: string
  runContext: GraphRunContextInput
  traceId?: string
  /** The nesting link the run viewer reads to show this run UNDER its caller. */
  parent: {
    runId: string
    nodeId: string
    itemIndex?: number
    itemTitle?: string | null
  }
}): Promise<string> {
  const { runContext } = args
  return await createRun(args.db, {
    workflowVersionId: args.workflowVersionId,
    triggerKind: runContext.triggerKind,
    subjectId: runContext.subjectId,
    correlationId: runContext.correlationId,
    // The child acts for the same principal as its caller — carried onto the
    // row so a failure inside a spawned run is attributable without walking
    // back to the parent.
    actorId: runContext.actorId,
    // A child of an eval is an eval run too. Without this it lands in every
    // dashboard query (they all filter `is_eval = false`) while its parent is
    // excluded, and the two can never be reconciled.
    isEval: runContext.isEval,
    sentryTraceId: args.traceId,
    // This deploy's release, not the caller's: the child runs on whatever is
    // deployed at spawn time, which after a resume-across-deploy can differ.
    ...releaseFromEnv(args.env),
    parent: args.parent,
  })
}

/**
 * Create the callee's run row and start it on its own engine.
 *
 * Callers must treat this as a single atomic effect: the durable backend runs
 * it inside ONE journaled `step.do` so a replay reuses the run and the instance
 * rather than minting a second of each. `crypto.randomUUID()` is used here for
 * the room address for exactly that reason — it is only ever called from inside
 * such a step, or from the inline backend, which never replays.
 */
export async function spawnCalleeRun(
  env: ChildRunBindings,
  db: WfDb,
  args: SpawnCalleeRunArgs,
): Promise<SpawnedChildRun> {
  const { entry } = args
  const runContext = calleeRunContext(args)
  const childRunId = await createChildRunRow({
    db,
    env,
    workflowVersionId: entry.versionId,
    runContext,
    traceId: args.traceId,
    // A workflow-call node spawns exactly one callee, so it takes the
    // top-level item sentinel; durable iteration items pass a real index.
    parent: { runId: args.parentRunId, nodeId: args.nodeId },
  })

  const roomId = crypto.randomUUID()
  const params: GraphWorkflowParams = {
    runId: roomId,
    workflowRunId: childRunId,
    workflowVersionId: entry.versionId,
    triggerInput: args.triggerInput,
    runContext,
    inheritedManifest: toManifestRefs(args.manifest),
    subRun: { parent: args.parent, eventType: args.eventType },
  }

  const engine = resolveGraphEngine(entry.graph)
  if (engine === 'inline') {
    // The room IS the execution host on this engine (see `makeRunRoom`). The
    // call returns as soon as the walk is handed off, exactly as
    // `WORKFLOW.create()` does — both are "the run is accepted", not "the run
    // is finished".
    const room = runRoomStub(env, roomId)
    await room.startInline(params)
    return { childRunId, engine, instanceId: null }
  }
  const instance = await env.GRAPH_WORKFLOW.create({ params })
  return { childRunId, engine, instanceId: instance.id }
}

/**
 * Start the failed run's `on-failure` arm for `payload.route` as a child run, on
 * the engine the handler node declares. Null when there is nothing to start:
 * no handler, no arm for this route, or an eval run (a handler is real cleanup,
 * and an eval's side effects are not real).
 *
 * Fire-and-forget: nobody waits on a handler, so it has no `subRun`. Same
 * atomicity contract as {@link spawnCalleeRun} — the durable backend calls it
 * inside one journaled step.
 */
export async function spawnFailureHandlerRun(
  env: ChildRunBindings,
  db: WfDb,
  args: {
    /** The failed run's whole version graph. */
    graph: unknown
    workflowVersionId: string
    runContext: GraphRunContextInput
    manifest: readonly WfRunManifestRef[]
    traceId?: string
    payload: RunFailurePayload
  },
): Promise<SpawnedChildRun | null> {
  if (args.runContext.isEval) return null
  const parsed = workflowGraphShapeSchema.safeParse(args.graph)
  if (!parsed.success) return null
  const graph = parsed.data
  const handler = failureHandlerOf(graph)
  if (!handler) return null
  if (!failureHandlerRoutes(graph, handler.id).has(args.payload.route)) {
    return null
  }
  // Its own trigger kind, so the run lists as a handler and host lifecycle
  // hooks keyed on the failed run's kind don't fire a second time for it.
  const runContext: GraphRunContextInput = {
    ...args.runContext,
    triggerKind: RUN_FAILURE_TRIGGER_KIND,
  }
  const childRunId = await createChildRunRow({
    db,
    env,
    workflowVersionId: args.workflowVersionId,
    runContext,
    traceId: args.traceId,
    parent: { runId: args.payload.runId, nodeId: handler.id },
  })
  const roomId = crypto.randomUUID()
  const params: GraphWorkflowParams = {
    runId: roomId,
    workflowRunId: childRunId,
    workflowVersionId: args.workflowVersionId,
    triggerInput: args.payload,
    runContext,
    inheritedManifest: toManifestRefs(args.manifest),
    failureHandler: { nodeId: handler.id, route: args.payload.route },
  }
  const engine = handler.config.engine ?? DEFAULT_WF_ENGINE
  if (engine === 'inline') {
    await runRoomStub(env, roomId).startInline(params)
    return { childRunId, engine, instanceId: null }
  }
  const instance = await env.GRAPH_WORKFLOW.create({ params })
  return { childRunId, engine, instanceId: instance.id }
}

/**
 * The context a callee runs under: the caller's, re-pointed at the callee's own
 * trigger. `triggerKind` becomes the callee trigger's kind (a "Support chat" run
 * should not be listed as `email_matched` because an email started its
 * caller), and the identity fields are overridden by whatever that trigger's
 * `resolveIdentity` reads off the bound input — field by field, so a trigger
 * that only knows its subject still inherits the caller's correlation and actor.
 */
function calleeRunContext(
  args: Pick<
    SpawnCalleeRunArgs,
    'entry' | 'triggers' | 'triggerInput' | 'runContext'
  >,
): GraphRunContextInput {
  const triggerKind =
    resolveGraphTriggerKind(args.entry.graph) ?? args.runContext.triggerKind
  const identity =
    args.triggers[triggerKind]?.resolveIdentity?.(args.triggerInput) ?? {}
  return {
    ...args.runContext,
    triggerKind,
    subjectId: identity.subjectId ?? args.runContext.subjectId,
    correlationId: identity.correlationId ?? args.runContext.correlationId,
    actorId: identity.actorId ?? args.runContext.actorId,
    // A callee that names its own pool runs on it; otherwise the caller's.
    keyPoolId:
      resolveGraphKeyPoolId(args.entry.graph) ?? args.runContext.keyPoolId,
    // The eval `agentOverride` (an unsaved draft) targets the one agent under
    // test. A callee is never that agent: inherited, it would swap every agent
    // node in the callee for the draft.
    agentOverride: undefined,
  }
}

/**
 * Tell a waiting parent that a spawned run settled — the other half of
 * {@link spawnCalleeRun}, and the only thing that ever wakes a caller.
 *
 * Transport is chosen by what the parent IS, not by what the child is: a
 * durable parent is parked on `waitForEvent` and takes an event; an inline
 * parent is a promise inside its RunRoom and takes an RPC. A child never knows
 * or cares which — that symmetry is what lets either engine call either engine.
 *
 * Throws on failure. Callers decide what that means: the durable backend runs
 * this inside its own retried step (the parent is parked indefinitely and this
 * is the only thing that will wake it), while the inline backend logs and lets
 * the parent's own wait time out.
 */
export async function reportCalleeResult(
  env: ChildRunBindings,
  sub: { parent: CalleeParent; eventType: string },
  payload: CalleeDoneEvent,
): Promise<void> {
  const wire = toCalleeWire(payload)
  if (sub.parent.kind === 'room') {
    const room = runRoomStub(env, sub.parent.roomId)
    await room.deliverCallee(sub.eventType, wire)
    return
  }
  // Check the type before sending. An invalid one is rejected by the platform
  // and retried on the standard backoff for hours, while the parent shows only
  // a generic timeout — so this is the one place that can name the real cause.
  assertValidEventType(sub.eventType, 'Reporting to parent workflow')
  const parent = await env.GRAPH_WORKFLOW.get(sub.parent.instanceId)
  await parent.sendEvent({ type: sub.eventType, payload: wire })
}

/**
 * {@link reportCalleeResult} for a caller with no retried step to lean on (the
 * inline engine): a failed report is logged, and the parent's own wait times
 * out — the same outcome as a child that died silently. No-op for a run that
 * was not spawned.
 */
export async function reportCalleeResultBestEffort(args: {
  env: ChildRunBindings
  sub: { parent: CalleeParent; eventType: string } | undefined
  payload: CalleeDoneEvent
  runId: string
  logger: WfLogger
}): Promise<void> {
  if (!args.sub) return
  try {
    await reportCalleeResult(args.env, args.sub, args.payload)
  } catch (err) {
    args.logger.error(
      `[wf] inline run ${args.runId} could not report to its caller`,
      err,
    )
  }
}
