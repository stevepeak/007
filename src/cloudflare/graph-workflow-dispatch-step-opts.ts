import type { WorkflowStepConfig } from 'cloudflare:workers'

import type { NodeExecution } from '../engine/graph'
import {
  AI_NODE_TIMEOUT_MS,
  DEFAULT_NODE_TIMEOUT_MS,
  isAiTimeoutKind,
  resolveNodeTimeoutMs,
} from '../engine/node-timeout'
import type { WfRuntimeSettings } from '../engine/settings'

// Per-kind step.do retry/timeout policy defaults. LLM nodes get longer, retried
// steps. A node's optional `execution` policy overrides these field-by-field.
//
// The timeout is WALL CLOCK, and Cloudflare puts no ceiling on it (only CPU
// time per step is capped, and an agent node spends its life waiting on the
// provider, not burning CPU).
//
// This is now a BACKSTOP, not the primary bound. An agent node enforces its own
// budget in-process (see `engine/model-budget.ts`), derived from this value
// minus a slack of at most `STEP_TIMEOUT_SLACK_MS`, so an overrun surfaces as a catchable, logged
// error instead of the runtime killing the closure from outside — which
// produced no catch, no log line, and a silent restart from turn 1.
//
// Timeouts are expressed as a NUMBER OF MS rather than Cloudflare's duration
// strings: `step.do` accepts both, and numbers are what `resolveStepTimeoutMs`
// below needs in order to derive a budget without parsing '15 minutes'.
// The timeouts come from `engine/node-timeout` so the inline backend — which has
// no `step.do` to hand them to, and for which the derived model budget is the
// only bound that exists — enforces the same declared numbers.
export const AI_STEP_OPTS = {
  retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
  timeout: AI_NODE_TIMEOUT_MS,
} as const
export const DEFAULT_STEP_OPTS = {
  retries: { limit: 2, delay: '3 seconds', backoff: 'exponential' },
  timeout: DEFAULT_NODE_TIMEOUT_MS,
} as const

// The per-kind default for this run: the code defaults above, with the run's
// settings snapshot (if any) layered on. The policy follows the registry's
// `timeout` column: `agent` and the subgraph CONTAINERS (`workflow`,
// `iteration`) get the longer, retried AI policy; deterministic kinds the
// default. Same kind list as `resolveStepTimeoutMs`, so the in-process budget
// stays strictly shorter than the external kill.
function kindDefaultOpts(kind: string, settings?: WfRuntimeSettings) {
  const ai = isAiTimeoutKind(kind)
  const base = ai ? AI_STEP_OPTS : DEFAULT_STEP_OPTS
  if (!settings) return base
  return {
    timeout: ai ? settings.aiNodeTimeoutMs : settings.nodeTimeoutMs,
    retries: {
      ...base.retries,
      limit: ai ? settings.aiNodeRetries : settings.nodeRetries,
    },
  }
}

// Map a node's provider-agnostic `execution` policy onto Cloudflare's
// `WorkflowStepConfig`, layered over the per-kind default so an author can
// override just a timeout or just the retry limit and inherit the rest. The
// engine schema speaks milliseconds; `step.do` accepts a number-of-ms for both
// `timeout` and retry `delay`, so we pass them straight through.
export function stepOptsFor(
  node: {
    kind: string
    execution?: NodeExecution
  },
  settings?: WfRuntimeSettings,
): WorkflowStepConfig {
  const base = kindDefaultOpts(node.kind, settings)
  const ex = node.execution
  if (!ex || (ex.timeoutMs == null && ex.retries == null)) {
    return base
  }
  return {
    timeout: ex.timeoutMs ?? base.timeout,
    retries: ex.retries
      ? {
          limit: ex.retries.limit,
          delay: ex.retries.delayMs ?? base.retries.delay,
          backoff: ex.retries.backoff ?? base.retries.backoff,
        }
      : base.retries,
  }
}

/**
 * The node's effective step timeout in ms — the same value `stepOptsFor` hands
 * Cloudflare, before it becomes a `WorkflowStepConfig`. This is the input the
 * in-process model budget derives from, so the two can never disagree about how
 * long a node is allowed to run.
 *
 * The engine's `resolveNodeTimeoutMs` without a run-scoped override: the
 * durable engine deliberately never applies one (see `resolveNodeTimeoutMs`).
 */
export function resolveStepTimeoutMs(
  node: { kind: string; execution?: NodeExecution },
  settings?: WfRuntimeSettings,
): number {
  return resolveNodeTimeoutMs(node, undefined, settings)
}
