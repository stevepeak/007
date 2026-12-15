import { tool, type ModelMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'

import { agentConfigSchema, BUILTIN_COMPACTOR_ID } from '../agent-config-schema'
import { makeAgentConfig } from '../agent-test-helpers'
import { BUILTIN_COMPACTOR_PROMPT } from '../builtin-compactor'
import type { AgentCompaction, AgentNode, WfRunManifestEntry } from '../graph'
import { mockFinish, mockUsage } from '../model-test-helpers'
import type { ToolRegistry } from '../tool-registry'

import { executeAgentNode } from './agent'
import {
  estimateTokens,
  splitForCompaction,
} from './agent-generation-compaction'

// Compaction replaces the older part of a long conversation with a summary once
// it fills `atPercent` of the window, so the agent keeps working instead of
// being made to answer early by the context guard. What matters: it fires at the
// threshold, the summary REPLACES the older messages for every later turn (the
// AI SDK keeps what `prepareStep` returned), the newest turn survives intact,
// and a failed compaction never fails the agent.

const WINDOW = 100_000

type Prompt = Array<{ role: string; content: unknown }>

function promptText(prompt: Prompt): string {
  return JSON.stringify(prompt)
}

function isCompactorCall(prompt: Prompt): boolean {
  const system = prompt.find((m) => m.role === 'system')
  return system?.content === CUSTOM_PROMPT ||
    system?.content === BUILTIN_COMPACTOR_PROMPT
}

const CUSTOM_PROMPT = 'Summarize for a lawyerless test.'

/**
 * An agent that calls a tool every turn, its conversation growing by 30k tokens
 * a turn until it is compacted, then 5k a turn. The same mock answers the
 * compactor's call, which is how the built-in runs on the agent's own model.
 */
function researcher(args: { compactorFails?: boolean } = {}) {
  const agentPrompts: Prompt[] = []
  const compactorPrompts: Prompt[] = []
  let agentCalls = 0
  let compacted = false
  const model = new MockLanguageModelV3({
    doGenerate: async (opts) => {
      const prompt = opts.prompt as Prompt
      if (isCompactorCall(prompt)) {
        compactorPrompts.push(prompt)
        if (args.compactorFails) throw new Error('compactor down')
        compacted = true
        return {
          content: [{ type: 'text' as const, text: 'SUMMARY OF EARLIER WORK' }],
          finishReason: mockFinish('stop'),
          usage: mockUsage(700, 70),
          warnings: [],
        }
      }
      agentPrompts.push(prompt)
      agentCalls++
      const denied =
        (opts as { toolChoice?: { type?: string } }).toolChoice?.type === 'none'
      return {
        content: denied
          ? [{ type: 'text' as const, text: 'Final answer.' }]
          : [
              {
                type: 'tool-call' as const,
                toolCallId: `c${agentCalls}`,
                toolName: 'lookup',
                input: JSON.stringify({ q: `query ${agentCalls}` }),
              },
            ],
        finishReason: denied ? mockFinish('stop') : mockFinish('tool-calls'),
        usage: mockUsage(compacted ? 5_000 : 30_000 * agentCalls, 10),
        warnings: [],
      }
    },
  })
  return { model, agentPrompts, compactorPrompts }
}

const REGISTRY: ToolRegistry<unknown> = new Map([
  [
    'lookup',
    {
      id: 'lookup',
      kind: 'ai-tool' as const,
      name: 'Lookup',
      description: 'Looks something up.',
      build: () => { return tool({
          description: 'Looks something up.',
          inputSchema: z.object({ q: z.string() }),
          execute: async ({ q }) => ({ hit: `result for ${q}` }),
        }) },
    },
  ],
])

const NODE: AgentNode = {
  id: 'agent',
  kind: 'agent',
  label: 'Researcher',
  position: { x: 0, y: 0 },
  informUser: { mode: 'off' },
  config: { agentId: 'bot', version: null, inputs: {} },
}

function manifest(
  compaction: AgentCompaction,
  extra: WfRunManifestEntry[] = [],
): WfRunManifestEntry[] {
  return [
    {
      kind: 'agent',
      id: 'bot',
      pinnedVersion: null,
      versionId: 'v1',
      versionNumber: 1,
      name: 'Researcher',
      contextLength: WINDOW,
      config: makeAgentConfig({
        modelId: 'mock',
        prompt: 'Research, then answer.',
        userPrompt: 'ORIGINAL TASK',
        inputKind: 'task' as const,
        toolIds: ['lookup'],
        maxTurns: 5,
        output: { kind: 'text' },
        compaction,
      }),
    },
    ...extra,
  ]
}

function run(
  model: MockLanguageModelV3,
  entries: WfRunManifestEntry[],
  getModel?: (id: string) => MockLanguageModelV3,
) {
  return executeAgentNode<unknown>({
    node: NODE,
    getModel: (id) => getModel?.(id) ?? model,
    toolRegistry: REGISTRY,
    toolDeps: {},
    promptVariables: {},
    nodeOutputs: new Map(),
    manifest: entries,
  })
}

const AUTO_60: AgentCompaction = { mode: 'auto', atPercent: 60, agent: null }

describe('agent node — thread compaction', () => {
  test('compacts at the threshold and keeps the summary for every later turn', async () => {
    const { model, agentPrompts, compactorPrompts } = researcher()
    const result = await run(model, manifest(AUTO_60))

    expect((result.output as { text: string }).text).toBe('Final answer.')
    // Turn 2 reports 60k of 100k: turn 3 compacts first.
    expect(compactorPrompts).toHaveLength(1)
    const compactorInput = promptText(compactorPrompts[0] ?? [])
    expect(compactorInput).toContain('ORIGINAL TASK')
    expect(compactorInput).toContain('Research, then answer.')

    // Turns 3, 4 and 5 all run on the summary — the SDK kept what
    // `prepareStep` returned — and never see the original task again.
    for (const prompt of agentPrompts.slice(2)) {
      const text = promptText(prompt)
      expect(text).toContain('SUMMARY OF EARLIER WORK')
      expect(text).not.toContain('ORIGINAL TASK')
    }
    // The newest turn survived intact: turn 2's call and its result.
    expect(promptText(agentPrompts[2] ?? [])).toContain('result for query 2')

    const [record] = result.meta.compactions ?? []
    expect(record).toMatchObject({
      stepNumber: 2,
      beforeTokens: 60_000,
      estimated: false,
      compactorId: BUILTIN_COMPACTOR_ID,
      summary: 'SUMMARY OF EARLIER WORK',
      usage: { inputTokens: 700, outputTokens: 70 },
    })
    // The compactor's tokens are spend like any turn.
    expect(result.meta.totalUsage.inputTokens).toBeGreaterThan(700)
    expect(result.meta.stoppedOnContextLimit).toBeUndefined()
  })

  test('off — no compactor call, and the context guard stops the agent', async () => {
    const { model, compactorPrompts } = researcher()
    const result = await run(
      model,
      manifest({ mode: 'off', atPercent: 60, agent: null }),
    )

    expect(compactorPrompts).toHaveLength(0)
    expect(result.meta.compactions).toBeUndefined()
    expect(result.meta.stoppedOnContextLimit).toBe(true)
  })

  test('a failed compaction is recorded and the agent carries on', async () => {
    const { model, compactorPrompts } = researcher({ compactorFails: true })
    const result = await run(model, manifest(AUTO_60))

    expect((result.output as { text: string }).text).toBe('Final answer.')
    // Capped: a failing compactor isn't retried on every turn.
    expect(compactorPrompts.length).toBeLessThanOrEqual(2)
    expect(result.meta.compactions?.[0]?.error).toContain('compactor down')
    expect(result.meta.compactions?.[0]?.summary).toBeUndefined()
  })

  test('a custom compactor runs its own prompt on its own model', async () => {
    const { model, compactorPrompts } = researcher()
    const customModels: string[] = []
    const compactorEntry: WfRunManifestEntry = {
      kind: 'agent',
      id: 'squeezer',
      pinnedVersion: null,
      versionId: 'sv3',
      versionNumber: 3,
      name: 'Squeezer',
      config: makeAgentConfig({
        modelId: 'cheap',
        prompt: CUSTOM_PROMPT,
        inputKind: 'conversation' as const,
        output: { kind: 'text' },
      }),
    }
    const result = await run(
      model,
      manifest(
        { mode: 'auto', atPercent: 60, agent: { id: 'squeezer', version: null } },
        [compactorEntry],
      ),
      (id) => {
        customModels.push(id)
        return model
      },
    )

    expect(customModels).toContain('cheap')
    expect(compactorPrompts).toHaveLength(1)
    expect(result.meta.compactions?.[0]).toMatchObject({
      compactorId: 'squeezer',
      compactorName: 'Squeezer',
      compactorVersion: 3,
      model: 'cheap',
    })
  })
})

describe('splitForCompaction', () => {
  const user = (text: string): ModelMessage => ({ role: 'user', content: text })
  const call = (id: string): ModelMessage => ({
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: id, toolName: 't', input: {} }],
  })
  const result = (id: string): ModelMessage => ({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: 't',
        output: { type: 'json', value: {} },
      },
    ],
  })

  test('keeps the last call together with its results', () => {
    const split = splitForCompaction([
      user('task'),
      call('a'),
      result('a'),
      call('b'),
      result('b'),
    ])
    expect(split?.head).toHaveLength(3)
    expect(split?.tail.map((m) => m.role)).toEqual(['assistant', 'tool'])
  })

  test('keeps the newest user message of a chat thread', () => {
    const split = splitForCompaction([user('one'), user('two'), user('three')])
    expect(split?.tail).toEqual([user('three')])
  })

  test('nothing to summarize before the last turn', () => {
    expect(splitForCompaction([user('only')])).toBeNull()
    expect(splitForCompaction([call('a'), result('a')])).toBeNull()
  })

  test('estimates four characters a token', () => {
    expect(
      estimateTokens({ systemPrompt: 'abcd', messages: [user('efgh')] }),
    ).toBe(2)
  })
})

describe('compaction setting', () => {
  const base = makeAgentConfig({ modelId: 'm', prompt: 'p', userPrompt: 'u' })

  test('an agent saved before compaction existed parses with it off', () => {
    const { compaction: _, ...legacy } = base
    expect(agentConfigSchema.parse(legacy).compaction).toEqual({
      mode: 'off',
      atPercent: 60,
      agent: null,
    })
  })

  test('the threshold must leave room for the answer reserve', () => {
    const parsed = agentConfigSchema.safeParse({
      ...base,
      answerReservePercent: 20,
      compaction: { mode: 'auto', atPercent: 85, agent: null },
    })
    expect(parsed.success).toBe(false)
  })
})
