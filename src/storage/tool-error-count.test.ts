import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'

import { applyMigrations } from './db-test-helpers'
import { stepColumnsFromMeta } from './run-recorder'

// `wf_run_step.tool_error_count` has two writers: the recorder for every step
// from now on, and migration 0048's backfill for every step before it. The
// backfill writes only rows that mention an error and leaves the rest NULL, so
// the two must agree once NULL is read as 0 — which is how the rollup sums it.

const BEFORE_COLUMN = '0047'

function call(over: { toolName?: string; error?: string; output?: unknown }) {
  return {
    toolCallId: 'c',
    toolName: over.toolName ?? 't',
    input: {},
    output: over.output ?? null,
    ...(over.error != null ? { error: over.error } : {}),
  }
}

const META_SHAPES: Array<{ name: string; meta: unknown }> = [
  {
    name: 'two failed calls across two turns, one success',
    meta: {
      steps: [
        { stepNumber: 0, toolCalls: [call({ error: 'timeout' }), call({ output: 1 })] },
        { stepNumber: 1, toolCalls: [call({ error: '{"status":"error"}' })] },
      ],
      totalUsage: {},
    },
  },
  {
    name: 'a tool that RETURNED an error object (not a failure)',
    meta: {
      steps: [{ stepNumber: 0, toolCalls: [call({ output: { error: 'no' } })] }],
      totalUsage: {},
    },
  },
  {
    name: 'an agent step with no tool calls',
    meta: { steps: [{ stepNumber: 0, toolCalls: [] }], totalUsage: {} },
  },
  { name: 'a non-agent step', meta: { toolId: 'x' } },
]

function backfilled(args: { meta: unknown; nodeKind: string }) {
  const sqlite = new Database(':memory:')
  applyMigrations({ sqlite, through: BEFORE_COLUMN })
  sqlite
    .prepare(
      `INSERT INTO wf_run_step (id, run_id, node_id, node_kind, sequence, status, meta)
       VALUES ('s', 'r', 'n', ?, 1, 'completed', ?)`,
    )
    .run(args.nodeKind, JSON.stringify(args.meta))
  applyMigrations({ sqlite, after: BEFORE_COLUMN })
  return sqlite
}

describe('the backfill and the recorder count tool errors identically', () => {
  test.each(META_SHAPES)('$name', ({ meta }) => {
    const nodeKind =
      Array.isArray((meta as { steps?: unknown }).steps) ? 'agent' : 'tool'
    const row = backfilled({ meta, nodeKind })
      .prepare(`SELECT tool_error_count AS n FROM wf_run_step`)
      .get() as { n: number | null }
    expect(row.n ?? 0).toBe(stepColumnsFromMeta({ meta }).toolErrorCount ?? 0)
  })

  test('counts each failed call', () => {
    expect(stepColumnsFromMeta({ meta: META_SHAPES[0].meta }).toolErrorCount).toBe(2)
    expect(stepColumnsFromMeta({ meta: { toolId: 'x' } }).toolErrorCount).toBeNull()
  })
})
