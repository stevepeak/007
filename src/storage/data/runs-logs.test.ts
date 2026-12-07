import { beforeEach, describe, expect, test } from 'bun:test'

import type { WfDb } from '../client'
import { freshDb } from '../db-test-helpers'
import { wfSchema } from '../schema'

import {
  appendRunLog,
  countNodeBodyLogs,
  createLiveLogWriter,
  getRunLogs,
  getRunProgressFeed,
  replaceNodeLogs,
  upsertNodeLogs,
  type WfRunLogRow,
} from './runs-logs'

const RUN = 'run-1'
const NODE = 'node-a'

function entry(
  level: string,
  message: string,
  ts: number,
  meta: unknown = null,
): WfRunLogRow {
  return {
    nodeId: NODE,
    nodeKind: 'agent',
    sequence: 1,
    level,
    message,
    meta,
    ts,
  }
}

// Emit a node's feed the way the per-node sink does: one `run:` ATTEMPT, whose
// ordinals start at however many body rows the node has already written (0 on a
// first attempt, N on a retry — so the attempts don't overwrite each other).
async function attempt(db: WfDb, entries: WfRunLogRow[]): Promise<void> {
  let ordinal = await countNodeBodyLogs(db, { runId: RUN, nodeId: NODE })
  for (const e of entries) {
    await appendRunLog(db, {
      runId: RUN,
      nodeId: NODE,
      ordinal: ordinal++,
      entry: e,
    })
  }
}

describe('createLiveLogWriter', () => {
  test('a synchronous burst lands as one statement, in order', async () => {
    const db = freshDb()
    let inserts = 0
    const counted = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'insert') inserts++
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    const writer = createLiveLogWriter(counted)
    const burst = ['thinking', 'progress', 'turn 2/3'].map((message, i) => {
      return writer.append({
        runId: RUN,
        nodeId: NODE,
        ordinal: i,
        entry: entry('info', message, 10 + i),
      })
    })
    await Promise.all(burst)
    expect(inserts).toBe(1)

    // A later append starts a fresh batch rather than being lost.
    await writer.append({
      runId: RUN,
      nodeId: NODE,
      ordinal: 3,
      entry: entry('info', 'done', 20),
    })
    expect(inserts).toBe(2)
    const { rows } = await getRunLogs(db, RUN)
    expect(rows.map((r) => r.message)).toEqual([
      'thinking',
      'progress',
      'turn 2/3',
      'done',
    ])
  })
})

describe('createLiveLogWriter with a window', () => {
  function counting(db: WfDb): { db: WfDb; inserts: () => number } {
    let n = 0
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'insert') n++
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    return { db: proxied, inserts: () => n }
  }

  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

  test('lines spread across ticks within the window share one statement', async () => {
    // The Sentry N+1: parallel tool calls each log "finished in …" as they
    // resolve, milliseconds apart — separate microtasks, so the default window
    // wrote one statement per line.
    const db = freshDb()
    const c = counting(db)
    const writer = createLiveLogWriter(c.db, { windowMs: 50 })
    const appends: Promise<void>[] = []
    for (let i = 0; i < 5; i++) {
      appends.push(
        writer.append({
          runId: RUN,
          nodeId: NODE,
          ordinal: i,
          entry: entry('tool', `search ${i} finished`, 10 + i),
        }),
      )
      await tick(2)
    }
    await Promise.all(appends)
    expect(c.inserts()).toBe(1)
    const { rows } = await getRunLogs(db, RUN)
    expect(rows).toHaveLength(5)
  })

  test('flush writes a held batch now instead of waiting out the window', async () => {
    const db = freshDb()
    const c = counting(db)
    const writer = createLiveLogWriter(c.db, { windowMs: 60_000 })
    void writer.append({
      runId: RUN,
      nodeId: NODE,
      ordinal: 0,
      entry: entry('info', 'held', 10),
    })
    expect(c.inserts()).toBe(0)
    await writer.flush()
    expect(c.inserts()).toBe(1)
    const { rows } = await getRunLogs(db, RUN)
    expect(rows.map((r) => r.message)).toEqual(['held'])
    // Nothing pending: a second flush is a no-op, not an empty insert.
    await writer.flush()
    expect(c.inserts()).toBe(1)
  })
})

describe('live run-log appends', () => {
  let db: WfDb

  beforeEach(() => {
    db = freshDb()
  })

  test('an appended entry is readable before the node finishes', async () => {
    await attempt(db, [entry('info', '→ model', 10)])

    const { rows: logs } = await getRunLogs(db, RUN)
    expect(logs.map((l) => l.message)).toEqual(['→ model'])
  })

  test('a retry keeps the abandoned attempt instead of overwriting it', async () => {
    // Attempt 1 gets killed (e.g. the step timeout) partway through…
    await attempt(db, [
      entry('info', '→ model', 10),
      entry('tool', 'Called search', 20),
    ])
    // …and the whole closure runs again. Its rows must land alongside, not on
    // top of, attempt 1's — that record is the only evidence of what the node
    // was doing when it died.
    await attempt(db, [
      entry('warn', '⟲ Restarting Chat Bot', 30),
      entry('info', '→ model', 40),
    ])

    const { rows: logs } = await getRunLogs(db, RUN)
    expect(logs.map((l) => l.message)).toEqual([
      '→ model',
      'Called search',
      '⟲ Restarting Chat Bot',
      '→ model',
    ])
  })

  test('countNodeBodyLogs ignores the node-start bookend', async () => {
    // The `enter:` step writes node-start before the body ever runs; a first
    // attempt must still see a base of 0 (and so report itself as no retry).
    await replaceNodeLogs(db, {
      runId: RUN,
      nodeId: NODE,
      entries: [entry('node-start', '▶ Chat Bot', 5)],
    })
    expect(await countNodeBodyLogs(db, { runId: RUN, nodeId: NODE })).toBe(0)

    await attempt(db, [entry('info', '→ model', 10)])
    expect(await countNodeBodyLogs(db, { runId: RUN, nodeId: NODE })).toBe(1)
  })

  // How a SELF-STEPPING node's feed is written — an iteration, or a durable
  // workflow call. Its lines are emitted from the orchestrator body, which is
  // not journaled, so the same pass happens again on every replay of the
  // instance. Position-keyed slots are what make that harmless.
  async function selfSteppingPass(
    db: WfDb,
    body: WfRunLogRow[],
    settle?: { start: WfRunLogRow; end: WfRunLogRow },
  ): Promise<void> {
    await upsertNodeLogs(db, {
      runId: RUN,
      nodeId: NODE,
      rows: [
        ...(settle ? [{ ordinal: 'start', entry: settle.start }] : []),
        ...body.map((entry, i) => ({ ordinal: i, entry })),
        ...(settle ? [{ ordinal: 'end', entry: settle.end }] : []),
      ],
    })
  }

  test('a self-stepping node replaying its feed rewrites it in place', async () => {
    const body = [
      entry('progress', 'Reading each recipe — 2 in total.', 10),
      entry('progress', 'Processing item 1 of 2', 20),
      entry('progress', 'Processing item 2 of 2', 30),
    ]
    const settle = {
      start: entry('node-start', '▶ Process each recipe', 5),
      end: entry('node-end', '✓ Process each recipe', 40),
    }
    // Live, as the loop runs…
    await selfSteppingPass(db, body)
    // …then the `record:` step settles the same slots…
    await selfSteppingPass(db, body, settle)
    // …and a later replay of the instance emits the whole body a second time,
    // long after the node settled. Without position keying this is where a
    // second copy of the loop's narration appears in the feed.
    await selfSteppingPass(db, body)

    const { rows: logs } = await getRunLogs(db, RUN)
    expect(logs.map((l) => l.message)).toEqual([
      '▶ Process each recipe',
      'Reading each recipe — 2 in total.',
      'Processing item 1 of 2',
      'Processing item 2 of 2',
      '✓ Process each recipe',
    ])
  })

  test('a feed wider than one insert chunk upserts whole, and replays in place', async () => {
    // 25 lines spans three chunks; the rows are written in batches, not one
    // statement per line, and a replay must still land on the same slots.
    const body = Array.from({ length: 25 }, (_, i) => {
      return entry('progress', `Processing item ${i + 1} of 25`, 10 + i)
    })
    await selfSteppingPass(db, body)
    await selfSteppingPass(
      db,
      body.map((e) => ({ ...e, message: `${e.message} ✓` })),
    )

    const { rows: logs } = await getRunLogs(db, RUN)
    expect(logs).toHaveLength(25)
    expect(logs[0]?.message).toBe('Processing item 1 of 25 ✓')
    expect(logs[24]?.message).toBe('Processing item 25 of 25 ✓')
  })

  test('the terminal rewrite supersedes whatever the live path wrote', async () => {
    await attempt(db, [
      entry('info', '→ model', 10),
      entry('tool', 'Called search', 20),
    ])
    // `record:` — the authoritative feed for the settled node.
    await replaceNodeLogs(db, {
      runId: RUN,
      nodeId: NODE,
      entries: [
        entry('node-start', '▶ Chat Bot', 5),
        entry('info', '→ model', 10),
        entry('tool', 'Called search', 20),
        entry('node-end', '✓ Chat Bot', 30),
      ],
    })

    const { rows: logs } = await getRunLogs(db, RUN)
    expect(logs.map((l) => l.message)).toEqual([
      '▶ Chat Bot',
      '→ model',
      'Called search',
      '✓ Chat Bot',
    ])
  })

  test('live progress lines reach the user-facing feed mid-run', async () => {
    await db.insert(wfSchema.wfRun).values({
      id: RUN,
      workflowVersionId: 'v1',
      triggerKind: 'chat_message',
      status: 'running',
      correlationId: 'org-1',
    })
    await attempt(db, [
      entry('info', '→ model', 10),
      entry('progress', 'Searching knowledge base', 20),
    ])

    const feed = await getRunProgressFeed(db, RUN)
    // Only the curated `progress` level surfaces — and it does so while the
    // run is still running, which is the whole point.
    expect(feed?.status).toBe('running')
    expect(feed?.lines).toEqual([
      { message: 'Searching knowledge base', variant: 'step' },
    ])
  })

  test("a line's variant comes from the agent's `meta.progress` tag", async () => {
    await db.insert(wfSchema.wfRun).values({
      id: RUN,
      workflowVersionId: 'v1',
      triggerKind: 'chat_message',
      status: 'running',
      correlationId: 'org-1',
    })
    await attempt(db, [
      entry('progress', 'Reading the case file', 10),
      entry('progress', 'Let me check the docket…', 20, {
        progress: 'reasoning',
      }),
      entry('progress', 'Searching documents', 30, {
        progress: 'tool',
        tool: 'search_documents',
      }),
    ])

    const feed = await getRunProgressFeed(db, RUN)
    // An untagged line stays a plain step, so pre-tag rows keep rendering.
    expect(feed?.lines).toEqual([
      { message: 'Reading the case file', variant: 'step' },
      { message: 'Let me check the docket…', variant: 'reasoning' },
      {
        message: 'Searching documents',
        variant: 'tool',
        tool: 'search_documents',
      },
    ])
  })
})

describe('getRunLogs read cap', () => {
  let db: WfDb

  beforeEach(() => {
    db = freshDb()
  })

  // Write `n` entries with strictly increasing `ts`, so "newest" is unambiguous.
  async function feedOf(n: number): Promise<void> {
    await replaceNodeLogs(db, {
      runId: RUN,
      nodeId: NODE,
      entries: Array.from({ length: n }, (_, i) => {
        return entry('info', `line ${i}`, i + 1)
      }),
    })
  }

  test('a feed within the cap comes back whole and untruncated', async () => {
    await feedOf(5)

    const { rows, truncated } = await getRunLogs(db, RUN, 5)

    expect(truncated).toBe(false)
    expect(rows.map((r) => r.message)).toEqual([
      'line 0',
      'line 1',
      'line 2',
      'line 3',
      'line 4',
    ])
  })

  test('an over-cap feed keeps the NEWEST entries, in emit order', async () => {
    await feedOf(10)

    const { rows, truncated } = await getRunLogs(db, RUN, 4)

    expect(truncated).toBe(true)
    // The tail, not the head — a live run's panel has to keep advancing rather
    // than freeze on the run's opening moments.
    expect(rows.map((r) => r.message)).toEqual([
      'line 6',
      'line 7',
      'line 8',
      'line 9',
    ])
    // Still oldest-first: every consumer renders the feed in emit order.
    expect(rows.map((r) => r.ts)).toEqual([7, 8, 9, 10])
  })

  test('exactly the cap does not report truncation', async () => {
    await feedOf(4)

    const { rows, truncated } = await getRunLogs(db, RUN, 4)

    // The read asks for cap+1 to detect overflow; landing exactly on the cap
    // must not be mistaken for it.
    expect(truncated).toBe(false)
    expect(rows).toHaveLength(4)
  })

  test('the cap is scoped to the run', async () => {
    await feedOf(3)
    await replaceNodeLogs(db, {
      runId: 'run-2',
      nodeId: NODE,
      entries: [entry('info', 'other run', 99)],
    })

    const { rows } = await getRunLogs(db, RUN, 10)

    expect(rows.map((r) => r.message)).toEqual(['line 0', 'line 1', 'line 2'])
  })
})
