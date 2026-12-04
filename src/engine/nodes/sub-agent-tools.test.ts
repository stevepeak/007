import { describe, expect, test } from 'bun:test'
import type { z } from 'zod'

import type { SubAgentTarget } from '../graph'

import {
  spawnInputSchema,
  synthesizeTargets,
  type TargetDisplay,
} from './sub-agent-tools'

// The pure synthesis layer: deterministic, collision-free tool names and the
// per-target input schema shape. Shared by the runtime and the editor preview.

function agent (id: string, extra: Partial<SubAgentTarget> = {}): SubAgentTarget {
  return {
  kind: 'agent',
  id,
  version: null,
  ...extra,
}
}

describe('synthesizeTargets — naming', () => {
  test('derives spawn_<slug> from the display name', () => {
    const [info] = synthesizeTargets([agent('a')], () => ({
      displayName: 'Web Research!',
    }))
    expect(info.toolName).toBe('spawn_web_research')
  })

  test('honors an explicit toolName override verbatim', () => {
    const [info] = synthesizeTargets([agent('a', { toolName: 'do_research' })], () => ({
      displayName: 'Anything',
    }))
    expect(info.toolName).toBe('do_research')
  })

  test('disambiguates colliding names deterministically', () => {
    const display = (): TargetDisplay => ({ displayName: 'Research' })
    const names = synthesizeTargets([agent('a'), agent('b')], display).map(
      (i) => i.toolName,
    )
    expect(names).toEqual(['spawn_research', 'spawn_research_2'])
  })

  // A tool name is what the model calls, and saved transcripts name it, so the
  // slug of a display name is frozen. No accent folding and no length cap.
  test('pinned slugs', () => {
    const pinned: [string, string][] = [
      ['Café', 'spawn_caf'],
      ['Crème Brûlée!', 'spawn_cr_me_br_l_e'],
      ['🚀 Launch 🚀', 'spawn_launch'],
      ['🚀', 'spawn_target'],
      ['Hello, World!', 'spawn_hello_world'],
      ['--leading and trailing--', 'spawn_leading_and_trailing'],
      ['__under__', 'spawn_under'],
      ['', 'spawn_target'],
      ['   ', 'spawn_target'],
      ['123 go', 'spawn_123_go'],
      ['2fast', 'spawn_2fast'],
      ['ÀÉÎÕÜ', 'spawn_target'],
      ['ﬁle ²', 'spawn_le'],
      ['İstanbul', 'spawn_i_stanbul'],
      ['Straße', 'spawn_stra_e'],
      ['MiXeD_Case-Name', 'spawn_mixed_case_name'],
      ['tab\tnew\nline', 'spawn_tab_new_line'],
      ['a'.repeat(39) + ' b', `spawn_${'a'.repeat(39)}_b`],
      ['x'.repeat(62) + '-yz', `spawn_${'x'.repeat(62)}_yz`],
      ['word '.repeat(20), `spawn_${'word_'.repeat(19)}word`],
    ]
    for (const [displayName, toolName] of pinned) {
      const [info] = synthesizeTargets([agent('a')], () => ({ displayName }))
      expect(info.toolName).toBe(toolName)
    }
  })
})

describe('spawnInputSchema', () => {
  test('agent target: message + one optional field per prompt variable', () => {
    const [info] = synthesizeTargets([agent('a')], () => ({
      displayName: 'Researcher',
      promptVariables: ['topic', 'depth'],
    }))
    const schema = spawnInputSchema(info) as z.ZodType
    expect(schema.safeParse({ message: 'go', topic: 't' }).success).toBe(true)
    // `message` is required.
    expect(schema.safeParse({ topic: 't' }).success).toBe(false)
    // Prompt vars are optional.
    expect(schema.safeParse({ message: 'go' }).success).toBe(true)
  })

  test('workflow target: a free-form input', () => {
    const wf: SubAgentTarget = { kind: 'workflow', id: 'w', version: null }
    const [info] = synthesizeTargets([wf], () => ({ displayName: 'Pipeline' }))
    const schema = spawnInputSchema(info) as z.ZodType
    expect(schema.safeParse({ input: { any: 'thing' } }).success).toBe(true)
  })
})
