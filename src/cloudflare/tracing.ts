import * as Sentry from '@sentry/cloudflare'

import { McpUnauthorizedError } from '../connectors/client'
import { agentTimingSpans, type TimingSpan } from '../engine/agent-timeline'
import {
  inputTrimSummary,
  type DecisionInputTrim,
} from '../engine/decision-agent'
import { apiErrorDetail } from '../engine/error-detail'
import type { WfRunManifestEntry } from '../engine/graph'
import { nodeSpanLabel } from '../engine/node-label'
import { isTotalBudgetOverrun } from '../engine/nodes/agent-generation'
import type { ExecutableNode } from '../engine/scheduler'

import type { GraphWorkflowParams } from './graph-workflow'

// Per-node Sentry tracing for the durable backend. Worker-only (imports
// `@sentry/cloudflare`), so it lives beside `graph-workflow.ts` in the
// `/runtime` subpath and is never dragged into the import-safe barrel.
//
// The outer `GraphWorkflow` is already wrapped by `instrumentWorkflowWithSentry`
// in the host worker, so a Sentry client + async context are active during
// `run()`. But Cloudflare Workflows hibernate between `step.do` calls, and the
// ambient trace context does not reliably survive that — so we do NOT trust it
// to span the whole run. Instead each node's span explicitly *continues* a trace
// seeded with the run's own `traceId`, which groups every node into ONE
// distributed trace and gives us a deterministic id for the deep-link.
//
// Every Sentry call here is a safe no-op when no client is initialised (the
// in-process eval/test backend never imports this module at all), so callers
// need no guard.

// Deterministic 16-hex span id from a seed. Replay-safe: the same node+sequence
// always yields the same id, so a hibernated/retried run doesn't mint divergent
// spans. Two FNV-1a passes over the seed, concatenated to 16 hex chars.
function spanIdFromSeed(seed: string): string {
  let h1 = 0x811c9dc5
  let h2 = (0x811c9dc5 ^ 0x5bd1e995) >>> 0
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0
  }
  const hex = (n: number) => n.toString(16).padStart(8, '0')
  return (hex(h1) + hex(h2)).slice(0, 16)
}

export type NodeSpanInfo = {
  /** The run's stable 32-hex trace id (undefined for pre-tracing runs). */
  traceId?: string
  runId: string
  nodeId: string
  nodeKind: string
  sequence: number
  /**
   * The run's opaque host references, carried onto the span so an issue in
   * Sentry says WHO it happened to, not just which run it came from. `actorId`
   * becomes the Sentry user id; the other two become searchable tags. All
   * optional — unattended runs (cron, ingest, evals) have no actor.
   */
  actorId?: string
  subjectId?: string
  correlationId?: string
  /** Mirrors `wf_run.is_eval`; decides which node failures are worth an issue. */
  isEval?: boolean
  /**
   * Human span title, e.g. `Agent: Researcher - Draft the summary` or
   * `Branch: Has prior rulings?`. Falls back to the terse kind + id form when
   * absent.
   */
  label?: string
}

/**
 * The span info for one node of one run — the same on both engines, so the run
 * viewer's trace link shows the same tree whichever ran it.
 */
export function nodeSpanInfo(args: {
  node: ExecutableNode
  sequence: number
  params: Pick<GraphWorkflowParams, 'workflowRunId' | 'runContext'>
  manifest: readonly WfRunManifestEntry[]
}): NodeSpanInfo {
  const { node, params } = args
  return {
    traceId: params.runContext.traceId,
    runId: params.workflowRunId,
    nodeId: node.id,
    nodeKind: node.kind,
    sequence: args.sequence,
    label: nodeSpanLabel(node, args.manifest),
    actorId: params.runContext.actorId,
    subjectId: params.runContext.subjectId,
    correlationId: params.runContext.correlationId,
    isEval: params.runContext.isEval,
  }
}

/**
 * Run `fn` inside a Sentry span describing one node's execution, pinned to the
 * run's trace when a `traceId` is present.
 */
export async function withNodeSpan<T>(
  info: NodeSpanInfo,
  fn: () => Promise<T>,
): Promise<T> {
  const attributes: Record<string, string | number> = {
    'wf.run_id': info.runId,
    'wf.node_id': info.nodeId,
    'wf.node_kind': info.nodeKind,
    'wf.sequence': info.sequence,
  }
  if (info.traceId) attributes['wf.trace_id'] = info.traceId
  if (info.label) attributes['wf.node_label'] = info.label
  if (info.actorId) attributes['wf.actor_id'] = info.actorId
  if (info.subjectId) attributes['wf.subject_id'] = info.subjectId
  if (info.correlationId) attributes['wf.correlation_id'] = info.correlationId

  // Capture a node failure as a Sentry issue from *inside* the span, so it is
  // attached to this node's span on the run's pinned trace (auto-instrumented
  // fetch spans record the request but not the thrown error or its body). The
  // provider response body / status go on a dedicated context so the actual
  // rejection reason is one click away in Sentry, not just "Bad Request".
  const captured = async (): Promise<T> => {
    try {
      const result = await fn()
      recordTimingSpans(result)
      if (!info.isEval) reportInputTrim(result, info)
      return result
    } catch (err) {
      // An eval cell that runs out of budget is a result of the model under
      // test, already recorded on the run and in the eval report — not a fault
      // for anyone to triage. The same overrun on a production run still is.
      if (info.isEval && isTotalBudgetOverrun(err)) throw err
      // A connector whose credentials were refused or can't be refreshed is
      // already flipped to `expired` and the node fails with a "Reconnect it"
      // message. The remedy is the user's, so it is not an issue to triage.
      if (err instanceof McpUnauthorizedError) throw err
      Sentry.captureException(err, (scope) => {
        scope.setTag('wf.run_id', info.runId)
        scope.setTag('wf.node_id', info.nodeId)
        scope.setTag('wf.node_kind', info.nodeKind)
        // Identity, so the issue is attributable to a user and a client
        // without a D1 join. Ids only — the host owns the mapping back to
        // names and emails, and this keeps PII out of Sentry entirely.
        if (info.actorId) {
          scope.setUser({ id: info.actorId })
          scope.setTag('wf.actor_id', info.actorId)
        }
        if (info.subjectId) scope.setTag('wf.subject_id', info.subjectId)
        if (info.correlationId) {
          scope.setTag('wf.correlation_id', info.correlationId)
        }
        const d = apiErrorDetail(err)
        if (d) {
          scope.setContext('ai_api_call', {
            statusCode: d.statusCode ?? null,
            url: d.url ?? null,
            responseBody: d.responseBody ?? null,
            requestBodyValues: d.requestBodyValues ?? null,
            // Present when the SDK's retry wrapper gave up — without these the
            // issue shows one rejection and no sign it was tried repeatedly.
            attempts: d.attempts ?? null,
            retryReason: d.retryReason ?? null,
            // Present when a structured call produced something unusable. The
            // finish reason separates "the response was cut off" from "the
            // model answered in the wrong shape", and the usage split says
            // whether reasoning is what consumed the output room; the raw text
            // is the only record of what actually came back. None of it
            // survives the stack, which is all this issue used to carry.
            finishReason: d.finishReason ?? null,
            usage: d.usage ?? null,
            cause: d.cause ?? null,
            text: d.text ?? null,
          })
        }
        return scope
      })
      throw err
    }
  }

  const runSpan = async (): Promise<T> => {
    return await Sentry.startSpan(
      {
        name:
          info.label ?? `wf.node ${info.nodeKind} · ${info.nodeId.slice(0, 8)}`,
        op: 'wf.node',
        attributes,
      },
      captured,
    )
  }

  if (!info.traceId) return await runSpan()

  // A synthetic, sampled `sentry-trace` header pins this span's trace to the
  // run's id. Every node continues the same trace id → one grouped trace.
  const spanId = spanIdFromSeed(
    `${info.traceId}:${info.nodeId}:${info.sequence}`,
  )
  return await Sentry.continueTrace(
    { sentryTrace: `${info.traceId}-${spanId}-1`, baggage: undefined },
    runSpan,
  )
}

/**
 * Emit an agent node's turns and tool calls as child spans of the node span
 * that is active right now — `wf.agent.turn`, each holding its `wf.tool.call`s.
 *
 * Retroactive: the engine records ms-precision timing on the step's `meta` as
 * the loop runs, and this replays it with explicit start/end times once the
 * node returns. That keeps the engine free of any tracer (it imports only
 * `ai`/`zod`), works identically for both backends, and means a turn's span
 * can never be left open by a node that died mid-turn — a failed node simply
 * has no turn spans, and its error is on the node span.
 *
 * Reads `result.meta` structurally: anything that isn't an agent step with
 * timing yields no spans. Never throws — telemetry must not fail a node.
 */
/**
 * A decision node whose input was cut to fit its model's limit succeeded, but
 * on less than the run held. Reported as a WARNING event, grouped per node, so
 * how often it happens — and on which node and field — is countable rather
 * than discovered by reading runs one at a time.
 */
function reportInputTrim(result: unknown, info: NodeSpanInfo): void {
  try {
    const meta = (result as { meta?: unknown } | null | undefined)?.meta
    const trim = (meta as { inputTrim?: DecisionInputTrim } | null | undefined)
      ?.inputTrim
    if (!trim) return
    Sentry.captureMessage(
      `Decision input trimmed: ${info.label ?? info.nodeId}`,
      (scope) => {
        scope.setLevel('warning')
        scope.setFingerprint(['wf.decision-input-trimmed', info.nodeId])
        scope.setTag('wf.run_id', info.runId)
        scope.setTag('wf.node_id', info.nodeId)
        scope.setTag('wf.node_kind', info.nodeKind)
        scope.setTag(
          'wf.trimmed_fields',
          trim.values.map((v) => v.field).join(','),
        )
        if (info.actorId) scope.setUser({ id: info.actorId })
        if (info.subjectId) scope.setTag('wf.subject_id', info.subjectId)
        if (info.correlationId) {
          scope.setTag('wf.correlation_id', info.correlationId)
        }
        scope.setContext('decision_input_trim', {
          summary: inputTrimSummary(trim),
          limitChars: trim.limitChars,
          retries: trim.retries,
          values: trim.values,
        })
        return scope
      },
    )
  } catch {
    // Best-effort, like every other Sentry call here.
  }
}

function recordTimingSpans(result: unknown): void {
  try {
    const meta = (result as { meta?: unknown } | null | undefined)?.meta
    for (const span of agentTimingSpans(meta)) emitSpan(span, undefined)
  } catch {
    // Best-effort, like every other Sentry call here.
  }
}

function emitSpan(span: TimingSpan, parent: Sentry.Span | undefined): void {
  const s = Sentry.startInactiveSpan({
    name: span.name,
    op: span.op,
    startTime: new Date(span.startAt),
    attributes: span.attributes,
    // Omitted for a turn, so it parents onto the active node span.
    ...(parent ? { parentSpan: parent } : {}),
  })
  for (const child of span.children) emitSpan(child, s)
  s.end(new Date(span.endAt))
}

/**
 * Deliver whatever spans and events are queued on the current Sentry client.
 *
 * The inline engine needs this; the durable one does not. A Workflows step is
 * its own instrumented invocation, flushed when it returns. An inline run walks
 * inside the RunRoom's `waitUntil`, long after the RPC that started it — and the
 * Durable Object wrapper flushes and disposes that RPC's client ~2s after the
 * RPC returns. The client still accepts spans after that, but its transport
 * only queues them until someone flushes, so without this a minutes-long chat
 * run lands in Sentry as an empty trace. Never throws.
 */
export async function flushTraces(timeoutMs = 2_000): Promise<void> {
  try {
    await Sentry.flush(timeoutMs)
  } catch {
    // Telemetry is best-effort; a failed send must never touch the run.
  }
}
