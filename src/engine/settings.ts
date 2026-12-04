import { z } from 'zod'

import { WAIT_MAX_TIMEOUT_MS } from './graph-schema'
import {
  MAX_ROUND_TRIP_MS,
  MAX_TOOL_MS,
  MODEL_MAX_RETRIES,
  modelBudgetFor,
  STEP_TIMEOUT_SLACK_MS,
} from './model-budget'
import { AI_NODE_TIMEOUT_MS, DEFAULT_NODE_TIMEOUT_MS } from './node-timeout'

// Workspace-wide runtime settings: the timeouts, budgets and retry counts the
// engine enforces, editable from the Settings page and the MCP.
//
// This registry is the ONE definition. The zod patch schema, the resolved
// defaults, the cross-field checks, the Settings page rows and the MCP/docs
// descriptions are all read from it, so a setting can't be described one way
// and enforced another.
//
// A run reads its settings from a SNAPSHOT taken when it starts
// (`RunContext.settings`). That keeps a durable replay on the numbers it began
// with, keeps a save from changing a run already in flight, and means a run
// started before settings existed (no snapshot) gets exactly the code defaults
// below — today's behaviour.
//
// Precedence, per node: its own `execution` policy → these settings → the code
// defaults. A run-scoped `executionOverride` (evals) still only tightens.

/** The resolved settings a run executes under. Every field is always present. */
export type WfRuntimeSettings = {
  aiNodeTimeoutMs: number
  nodeTimeoutMs: number
  aiNodeRetries: number
  nodeRetries: number
  stepSlackMs: number
  modelRoundTripMs: number
  toolCallMs: number
  modelMaxRetries: number
  providerRequestTimeoutEvalMs: number
  /** `null` = no per-request limit for production runs (the node budget still applies). */
  providerRequestTimeoutMs: number | null
  waitPollMs: number
  inlineHeartbeatMs: number
  inlineMaxResumes: number
  mcpCallTimeoutMs: number
  evalWaitMs: number
  evalNodeTimeoutMs: number
  runAgentTimeoutMs: number
}

export type WfRuntimeSettingKey = keyof WfRuntimeSettings

/** A partial set of overrides — what is stored and what a save sends. */
export type WfRuntimeSettingsPatch = Partial<WfRuntimeSettings>

export const WF_RUNTIME_SETTING_GROUPS = [
  'nodes',
  'budget',
  'provider',
  'wait',
  'inline',
  'connectors',
  'evals',
] as const

export type WfRuntimeSettingGroup = (typeof WF_RUNTIME_SETTING_GROUPS)[number]

export type WfRuntimeSettingDef = {
  key: WfRuntimeSettingKey
  group: WfRuntimeSettingGroup
  label: string
  /** What the setting controls, in a sentence or two. */
  description: string
  /** `ms` values are durations; `count` values are plain integers. */
  unit: 'ms' | 'count'
  /** The code default. `null` only for settings that can be off. */
  default: number | null
  /** Hard bounds — a save outside them is rejected. */
  min: number
  max: number
  /** The range we recommend — outside it is a warning, not an error. */
  suggested: { min: number; max: number }
  /** Whether `null` (off / no limit) is a valid value. */
  nullable?: boolean
}

export const WF_RUNTIME_SETTING_GROUP_INFO: Record<
  WfRuntimeSettingGroup,
  { title: string; intro: string }
> = {
  nodes: {
    title: 'Node defaults',
    intro:
      'How long one node may run before its step is stopped, and how often it is retried. A node can still set its own timeout and retries.',
  },
  budget: {
    title: 'Agent model budget',
    intro:
      'Limits enforced inside an agent node, so an overrun is caught and logged instead of the step being killed from outside.',
  },
  provider: {
    title: 'Provider requests',
    intro:
      'How long a model provider may take to respond before the request is aborted. Each rate-limit retry gets a fresh timer.',
  },
  wait: {
    title: 'Wait node',
    intro: 'A Wait node holds a run until other runs finish.',
  },
  inline: {
    title: 'Inline engine',
    intro:
      'Runs executed in a single run room rather than as durable steps (evals, previews, inline workflows).',
  },
  connectors: {
    title: 'Connectors',
    intro: 'Calls to connected MCP servers.',
  },
  evals: {
    title: 'Evals',
    intro: 'Limits used only by eval runs and direct agent calls.',
  },
}

const SEC = 1000
const MIN = 60_000

export const WF_RUNTIME_SETTING_DEFS: readonly WfRuntimeSettingDef[] = [
  {
    key: 'aiNodeTimeoutMs',
    group: 'nodes',
    label: 'AI node timeout',
    description:
      'Agent, sub-workflow, Wait and iteration-item nodes. The agent’s working budget is this minus the slack.',
    unit: 'ms',
    default: AI_NODE_TIMEOUT_MS,
    min: 2 * MIN,
    max: 60 * MIN,
    suggested: { min: 10 * MIN, max: 30 * MIN },
  },
  {
    key: 'nodeTimeoutMs',
    group: 'nodes',
    label: 'Other-node timeout',
    description: 'Tools, branches, joins and every other deterministic node.',
    unit: 'ms',
    default: DEFAULT_NODE_TIMEOUT_MS,
    min: 5 * SEC,
    max: 15 * MIN,
    suggested: { min: 30 * SEC, max: 3 * MIN },
  },
  {
    key: 'aiNodeRetries',
    group: 'nodes',
    label: 'AI node retries',
    description:
      'Extra attempts after an AI node fails or stalls on the durable engine. Each retry starts the agent again from its first turn.',
    unit: 'count',
    default: 3,
    min: 0,
    max: 10,
    suggested: { min: 1, max: 3 },
  },
  {
    key: 'nodeRetries',
    group: 'nodes',
    label: 'Other-node retries',
    description: 'Extra attempts after a deterministic node fails on the durable engine.',
    unit: 'count',
    default: 2,
    min: 0,
    max: 10,
    suggested: { min: 1, max: 3 },
  },
  {
    key: 'stepSlackMs',
    group: 'budget',
    label: 'Slack before the step is stopped',
    description:
      'Kept back at the end of the node timeout so a budget overrun is recorded rather than killed silently. Never more than a quarter of the timeout.',
    unit: 'ms',
    default: STEP_TIMEOUT_SLACK_MS,
    min: 10 * SEC,
    max: 10 * MIN,
    suggested: { min: 1 * MIN, max: 3 * MIN },
  },
  {
    key: 'modelRoundTripMs',
    group: 'budget',
    label: 'Max model round-trip',
    description:
      'One request to the model provider, including a long final answer. Meant to catch a stalled connection, not a slow one.',
    unit: 'ms',
    default: MAX_ROUND_TRIP_MS,
    min: 30 * SEC,
    max: 30 * MIN,
    suggested: { min: 3 * MIN, max: 10 * MIN },
  },
  {
    key: 'toolCallMs',
    group: 'budget',
    label: 'Max tool call',
    description:
      'One tool execution — knowledge-base search, document fetch, connector call.',
    unit: 'ms',
    default: MAX_TOOL_MS,
    min: 5 * SEC,
    max: 15 * MIN,
    suggested: { min: 30 * SEC, max: 3 * MIN },
  },
  {
    key: 'modelMaxRetries',
    group: 'budget',
    label: 'Provider retries per call',
    description:
      'Immediate retries inside one model call after a 429 or 5xx. These add to the node retries.',
    unit: 'count',
    default: MODEL_MAX_RETRIES,
    min: 0,
    max: 3,
    suggested: { min: 0, max: 1 },
  },
  {
    key: 'providerRequestTimeoutEvalMs',
    group: 'provider',
    label: 'Request timeout — evals',
    description:
      'Eval runs and eval judges. For a non-streaming call this covers the whole answer, so size it for a full answer, not the first token.',
    unit: 'ms',
    default: 90 * SEC,
    min: 10 * SEC,
    max: 20 * MIN,
    suggested: { min: 90 * SEC, max: 5 * MIN },
  },
  {
    key: 'providerRequestTimeoutMs',
    group: 'provider',
    label: 'Request timeout — production',
    description:
      'The same limit for production runs. Off means only the node budget applies. A short limit cuts off long final answers.',
    unit: 'ms',
    default: null,
    min: 30 * SEC,
    max: 30 * MIN,
    suggested: { min: 8 * MIN, max: 15 * MIN },
    nullable: true,
  },
  {
    key: 'waitPollMs',
    group: 'wait',
    label: 'Poll interval',
    description: 'How often a Wait node re-reads the runs it is waiting on.',
    unit: 'ms',
    default: 5 * SEC,
    min: 1 * SEC,
    max: 60 * SEC,
    suggested: { min: 3 * SEC, max: 15 * SEC },
  },
  {
    key: 'inlineHeartbeatMs',
    group: 'inline',
    label: 'Heartbeat',
    description:
      'How often the run room checks its run is alive — also the longest delay before a restarted run resumes.',
    unit: 'ms',
    default: 30 * SEC,
    min: 5 * SEC,
    max: 5 * MIN,
    suggested: { min: 15 * SEC, max: 60 * SEC },
  },
  {
    key: 'inlineMaxResumes',
    group: 'inline',
    label: 'Max resumes',
    description: 'Restarts a run may survive before it is failed.',
    unit: 'count',
    default: 2,
    min: 0,
    max: 5,
    suggested: { min: 1, max: 3 },
  },
  {
    key: 'mcpCallTimeoutMs',
    group: 'connectors',
    label: 'MCP call timeout',
    description:
      'How long one call to a connected MCP server may take during a run before it is abandoned.',
    unit: 'ms',
    default: 30 * SEC,
    min: 2 * SEC,
    max: 5 * MIN,
    suggested: { min: 15 * SEC, max: 60 * SEC },
  },
  {
    key: 'evalWaitMs',
    group: 'evals',
    label: 'Eval waiter',
    description:
      'How long an eval waits for one run before reporting it as still running.',
    unit: 'ms',
    default: 15 * MIN,
    min: 1 * MIN,
    max: 60 * MIN,
    suggested: { min: 10 * MIN, max: 20 * MIN },
  },
  {
    key: 'evalNodeTimeoutMs',
    group: 'evals',
    label: 'Eval node timeout',
    description:
      'Node timeout inside eval runs (it only ever tightens a node). Must be at or under the eval waiter.',
    unit: 'ms',
    default: 12 * MIN,
    min: 1 * MIN,
    max: 60 * MIN,
    suggested: { min: 8 * MIN, max: 15 * MIN },
  },
  {
    key: 'runAgentTimeoutMs',
    group: 'evals',
    label: 'runAgent() call',
    description:
      'Ceiling on a direct agent call made from host code, when the caller sets none.',
    unit: 'ms',
    default: 10 * SEC,
    min: 1 * SEC,
    max: 5 * MIN,
    suggested: { min: 5 * SEC, max: 30 * SEC },
  },
]

const DEF_BY_KEY = new Map(WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, d]))

export function runtimeSettingDef(key: WfRuntimeSettingKey): WfRuntimeSettingDef {
  const def = DEF_BY_KEY.get(key)
  if (!def) throw new Error(`Unknown runtime setting "${key}"`)
  return def
}

/** The code defaults — what a run gets with nothing stored and no snapshot. */
export const DEFAULT_RUNTIME_SETTINGS: WfRuntimeSettings = Object.fromEntries(
  WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, d.default]),
) as WfRuntimeSettings

function valueSchema(def: WfRuntimeSettingDef) {
  const n = z.number().int().min(def.min).max(def.max)
  return def.nullable ? n.nullable() : n
}

/**
 * A partial patch, each value checked against its own hard bounds. Unknown keys
 * are rejected so a typo in an MCP call fails loudly instead of saving nothing.
 */
export const wfRuntimeSettingsPatchSchema = z
  .object(
    Object.fromEntries(
      WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, valueSchema(d).optional()]),
    ),
  )
  .strict() as unknown as z.ZodType<WfRuntimeSettingsPatch>

/**
 * Stored overrides (any shape) merged over the defaults.
 *
 * Tolerant on purpose: a value that no longer fits its bounds, or a key from a
 * newer or older build, is dropped field by field rather than failing the
 * whole read — a run must always start with a full, valid set.
 */
export function resolveRuntimeSettings(stored: unknown): WfRuntimeSettings {
  const out: Record<string, number | null> = { ...DEFAULT_RUNTIME_SETTINGS }
  if (stored && typeof stored === 'object') {
    for (const def of WF_RUNTIME_SETTING_DEFS) {
      const raw = (stored as Record<string, unknown>)[def.key]
      if (raw === undefined) continue
      const parsed = valueSchema(def).safeParse(raw)
      if (parsed.success) out[def.key] = parsed.data
    }
  }
  return out as WfRuntimeSettings
}

/** Only the values that differ from the code defaults — what gets stored. */
export function runtimeSettingsOverrides(
  settings: WfRuntimeSettings,
): WfRuntimeSettingsPatch {
  const out: Record<string, number | null> = {}
  for (const def of WF_RUNTIME_SETTING_DEFS) {
    if (settings[def.key] !== def.default) out[def.key] = settings[def.key]
  }
  return out
}

/** The settings a run executes under: its snapshot, or the code defaults. */
export function settingsOf(ctx?: {
  settings?: WfRuntimeSettings
}): WfRuntimeSettings {
  return ctx?.settings ?? DEFAULT_RUNTIME_SETTINGS
}

/**
 * The per-request provider timeout for one model call: the eval value for eval
 * and simulated runs, the production value (possibly off) otherwise. The host's
 * model factory hands it to its provider client; the SDK owns which applies.
 */
export function providerRequestTimeoutFor(ctx: {
  settings?: WfRuntimeSettings
  simulate?: boolean
  triggerKind?: string
}): number | undefined {
  const s = settingsOf(ctx)
  const isEval = ctx.simulate === true || ctx.triggerKind === 'eval'
  return isEval
    ? s.providerRequestTimeoutEvalMs
    : (s.providerRequestTimeoutMs ?? undefined)
}

export type WfRuntimeSettingIssue = {
  key: WfRuntimeSettingKey
  level: 'error' | 'warning'
  message: string
}

function fmt(ms: number): string {
  if (ms < MIN) return `${Math.round(ms / SEC)} s`
  const m = ms / MIN
  return `${Number.isSafeInteger(m) ? m : m.toFixed(1)} min`
}

/**
 * Cross-field rules plus "outside the suggested range" warnings. An `error`
 * blocks a save; a `warning` is shown and saved anyway. Per-field hard bounds
 * are the patch schema's job, not this function's.
 */
export function validateRuntimeSettings(
  s: WfRuntimeSettings,
): WfRuntimeSettingIssue[] {
  const issues: WfRuntimeSettingIssue[] = []
  const aiBudget = modelBudgetFor(s.aiNodeTimeoutMs, s).totalMs
  const budgetText = `${fmt(aiBudget)} (${fmt(s.aiNodeTimeoutMs)} timeout minus slack)`

  if (s.modelRoundTripMs > aiBudget) {
    issues.push({
      key: 'modelRoundTripMs',
      level: 'error',
      message: `Must fit inside the AI node budget: ${budgetText}.`,
    })
  }
  if (s.providerRequestTimeoutMs != null && s.providerRequestTimeoutMs >= aiBudget) {
    issues.push({
      key: 'providerRequestTimeoutMs',
      level: 'error',
      message: `Must be shorter than the AI node budget: ${budgetText}. Otherwise the node budget always fires first.`,
    })
  }
  if (s.evalNodeTimeoutMs > s.evalWaitMs) {
    issues.push({
      key: 'evalNodeTimeoutMs',
      level: 'error',
      message: `Must be at or under the eval waiter (${fmt(s.evalWaitMs)}), or the eval stops waiting before the node can finish.`,
    })
  }
  if (s.aiNodeTimeoutMs <= WAIT_MAX_TIMEOUT_MS) {
    issues.push({
      key: 'aiNodeTimeoutMs',
      level: 'warning',
      message: `At or under the ${fmt(WAIT_MAX_TIMEOUT_MS)} Wait maximum — a Wait node allowed that long is stopped by its node timeout first.`,
    })
  }

  const flagged = new Set(issues.map((i) => i.key))
  for (const def of WF_RUNTIME_SETTING_DEFS) {
    const v = s[def.key]
    if (v == null || flagged.has(def.key)) continue
    if (v < def.suggested.min || v > def.suggested.max) {
      issues.push({
        key: def.key,
        level: 'warning',
        message: `${v < def.suggested.min ? 'Below' : 'Above'} the suggested range.`,
      })
    }
  }
  return issues
}
