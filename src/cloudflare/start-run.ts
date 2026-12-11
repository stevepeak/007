import { runFlagsOf } from '../engine/config'
import {
  resolveGraphEngine,
  resolveGraphKeyPoolId,
} from '../engine/graph-engine'
import type {
  StartGraphRunInput,
  StartGraphRunResult,
} from '../engine/run-input'
import { bytesToHex } from '../engine/sha256'
import { createWfDb } from '../storage/client'
import {
  createRun,
  getVersionGraph,
  loadKeyPools,
  loadRuntimeSettings,
} from '../storage/data'

import type { EvalSweepParams } from './eval-sweep-start'
import type { GraphWorkflowParams } from './graph-workflow'
import { releaseFromEnv, type ReleaseBindings } from './release'
import { runRoomStub } from './room-address'
import type { RunRoom } from './run-room'

// Turnkey run starter for the host worker. Mints the RunRoom address, creates
// the `wf_run` row, and hands the run to its engine — returning the ids a caller
// needs to poll it (`workflowRunId`) and, on the inline engine, to read its
// streaming answer out of the room (`runId`).

export interface GraphRunBindings extends ReleaseBindings {
  /** The SDK's own D1 (`wf_*` tables) — see `GraphWorkflowEnv.WF_DB`. */
  WF_DB: D1Database
  RUN_ROOM: DurableObjectNamespace<RunRoom>
  /** See `RunRoomBindings.RUN_ROOM_JURISDICTION`. */
  RUN_ROOM_JURISDICTION?: string
  GRAPH_WORKFLOW: Workflow<GraphWorkflowParams>
  /** Where a run with a `sweepNotice` reports. Bound by hosts that run evals. */
  EVAL_SWEEP_WORKFLOW?: Workflow<EvalSweepParams>
}

// Declared in `../engine/run-input` (they name no Cloudflare type, so a host
// across a service boundary can import them without Workers types), re-exported
// here so this stays the one-stop import for a Worker.
export type { StartGraphRunInput, StartGraphRunResult }

// A stable 32-hex trace id (Sentry-compatible) minted per run. Kept local to
// this import-safe module (no `@sentry/cloudflare`) so `startGraphRun` stays
// loadable from any server runtime; only `crypto` is required, which both
// workerd and the host runtime provide.
function newTraceId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

export async function startGraphRun(
  env: GraphRunBindings,
  input: StartGraphRunInput,
): Promise<StartGraphRunResult> {
  const db = createWfDb(env.WF_DB)

  // Which backend takes this run. An explicit `input.engine` wins (the A/B
  // escape hatch); otherwise it comes from the graph's trigger node. Reading the
  // graph here costs one extra D1 read on the start path — unavoidable, since
  // the choice is *which host to hand the run to* and so has to be made before
  // either host has loaded anything.
  //
  // The same read gives the workflow's key pool, so it is made even when the
  // engine was given.
  const version = await getVersionGraph(db, input.workflowVersionId)
  if (!version) {
    throw new Error(`Workflow version ${input.workflowVersionId} not found.`)
  }
  const engine = input.engine ?? resolveGraphEngine(version.graph)

  // Snapshotted once, here: every node of this run (and every child it spawns,
  // which inherits the run context) executes under these values, however the
  // settings change while it runs.
  const settings = await loadRuntimeSettings(db)
  const keyPools = await loadKeyPools(db)

  const traceId = newTraceId()
  const workflowRunId = await createRun(db, {
    workflowVersionId: input.workflowVersionId,
    triggerKind: input.triggerKind,
    subjectId: input.subjectId,
    correlationId: input.correlationId,
    actorId: input.actorId,
    hostContext: input.hostContext,
    isEval: input.isEval,
    sentryTraceId: traceId,
    ...releaseFromEnv(env),
  })

  const runId = crypto.randomUUID()

  const params: GraphWorkflowParams = {
    runId,
    workflowRunId,
    workflowVersionId: input.workflowVersionId,
    triggerInput: input.triggerInput,
    runContext: {
      subjectId: input.subjectId,
      correlationId: input.correlationId,
      actorId: input.actorId,
      hostContext: input.hostContext,
      triggerKind: input.triggerKind,
      promptVariables: input.promptVariables,
      isEval: input.isEval,
      ...runFlagsOf({ runContext: input }),
      executionOverride: input.executionOverride,
      settings,
      keyPools,
      keyPoolId: resolveGraphKeyPoolId(version.graph),
      traceId,
    },
    resumeFromRunId: input.resumeFromRunId,
    sweepNotice: input.sweepNotice,
  }

  // Both branches are fire-and-forget by design: they return once the run is
  // accepted, not once it finishes. Callers poll `wf_run` (`workflowRunId`) the
  // same way for either engine; `runId` additionally addresses the RunRoom,
  // which on the inline engine holds the streaming answer buffer.
  if (engine === 'inline') {
    const room = runRoomStub(env, runId)
    await room.startInline(params)
    return { runId, workflowRunId, instanceId: null, engine }
  }

  const instance = await env.GRAPH_WORKFLOW.create({ params })

  return { runId, workflowRunId, instanceId: instance.id, engine }
}
