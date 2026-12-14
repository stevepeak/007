import { tool, type UIMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'

import { mockFinish, mockUsage } from '../model-test-helpers'
import type { RunLogEntry } from '../stream-sink'

import { runAgentGeneration } from './agent-generation'

// `maxToolFailures`: every tool failure reaches the model as the call's result,
// and once one tool has failed the limit it stops executing — later calls fail
// fast with a message telling the model to report what it couldn't check.

const MESSAGES: UIMessage[] = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Go.' }] },
]

/** Calls `lookup` on each of the first `toolTurns` turns, then answers. Keeps
 * every prompt it was sent so a test can read what the model saw. */
function persistentCaller(args: { toolTurns: number }) {
  let call = 0
  const prompts: unknown[] = []
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      call++
      prompts.push(options.prompt)
      const callTool = call <= args.toolTurns
      return {
        content: callTool
          ? [
              {
                type: 'tool-call' as const,
                toolCallId: `c${call}`,
                toolName: 'lookup',
                input: JSON.stringify({ q: 'x' }),
              },
            ]
          : [{ type: 'text' as const, text: 'Could not verify: lookup failed.' }],
        finishReason: mockFinish(callTool ? 'tool-calls' : 'stop'),
        usage: mockUsage(10, 5),
        warnings: [],
      }
    },
  })
  return { model, prompts }
}

function failingLookup() {
  let executions = 0
  return {
    executions: () => executions,
    tools: {
      lookup: tool({
        description: 'Looks something up.',
        inputSchema: z.object({ q: z.string() }),
        execute: async (): Promise<{ hit: string }> => {
          executions++
          throw new Error('upstream down')
        },
      }),
    },
  }
}

describe('maxToolFailures', () => {
  test('a tool is switched off after failing the limit, and the model is told', async () => {
    const { model, prompts } = persistentCaller({ toolTurns: 3 })
    const lookup = failingLookup()
    const entries: RunLogEntry[] = []
    const result = await runAgentGeneration({
      model,
      modelId: 'mock',
      output: { kind: 'text' },
      maxTurns: 5,
      maxToolFailures: 2,
      streamReasoning: false,
      streamToolCalls: false,
      systemPrompt: 'Research.',
      messages: MESSAGES,
      tools: lookup.tools,
      sink: { log: (e) => void entries.push(e) },
    })

    // Two real failures, then a third call that never executed.
    expect(lookup.executions()).toBe(2)
    const errors = result.meta.steps.flatMap((s) => { return s.toolCalls.map((tc) => tc.error) },
    )
    expect(errors).toHaveLength(3)
    expect(errors[0]).toBe('upstream down')
    expect(errors[1]).toContain('upstream down')
    expect(errors[1]).toContain('is now disabled')
    expect(errors[2]).toContain('is now disabled')
    expect(result.meta.disabledTools).toEqual(['lookup'])
    expect(
      entries.some((e) => e.level === 'warn' && e.message.includes('disabled')),
    ).toBe(true)

    // The model received each failure as the call's result.
    expect(JSON.stringify(prompts[1])).toContain('upstream down')
    expect(JSON.stringify(prompts[3])).toContain('Do not call it again')
  })

  test('below the limit, failures pass through unchanged and nothing is disabled', async () => {
    const { model } = persistentCaller({ toolTurns: 1 })
    const lookup = failingLookup()
    const result = await runAgentGeneration({
      model,
      modelId: 'mock',
      output: { kind: 'text' },
      maxTurns: 5,
      maxToolFailures: 2,
      streamReasoning: false,
      streamToolCalls: false,
      systemPrompt: 'Research.',
      messages: MESSAGES,
      tools: lookup.tools,
    })
    expect(lookup.executions()).toBe(1)
    expect(result.meta.steps[0].toolCalls[0].error).toBe('upstream down')
    expect(result.meta.disabledTools).toBeUndefined()
  })
})
