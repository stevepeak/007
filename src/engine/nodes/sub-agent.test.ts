import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, test } from 'bun:test'

import { makeAgentConfig } from '../agent-test-helpers'
import {
  workflowGraphSchema,
  type AgentConfig,
  type SubAgentsConfig,
  type WfRunManifestEntry,
} from '../graph'
import { mockFinish, mockUsage } from '../model-test-helpers'
import type { RunNodeContext } from '../run-node'
import { createMemoryRunRecorder } from '../run-recorder'
import { createMemorySink } from '../stream-sink'
import type { ToolRegistry } from '../tool-registry'

import type { JoinResult } from './spawn-manager'
import { synthesizeDelegationTools } from './sub-agent'

// End-to-end delegation through the real engine wiring: the synthesized
// spawn/await tools resolve their targets from the run manifest, run each
// sub-agent inline via the shared generation core, record a child run-step under
// the primary node, and — the key affordance — short-circuit the join on a stop
// signal. We drive the tools directly (rather than scripting the primary's tool
// loop) so the test is deterministic; the sub-agents run through the genuine
// `runAgentGeneration` path against a mock model.

function baseConfig(over: Partial<AgentConfig>): AgentConfig {
  return makeAgentConfig({
    modelId: 'mock',
    prompt: 'PRIMARY orchestrator.',
    userPrompt: 'Go.',
    inputKind: 'task' as const,
    toolIds: [],
    maxTurns: 3,
    output: { kind: 'text' },
    subAgents: {
      targets: [],
      maxConcurrent: 4,
      maxSpawns: 10,
      allowStopSignal: true,
    },
    ...over,
  })
}

function agentEntry(
  id: string,
  name: string,
  config: AgentConfig,
): WfRunManifestEntry {
  return {
    kind: 'agent',
    id,
    pinnedVersion: null,
    versionId: `${id}-v1`,
    versionNumber: 1,
    name,
    config,
  }
}

// The primary whitelists two sub-agents; the join tool + spawn_* tools are keyed
// off these display names (→ spawn_researcher / spawn_critic).
const PRIMARY_SUBAGENTS: SubAgentsConfig = {
  targets: [
    { kind: 'agent', id: 'researcher', version: null },
    { kind: 'agent', id: 'critic', version: null },
  ],
  maxConcurrent: 2,
  maxSpawns: 10,
  allowStopSignal: true,
}

function systemMarker(options: unknown): string {
  const prompt = (
    options as { prompt?: Array<{ role: string; content: unknown }> }
  ).prompt
  const sys = prompt?.find((m) => m.role === 'system')
  return typeof sys?.content === 'string'
    ? sys.content
    : JSON.stringify(sys?.content ?? '')
}

function makeCtx(
  getModel: RunNodeContext<unknown>['getModel'],
  manifest: WfRunManifestEntry[],
) {
  const recorder = createMemoryRunRecorder()
  const ctx: RunNodeContext<unknown> = {
    getModel,
    toolRegistry: new Map() as ToolRegistry<unknown>,
    referenceKinds: [],
    toolDeps: {},
    nodeOutputs: new Map(),
    manifest,
    promptVariables: {},
    subStepRecorder: recorder,
  }
  return { ctx, recorder }
}

// Invoke a synthesized tool's execute the way the AI SDK would.
async function call(tool: unknown, args: unknown): Promise<unknown> {
  const execute = (tool as { execute: (a: unknown, o: unknown) => unknown })
    .execute
  return execute(args, { toolCallId: 'call', messages: [] })
}

describe('sub-agent delegation — end to end', () => {
  test('join collects every sub-agent result and records child steps', async () => {
    const manifest = [
      agentEntry('p', 'Primary', baseConfig({ subAgents: PRIMARY_SUBAGENTS })),
      agentEntry(
        'researcher',
        'Researcher',
        baseConfig({ prompt: 'RESEARCH the topic.' }),
      ),
      agentEntry('critic', 'Critic', baseConfig({ prompt: 'CRITIC review.' })),
    ]
    // One model instance per getModel call; branch on the system prompt marker.
    const getModel = () => {
      return new MockLanguageModelV3({
        doGenerate: async (options) => {
          const m = systemMarker(options)
          const text = m.includes('RESEARCH') ? 'finding 42' : 'looks fine'
          return {
            content: [{ type: 'text' as const, text }],
            finishReason: mockFinish('stop'),
            usage: mockUsage(1, 1),
            warnings: [],
          }
        },
      })
    }
    const { ctx, recorder } = makeCtx(getModel, manifest)
    const tools = synthesizeDelegationTools(PRIMARY_SUBAGENTS, {
      ctx,
      primaryNodeId: 'p',
      streamReasoning: false,
      streamToolCalls: false,
    })

    await call(tools.spawn_researcher, { message: 'research topic' })
    await call(tools.spawn_critic, { message: 'critique it' })
    const res = (await call(tools.await_subagents, {})) as JoinResult

    expect(res.stopped).toBe(false)
    expect(res.pending).toHaveLength(0)
    const outs = res.completed.map((c) => c.output)
    expect(outs).toContainEqual({ text: 'finding 42' })
    expect(outs).toContainEqual({ text: 'looks fine' })

    // Each sub-agent recorded a child step scoped to the primary node.
    const children = recorder.steps.filter((s) => s.parentNodeId === 'p')
    expect(children).toHaveLength(2)
    expect(children.every((s) => s.nodeKind === 'agent')).toBe(true)
    expect(children.map((s) => s.itemIndex).sort()).toEqual([0, 1])
  })

  test('a sub-agent stop signal short-circuits the join', async () => {
    // The critic is an object-output agent that returns the reserved `__stop`
    // field; the researcher hangs forever, so it stays pending when the join
    // short-circuits.
    const criticOutput = {
      kind: 'object' as const,
      source: '',
      schema: {
        type: 'object',
        properties: {
          __stop: { type: 'boolean' },
          reason: { type: 'string' },
        },
        required: ['__stop', 'reason'],
        additionalProperties: false,
      },
    }
    const manifest = [
      agentEntry('p', 'Primary', baseConfig({ subAgents: PRIMARY_SUBAGENTS })),
      agentEntry(
        'researcher',
        'Researcher',
        baseConfig({ prompt: 'RESEARCH forever.' }),
      ),
      agentEntry(
        'critic',
        'Critic',
        baseConfig({ prompt: 'CRITIC decisively.', output: criticOutput }),
      ),
    ]
    const getModel = () => {
      return new MockLanguageModelV3({
        doGenerate: async (options) => {
          const m = systemMarker(options)
          if (m.includes('RESEARCH')) {
            // Never resolves → this sub-agent stays running.
            return await new Promise(() => {})
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ __stop: true, reason: 'critical' }),
              },
            ],
            finishReason: mockFinish('stop'),
            usage: mockUsage(1, 1),
            warnings: [],
          }
        },
      })
    }
    const { ctx, recorder } = makeCtx(getModel, manifest)
    const tools = synthesizeDelegationTools(PRIMARY_SUBAGENTS, {
      ctx,
      primaryNodeId: 'p',
      streamReasoning: false,
      streamToolCalls: false,
    })

    await call(tools.spawn_researcher, { message: 'dig' }) // spawn-0, hangs
    await call(tools.spawn_critic, { message: 'judge' }) // spawn-1, stops
    const res = (await call(tools.await_subagents, {})) as JoinResult

    expect(res.stopped).toBe(true)
    const critic = res.completed.find((c) => c.spawnId === 'spawn-1')
    expect(critic?.stopSignalled).toBe(true)
    expect(critic?.reason).toBe('critical')
    expect(res.pending.map((p) => p.spawnId)).toEqual(['spawn-0'])

    // Only the settled critic recorded a child step.
    const children = recorder.steps.filter((s) => s.parentNodeId === 'p')
    expect(children).toHaveLength(1)
    expect(children[0]?.itemIndex).toBe(1)
  })

  // A sub-agent has no node, so it has no `informUser` of its own. It must take
  // the PRIMARY node's choice — it used to read its own stored `exposeThinking`,
  // a field the editor never writes, which could stream raw model reasoning to an
  // end user whose workflow author had explicitly switched reasoning off.
  test.each([
    { streamReasoning: false, expected: [] as string[] },
    { streamReasoning: true, expected: ['weighing the angle'] },
  ])(
    'sub-agent inherits the primary node reasoning intent (%o)',
    async ({ streamReasoning, expected }) => {
      const manifest = [
        agentEntry(
          'p',
          'Primary',
          baseConfig({ subAgents: PRIMARY_SUBAGENTS }),
        ),
        agentEntry(
          'researcher',
          'Researcher',
          baseConfig({ prompt: 'RESEARCH thoroughly.' }),
        ),
        agentEntry('critic', 'Critic', baseConfig({ prompt: 'CRITIC.' })),
      ]
      const getModel = () => {
        return new MockLanguageModelV3({
          doGenerate: async () => ({
            content: [
              { type: 'reasoning' as const, text: 'weighing the angle' },
              { type: 'text' as const, text: 'done' },
            ],
            finishReason: mockFinish('stop'),
            usage: mockUsage(1, 1),
            warnings: [],
          }),
        })
      }
      const { ctx } = makeCtx(getModel, manifest)
      const sink = createMemorySink()
      ctx.sink = sink

      const tools = synthesizeDelegationTools(PRIMARY_SUBAGENTS, {
        ctx,
        primaryNodeId: 'p',
        streamReasoning,
        streamToolCalls: false,
      })
      await call(tools.spawn_researcher, { message: 'dig' })
      await call(tools.await_subagents, {})

      // `progress` is the only user-facing level.
      expect(
        sink.logs.filter((l) => l.level === 'progress').map((l) => l.message),
      ).toEqual([...expected])
      // The dev feed records reasoning either way — that's the whole point of
      // the split, and why the run viewer showed thinking with the toggle off.
      expect(sink.logs.filter((l) => l.level === 'thinking')).toHaveLength(1)
    },
  )
})

describe('sub-agent delegation — workflow targets', () => {
  // An eval of a draft agent sets `agentOverride` for the agent under test. A
  // workflow it delegates to must run its own agents, not the draft: a
  // conversation draft applied to an inner task agent fails it for lack of a
  // bound conversation.
  test('the eval agentOverride does not reach agents inside the delegated workflow', async () => {
    const childGraph = workflowGraphSchema.parse({
      version: 1,
      nodes: [
        {
          id: 'ct',
          kind: 'trigger',
          label: 'Start',
          position: { x: 0, y: 0 },
          config: { triggerKind: 'manual' },
        },
        {
          id: 'reader',
          kind: 'agent',
          label: 'Reader',
          position: { x: 200, y: 0 },
          config: { agentId: 'reader' },
        },
        {
          id: 'co',
          kind: 'output',
          label: 'Out',
          position: { x: 400, y: 0 },
          config: { source: { kind: 'ref', nodeId: 'reader', path: '' } },
        },
      ],
      edges: [
        { id: 'e1', source: 'ct', target: 'reader', condition: null },
        { id: 'e2', source: 'reader', target: 'co', condition: null },
      ],
    })
    const subAgents: SubAgentsConfig = {
      targets: [{ kind: 'workflow', id: 'child', version: null }],
      maxConcurrent: 1,
      maxSpawns: 1,
      allowStopSignal: false,
    }
    const manifest: WfRunManifestEntry[] = [
      agentEntry('p', 'Primary', baseConfig({ subAgents })),
      agentEntry('reader', 'Reader', baseConfig({ prompt: 'READER task.' })),
      {
        kind: 'workflow',
        id: 'child',
        versionId: 'child-v1',
        versionNumber: 1,
        name: 'Child',
        graph: childGraph,
      },
    ]
    const getModel = () => { return new MockLanguageModelV3({
        doGenerate: async (options) => ({
          content: [
            {
              type: 'text' as const,
              text: systemMarker(options).includes('READER')
                ? 'read it'
                : 'draft ran',
            },
          ],
          finishReason: mockFinish('stop'),
          usage: mockUsage(1, 1),
          warnings: [],
        }),
      }) }
    const { ctx } = makeCtx(getModel, manifest)
    ctx.agentOverride = {
      config: baseConfig({
        prompt: 'DRAFT conversation agent.',
        inputKind: 'conversation',
        subAgents,
      }),
    }

    const tools = synthesizeDelegationTools(subAgents, {
      ctx,
      primaryNodeId: 'p',
      streamReasoning: false,
      streamToolCalls: false,
    })
    await call(tools.spawn_child, { input: { q: 'law' } })
    const res = (await call(tools.await_subagents, {})) as JoinResult

    expect(res.completed.map((c) => [c.status, c.error])).toEqual([
      ['completed', undefined],
    ])
    expect(res.completed[0]?.output).toEqual({ text: 'read it' })
  })
})
