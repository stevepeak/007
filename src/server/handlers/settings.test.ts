import type { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_RUNTIME_SETTINGS } from '../../engine/settings'
import type { WfDb } from '../../storage/client'
import { getRuntimeSettings, listChanges } from '../../storage/data'
import { migratedSqlite, wrapSqlite } from '../../storage/db-test-helpers'

import { testHandlerCtx } from './handler-test-helpers'
import { buildSettingsHandlers } from './settings'
import { BadRequestError } from './shared'

// Mirrors `schema-settings.ts`. Created here because the migration is
// generated separately; once it exists the migrated database already has it.
function ensureSettingsTable(sqlite: Database): void {
  sqlite.run(
    'CREATE TABLE IF NOT EXISTS wf_setting (key text PRIMARY KEY NOT NULL, value text NOT NULL, updated_at integer NOT NULL, updated_by_user_id text)',
  )
}

describe('runtime settings handlers', () => {
  let db: WfDb
  const h = buildSettingsHandlers()
  beforeEach(() => {
    const sqlite = migratedSqlite()
    ensureSettingsTable(sqlite)
    db = wrapSqlite(sqlite)
  })

  test('reads the defaults when nothing was saved', async () => {
    const dto = await h.getRuntimeSettings(testHandlerCtx(db, {}))
    expect(dto.settings).toEqual(DEFAULT_RUNTIME_SETTINGS)
    expect(dto.overrides).toEqual({})
    expect(dto.updatedAt).toBeNull()
  })

  test('saves a change, stores only overrides, and records it', async () => {
    const res = await h.updateRuntimeSettings(
      testHandlerCtx(db, { values: { aiNodeTimeoutMs: 30 * 60_000 } }),
    )
    expect(res.dryRun).toBe(false)
    expect(res.changed).toEqual(['aiNodeTimeoutMs'])
    expect(res.overrides).toEqual({ aiNodeTimeoutMs: 30 * 60_000 })

    const stored = await getRuntimeSettings(db)
    expect(stored.settings.aiNodeTimeoutMs).toBe(30 * 60_000)
    expect(stored.updatedByUserId).toBe('tester')

    const changes = await listChanges(db, { entityKind: 'setting' })
    expect(changes).toHaveLength(1)
    expect(changes[0]?.fields).toEqual(['AI node timeout'])
  })

  test('reset puts a key back to its default', async () => {
    await h.updateRuntimeSettings(
      testHandlerCtx(db, { values: { waitPollMs: 10_000 } }),
    )
    const res = await h.updateRuntimeSettings(
      testHandlerCtx(db, { reset: ['waitPollMs'] }),
    )
    expect(res.changed).toEqual(['waitPollMs'])
    expect(res.overrides).toEqual({})
  })

  test('a dry run reports without saving', async () => {
    const res = await h.updateRuntimeSettings(
      testHandlerCtx(db, { values: { waitPollMs: 1000 }, dryRun: true }),
    )
    expect(res.dryRun).toBe(true)
    expect(res.issues.map((i) => i.key)).toContain('waitPollMs')
    expect((await getRuntimeSettings(db)).overrides).toEqual({})
  })

  test('a cross-field error is rejected and nothing is saved', async () => {
    await expect(
      h.updateRuntimeSettings(
        testHandlerCtx(db, { values: { modelRoundTripMs: 30 * 60_000 } }),
      ),
    ).rejects.toBeInstanceOf(BadRequestError)
    expect((await getRuntimeSettings(db)).overrides).toEqual({})
  })
})

// A database that hasn't had the settings migration yet must still start runs.
test('reading settings without the table returns the defaults', async () => {
  const db = wrapSqlite(migratedSqlite())
  const stored = await getRuntimeSettings(db)
  expect(stored.settings).toEqual(DEFAULT_RUNTIME_SETTINGS)
})
