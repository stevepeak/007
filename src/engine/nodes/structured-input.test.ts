import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, test } from 'bun:test'

import { agentInputVariables, agentConfigSchema } from '../agent-config-schema'
import { makeAgentConfig } from '../agent-test-helpers'
import type { AgentConfig, WfRunManifestEntry } from '../graph'
import { mockFinish, mockUsage } from '../model-test-helpers'
import type { RunNodeContext } from '../run-node'
import { createMemoryRunRecorder } from '../run-recorder'
import type { ToolRegistry } from '../tool-registry'

import type { JoinResult } from './spawn-manager'
import { structuredTurn } from './structured-input'
import { synthesizeDelegationTools } from './sub-agent'
import { spawnDescription, synthesizeTargets } from './sub-agent-tools'

// A structured agent: typed input fields from a JSON Schema, reaching the agent
// the same way from a workflow node and from a parent's `spawn_*` tool.

const SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'What to look for.' },
    limit: { type: 'integer', description: 'At most this many.' },
  },
  required: ['query'],
  additionalProperties: false,
}

function structured(over: Partial<AgentConfig> = {}): AgentConfig {
  return makeAgentConfig({
    inputKind: 'structured',
    inputSchema: SCHEMA,
    userPrompt: '',
    ...over,
  })
}

describe('structured agent config', () => {
  test('its fields are its input variables', () => {
    expect(agentInputVariables(structured())).toEqual(['query', 'limit'])
  })

  test('needs at least one field', () => {
    const r = agentConfigSchema.safeParse({
      modelId: 'm',
      prompt: 'p',
      inputKind: 'structured',
      inputSchema: { type: 'object', properties: {} },
    })
    expect(r.success).toBe(false)
  })

  test('needs no user message', () => {
    expect(() => structured()).not.toThrow()
  })
})

describe('structuredTurn', () => {
  test('is the input as JSON when there is no user message', () => {
    const turn = structuredTurn({
      config: structured(),
      input: { query: 'leases', limit: 3 },
      vars: {},
      label: 'A',
    })
    expect(JSON.parse(turn)).toEqual({ query: 'leases', limit: 3 })
  })

  test('renders the user message from the fields', () => {
    const turn = structuredTurn({
      config: structured({ userPrompt: 'Find ${query} (max ${limit})' }),
      input: { query: 'leases', limit: 3 },
      vars: {},
      label: 'A',
    })
    expect(turn).toBe('Find leases (max 3)')
  })

  test('parses text as JSON for a non-string field', () => {
    const turn = structuredTurn({
      config: structured(),
      input: { query: '42', limit: '3' },
      vars: {},
      label: 'A',
    })
    expect(JSON.parse(turn)).toEqual({ query: '42', limit: 3 })
  })

  test('rejects input that does not match the schema', () => {
    expect(() => {
      return structuredTurn({
        config: structured(),
        input: { limit: 3 },
        vars: {},
        label: 'A',
      })
    }).toThrow(/does not match its input schema/)
  })
})

describe('spawn tool for a structured target', () => {
  test('describes the target with its exposed description', () => {
    const [info] = synthesizeTargets(
      [{ kind: 'agent', id: 'lib', version: null }],
      () => ({
        displayName: 'Librarian',
        description: 'Finds documents. Returns ids only.',
      }),
    )
    expect(spawnDescription(info)).toContain(
      'Finds documents. Returns ids only.',
    )
  })

  test('takes the target schema, validates it, and renders the turn', async () => {
    const seen: string[] = []
    const getModel = () => {
      return new MockLanguageModelV3({
        doGenerate: async (options) => {
          const user = (
            options.prompt as Array<{ role: string; content: unknown }>
          ).find((m) => m.role === 'user')
          seen.push(JSON.stringify(user?.content))
          return {
            content: [{ type: 'text' as const, text: 'done' }],
            finishReason: mockFinish('stop'),
            usage: mockUsage(1, 1),
            warnings: [],
          }
        },
      })
    }
    const entry: WfRunManifestEntry = {
      kind: 'agent',
      id: 'lib',
      pinnedVersion: null,
      versionId: 'lib-v1',
      versionNumber: 1,
      name: 'Librarian',
      config: structured({
        userPrompt: 'Find ${query}',
        exposedDescription: 'Finds documents.',
      }),
    }
    const ctx: RunNodeContext<unknown> = {
      getModel,
      toolRegistry: new Map() as ToolRegistry<unknown>,
      referenceKinds: [],
      toolDeps: {},
      nodeOutputs: new Map(),
      manifest: [entry],
      promptVariables: {},
      subStepRecorder: createMemoryRunRecorder(),
    }
    const subAgents = {
      targets: [{ kind: 'agent' as const, id: 'lib', version: null }],
      maxConcurrent: 1,
      maxSpawns: 5,
      allowStopSignal: true,
    }
    const tools = synthesizeDelegationTools(subAgents, {
      ctx,
      primaryNodeId: 'p',
      streamReasoning: false,
      streamToolCalls: false,
    })
    const spawn = tools.spawn_librarian as unknown as {
      description: string
      inputSchema: { validate?: (v: unknown) => Promise<{ success: boolean }> }
      execute: (a: unknown, o: unknown) => Promise<unknown>
    }

    expect(spawn.description).toContain('Finds documents.')
    const schema = (await import('ai')).asSchema(
      spawn.inputSchema as Parameters<typeof import('ai').asSchema>[0],
    )
    expect(await schema.jsonSchema).toMatchObject({
      properties: { query: { description: 'What to look for.' } },
    })
    expect((await schema.validate?.({ limit: 2 }))?.success).toBe(false)

    await spawn.execute({ query: 'leases' }, { toolCallId: 'c', messages: [] })
    const join = (await (
      tools.await_subagents as unknown as {
        execute: (a: unknown, o: unknown) => Promise<JoinResult>
      }
    ).execute({}, { toolCallId: 'c', messages: [] }))
    expect(join.completed[0]?.output).toEqual({ text: 'done' })
    expect(seen[0]).toContain('Find leases')
  })
})
