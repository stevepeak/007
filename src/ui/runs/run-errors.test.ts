import { describe, expect, test } from 'bun:test'

import type { WfRunStepDTO } from '../../server/protocol'

import { collectRunErrors } from './run-errors'

function step(over: Partial<WfRunStepDTO>): WfRunStepDTO {
  return {
    cursor: 0,
    nodeId: 'n',
    nodeKind: 'agent',
    parentNodeId: null,
    itemIndex: null,
    sequence: 0,
    status: 'completed',
    input: {},
    output: {},
    branchResult: null,
    meta: {},
    error: null,
    startedAt: null,
    finishedAt: null,
    costUsd: null,
    ...over,
  }
}

describe('collectRunErrors', () => {
  test('lists failed tool calls inside completed agent steps and failed steps, in step order', () => {
    const rows = collectRunErrors({
      steps: [
        step({ cursor: 2, nodeId: 'b', status: 'failed', error: 'boom' }),
        step({
          cursor: 1,
          nodeId: 'a',
          meta: {
            steps: [
              {
                stepNumber: 0,
                toolCalls: [
                  { toolCallId: '1', toolName: 'ok', input: {}, output: 1 },
                  {
                    toolCallId: '2',
                    toolName: 'search',
                    input: {},
                    output: null,
                    error: 'timeout',
                  },
                ],
              },
            ],
            totalUsage: { inputTokens: 0, outputTokens: 0 },
          },
        }),
        step({ cursor: 3, nodeId: 'c' }),
      ],
    })
    expect(rows.map((r) => [r.nodeId, r.kind, r.toolName, r.message])).toEqual([
      ['a', 'tool', 'search', 'timeout'],
      ['b', 'step', undefined, 'boom'],
    ])
  })
})
