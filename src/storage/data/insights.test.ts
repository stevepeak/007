import { beforeEach, describe, expect, test } from 'bun:test'

import type { WfDb } from '../client'
import { freshDb } from '../db-test-helpers'

import { createInsight, listInsights, setInsightArchived } from './insights'

let db: WfDb

beforeEach(() => {
  db = freshDb()
})

describe('insights', () => {
  test('create stores the request and its author snapshot', async () => {
    const row = await createInsight(db, {
      prompt: 'Why did the intake workflow get slower?',
      expectedOutput: 'The node and the publish that caused it.',
      createdByUserId: 'user-a',
      createdByLabel: 'Ada',
    })
    expect(row.prompt).toBe('Why did the intake workflow get slower?')
    expect(row.createdByLabel).toBe('Ada')
    expect(row.archivedAt).toBeNull()
  })

  test('list filters by author and search, and hides archived rows', async () => {
    const a = await createInsight(db, {
      prompt: 'Cost per run doubled',
      createdByUserId: 'user-a',
    })
    await createInsight(db, {
      prompt: 'Thumbs-down patterns',
      createdByUserId: 'user-b',
    })

    expect(await listInsights(db)).toHaveLength(2)
    const mine = await listInsights(db, { createdByUserId: 'user-a' })
    expect(mine.map((r) => r.id)).toEqual([a.id])
    const found = await listInsights(db, { search: 'thumbs' })
    expect(found.map((r) => r.prompt)).toEqual(['Thumbs-down patterns'])

    await setInsightArchived(db, { id: a.id, archived: true })
    expect((await listInsights(db)).map((r) => r.createdByUserId)).toEqual([
      'user-b',
    ])
    const archived = await listInsights(db, { archived: true })
    expect(archived.map((r) => r.id)).toEqual([a.id])

    await setInsightArchived(db, { id: a.id, archived: false })
    expect(await listInsights(db)).toHaveLength(2)
  })

  test('archiving an unknown id returns null', async () => {
    expect(
      await setInsightArchived(db, { id: 'nope', archived: true }),
    ).toBeNull()
  })
})
