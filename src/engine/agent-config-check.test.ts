import { describe, expect, test } from 'bun:test'

import { checkAgentConfig } from './agent-config-check'
import { makeAgentConfig } from './agent-test-helpers'

const MODELS = [{ id: 'mock', label: 'Mock' }]

function check(args: { toolIds: string[]; functionToolIds?: string[] }) {
  return checkAgentConfig({
    kind: 'generation',
    config: makeAgentConfig({ modelId: 'mock', toolIds: args.toolIds }),
    models: MODELS,
    decisionModels: [],
    toolIds: new Set(['lookup', 'read_brief']),
    functionToolIds: new Set(args.functionToolIds ?? []),
    matrix: true,
  })
}

describe('checkAgentConfig — tools', () => {
  test('an AI tool passes', () => {
    expect(check({ toolIds: ['lookup'] })).toEqual([])
  })

  // A function tool is in the catalog, so it isn't "unknown" — but an agent
  // can't run it, and finding out mid-run fails the whole node.
  test('a function tool is refused, by name', () => {
    const issues = check({
      toolIds: ['lookup', 'read_brief'],
      functionToolIds: ['read_brief'],
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain('only a Tool node can run: read_brief')
  })
})
