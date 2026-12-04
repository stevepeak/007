import { describe, expect, test } from 'bun:test'

import {
  MAX_ROUND_TRIP_MS,
  MAX_TOOL_MS,
  MODEL_MAX_RETRIES,
  modelBudgetFor,
} from './model-budget'
import {
  AI_NODE_TIMEOUT_MS,
  DEFAULT_NODE_TIMEOUT_MS,
  resolveNodeTimeoutMs,
} from './node-timeout'
import {
  DEFAULT_RUNTIME_SETTINGS,
  providerRequestTimeoutFor,
  resolveRuntimeSettings,
  runtimeSettingsOverrides,
  validateRuntimeSettings,
  WF_RUNTIME_SETTING_DEFS,
  wfRuntimeSettingsPatchSchema,
} from './settings'

describe('runtime settings defaults', () => {
  // A run started before settings existed has no snapshot and runs on these.
  // They must equal the constants the engine used before, or that run changes.
  test('equal the engine constants they replace', () => {
    expect(DEFAULT_RUNTIME_SETTINGS.aiNodeTimeoutMs).toBe(AI_NODE_TIMEOUT_MS)
    expect(DEFAULT_RUNTIME_SETTINGS.nodeTimeoutMs).toBe(DEFAULT_NODE_TIMEOUT_MS)
    expect(DEFAULT_RUNTIME_SETTINGS.modelRoundTripMs).toBe(MAX_ROUND_TRIP_MS)
    expect(DEFAULT_RUNTIME_SETTINGS.toolCallMs).toBe(MAX_TOOL_MS)
    expect(DEFAULT_RUNTIME_SETTINGS.modelMaxRetries).toBe(MODEL_MAX_RETRIES)
    expect(DEFAULT_RUNTIME_SETTINGS.providerRequestTimeoutEvalMs).toBe(90_000)
    expect(DEFAULT_RUNTIME_SETTINGS.providerRequestTimeoutMs).toBeNull()
  })

  test('raise no errors, and every default sits inside its own bounds', () => {
    expect(
      validateRuntimeSettings(DEFAULT_RUNTIME_SETTINGS).filter(
        (i) => i.level === 'error',
      ),
    ).toEqual([])
    for (const def of WF_RUNTIME_SETTING_DEFS) {
      if (def.default == null) continue
      expect(def.default).toBeGreaterThanOrEqual(def.min)
      expect(def.default).toBeLessThanOrEqual(def.max)
      expect(def.suggested.min).toBeGreaterThanOrEqual(def.min)
      expect(def.suggested.max).toBeLessThanOrEqual(def.max)
      // An untouched workspace should show no warnings.
      expect(def.default).toBeGreaterThanOrEqual(def.suggested.min)
      expect(def.default).toBeLessThanOrEqual(def.suggested.max)
    }
  })
})

describe('resolveRuntimeSettings', () => {
  test('merges stored overrides over the defaults', () => {
    const s = resolveRuntimeSettings({ aiNodeTimeoutMs: 30 * 60_000 })
    expect(s.aiNodeTimeoutMs).toBe(30 * 60_000)
    expect(s.nodeTimeoutMs).toBe(DEFAULT_NODE_TIMEOUT_MS)
  })

  // Stored shapes from older or newer builds must never stop a run starting.
  test('drops unknown keys and out-of-bounds values field by field', () => {
    const s = resolveRuntimeSettings({
      retiredSetting: 5,
      toolCallMs: 1, // below its minimum
      waitPollMs: 'fast',
      mcpCallTimeoutMs: 45_000,
    })
    expect(s).not.toHaveProperty('retiredSetting')
    expect(s.toolCallMs).toBe(MAX_TOOL_MS)
    expect(s.waitPollMs).toBe(DEFAULT_RUNTIME_SETTINGS.waitPollMs)
    expect(s.mcpCallTimeoutMs).toBe(45_000)
  })

  test('reads null / garbage as the defaults', () => {
    expect(resolveRuntimeSettings(null)).toEqual(DEFAULT_RUNTIME_SETTINGS)
    expect(resolveRuntimeSettings('x')).toEqual(DEFAULT_RUNTIME_SETTINGS)
  })

  test('keeps an explicit null only where the setting can be off', () => {
    const on = resolveRuntimeSettings({ providerRequestTimeoutMs: 600_000 })
    expect(on.providerRequestTimeoutMs).toBe(600_000)
    expect(
      resolveRuntimeSettings({ providerRequestTimeoutMs: null })
        .providerRequestTimeoutMs,
    ).toBeNull()
    expect(resolveRuntimeSettings({ toolCallMs: null }).toolCallMs).toBe(
      MAX_TOOL_MS,
    )
  })
})

test('runtimeSettingsOverrides keeps only what differs from the defaults', () => {
  expect(runtimeSettingsOverrides(DEFAULT_RUNTIME_SETTINGS)).toEqual({})
  expect(
    runtimeSettingsOverrides({ ...DEFAULT_RUNTIME_SETTINGS, waitPollMs: 10_000 }),
  ).toEqual({ waitPollMs: 10_000 })
})

describe('the patch schema', () => {
  test('accepts in-bounds partials and rejects unknown keys and bad bounds', () => {
    expect(wfRuntimeSettingsPatchSchema.safeParse({ toolCallMs: 60_000 }).success).toBe(true)
    expect(wfRuntimeSettingsPatchSchema.safeParse({ nope: 1 }).success).toBe(false)
    expect(wfRuntimeSettingsPatchSchema.safeParse({ toolCallMs: 1 }).success).toBe(false)
    expect(wfRuntimeSettingsPatchSchema.safeParse({ toolCallMs: null }).success).toBe(false)
    expect(
      wfRuntimeSettingsPatchSchema.safeParse({ providerRequestTimeoutMs: null }).success,
    ).toBe(true)
  })
})

describe('validateRuntimeSettings', () => {
  const errorKeys = (s: typeof DEFAULT_RUNTIME_SETTINGS) => {
    return validateRuntimeSettings(s)
      .filter((i) => i.level === 'error')
      .map((i) => i.key)
  }

  test('a round-trip longer than the AI node budget is an error', () => {
    // 30 min timeout − 3 min slack = 27 min of budget.
    const s = {
      ...DEFAULT_RUNTIME_SETTINGS,
      aiNodeTimeoutMs: 30 * 60_000,
      modelRoundTripMs: 28 * 60_000,
    }
    expect(errorKeys(s)).toEqual(['modelRoundTripMs'])
    expect(errorKeys({ ...s, modelRoundTripMs: 27 * 60_000 })).toEqual([])
  })

  test('a production request timeout at or over the node budget is an error', () => {
    expect(
      errorKeys({ ...DEFAULT_RUNTIME_SETTINGS, providerRequestTimeoutMs: 17 * 60_000 }),
    ).toEqual(['providerRequestTimeoutMs'])
    expect(
      errorKeys({ ...DEFAULT_RUNTIME_SETTINGS, providerRequestTimeoutMs: 10 * 60_000 }),
    ).toEqual([])
  })

  test('an eval node timeout over the eval waiter is an error', () => {
    expect(
      errorKeys({ ...DEFAULT_RUNTIME_SETTINGS, evalNodeTimeoutMs: 20 * 60_000 }),
    ).toEqual(['evalNodeTimeoutMs'])
  })

  test('outside the suggested range is a warning, not an error', () => {
    const issues = validateRuntimeSettings({
      ...DEFAULT_RUNTIME_SETTINGS,
      waitPollMs: 1000,
    })
    expect(issues).toEqual([
      { key: 'waitPollMs', level: 'warning', message: 'Below the suggested range.' },
    ])
  })
})

describe('settings reach the budget and timeouts', () => {
  const s = {
    ...DEFAULT_RUNTIME_SETTINGS,
    aiNodeTimeoutMs: 30 * 60_000,
    nodeTimeoutMs: 2 * 60_000,
    stepSlackMs: 60_000,
    modelRoundTripMs: 10 * 60_000,
    toolCallMs: 3 * 60_000,
    modelMaxRetries: 0,
  }

  test('the kind default comes from the settings; a node’s own timeout still wins', () => {
    expect(resolveNodeTimeoutMs({ kind: 'agent' }, undefined, s)).toBe(30 * 60_000)
    expect(resolveNodeTimeoutMs({ kind: 'tool' }, undefined, s)).toBe(2 * 60_000)
    expect(
      resolveNodeTimeoutMs({ kind: 'agent', execution: { timeoutMs: 90_000 } }, undefined, s),
    ).toBe(90_000)
    // A run-scoped override still only tightens.
    expect(resolveNodeTimeoutMs({ kind: 'agent' }, { timeoutMs: 60_000 }, s)).toBe(60_000)
  })

  test('the model budget takes slack, round-trip, tool and retries from the settings', () => {
    expect(modelBudgetFor(30 * 60_000, s)).toEqual({
      totalMs: 29 * 60_000,
      stepMs: 10 * 60_000,
      toolMs: 3 * 60_000,
      maxRetries: 0,
    })
  })
})

describe('providerRequestTimeoutFor', () => {
  const settings = {
    ...DEFAULT_RUNTIME_SETTINGS,
    providerRequestTimeoutEvalMs: 240_000,
    providerRequestTimeoutMs: 600_000,
  }

  test('evals and simulated runs get the eval value', () => {
    expect(providerRequestTimeoutFor({ settings, triggerKind: 'eval' })).toBe(240_000)
    expect(providerRequestTimeoutFor({ settings, simulate: true, triggerKind: 'chat' })).toBe(240_000)
  })

  test('production gets its own value, or none when off', () => {
    expect(providerRequestTimeoutFor({ settings, triggerKind: 'chat' })).toBe(600_000)
    expect(providerRequestTimeoutFor({ triggerKind: 'chat' })).toBeUndefined()
  })

  // A context without a snapshot (an old run, a judge built elsewhere) keeps
  // the behaviour from before settings: 90 s for evals, nothing otherwise.
  test('falls back to the defaults without a snapshot', () => {
    expect(providerRequestTimeoutFor({ triggerKind: 'eval' })).toBe(90_000)
  })
})
