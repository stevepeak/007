import { generateText, jsonSchema, stepCountIs, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, test } from 'bun:test'

import { mockFinish, mockUsage } from '../model-test-helpers'

import { toWireToolName, withWireToolNames } from './agent-tool-wire-names'

describe('toWireToolName', () => {
  test('leaves a wire-safe id alone', () => {
    expect(toWireToolName('web_search')).toBe('web_search')
  })

  test('replaces the namespace separator', () => {
    expect(toWireToolName('mcp:acme:searchLaws')).toBe('mcp__acme__searchLaws')
  })

  test('keeps a long id within 64 chars and distinct', () => {
    const a = toWireToolName(`mcp:acme:${'x'.repeat(80)}a`)
    const b = toWireToolName(`mcp:acme:${'x'.repeat(80)}b`)
    expect(a.length).toBeLessThanOrEqual(64)
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[\w-]+$/)
  })
})

describe('withWireToolNames', () => {
  test('sends wire-safe names and runs the tool under its real id', async () => {
    const sentTools: string[][] = []
    const sentToolCalls: string[] = []
    let turn = 0
    const model = new MockLanguageModelV3({
      doGenerate: async (params) => {
        sentTools.push((params.tools ?? []).map((t) => t.name))
        for (const m of params.prompt) {
          if (!Array.isArray(m.content)) continue
          for (const part of m.content) {
            if ('toolName' in part) sentToolCalls.push(part.toolName)
          }
        }
        turn++
        if (turn === 1) {
          return {
            content: [
              {
                type: 'tool-call' as const,
                toolCallId: 'c1',
                toolName: 'mcp__acme__search',
                input: '{}',
              },
            ],
            finishReason: mockFinish('tool-calls'),
            usage: mockUsage(),
            warnings: [],
          }
        }
        return {
          content: [{ type: 'text' as const, text: 'done' }],
          finishReason: mockFinish('stop'),
          usage: mockUsage(),
          warnings: [],
        }
      },
    })

    const called: string[] = []
    const result = await generateText({
      model: withWireToolNames(model),
      prompt: 'go',
      stopWhen: stepCountIs(2),
      tools: {
        'mcp:acme:search': tool({
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: () => {
            called.push('mcp:acme:search')
            return Promise.resolve('ok')
          },
        }),
      },
    })

    expect(sentTools[0]).toEqual(['mcp__acme__search'])
    expect(called).toEqual(['mcp:acme:search'])
    expect(result.steps[0]?.toolCalls[0]?.toolName).toBe('mcp:acme:search')
    // The second turn's transcript repeats the call and its result, by wire name.
    expect(sentToolCalls).toEqual(['mcp__acme__search', 'mcp__acme__search'])
    expect(result.text).toBe('done')
  })
})
