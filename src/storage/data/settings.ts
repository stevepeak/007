import { eq } from 'drizzle-orm'

import { resolveKeyPools, type WfKeyPools } from '../../engine/key-pools'
import {
  resolveRuntimeSettings,
  runtimeSettingsOverrides,
  type WfRuntimeSettings,
  type WfRuntimeSettingsPatch,
} from '../../engine/settings'
import type { WfDb } from '../client'
import { wfSetting } from '../schema'

// Data-access for workspace settings. Pure functions over `WfDb`; the host
// gatekeeps who may write.

export const RUNTIME_SETTINGS_KEY = 'runtime'

export type StoredRuntimeSettings = {
  /** Fully resolved: stored overrides over the code defaults. */
  settings: WfRuntimeSettings
  /** Only the keys that differ from the code defaults. */
  overrides: WfRuntimeSettingsPatch
  updatedAt: Date | null
  updatedByUserId: string | null
}

// A database that hasn't had the settings migration applied yet must still
// start runs — with the code defaults, which is today's behaviour — rather than
// fail every run on a missing table.
function isMissingTable(err: unknown): boolean {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : ''
  const msg = err instanceof Error ? `${err.message} ${cause}` : String(err)
  return /no such table:?\s*wf_setting/i.test(msg)
}

export async function getRuntimeSettings(
  db: WfDb,
): Promise<StoredRuntimeSettings> {
  let row: typeof wfSetting.$inferSelect | undefined
  try {
    const rows = await db
      .select()
      .from(wfSetting)
      .where(eq(wfSetting.key, RUNTIME_SETTINGS_KEY))
      .limit(1)
    row = rows[0]
  } catch (err) {
    if (!isMissingTable(err)) throw err
  }
  const settings = resolveRuntimeSettings(row?.value)
  return {
    settings,
    overrides: runtimeSettingsOverrides(settings),
    updatedAt: row?.updatedAt ?? null,
    updatedByUserId: row?.updatedByUserId ?? null,
  }
}

/** The resolved settings a new run snapshots. */
export async function loadRuntimeSettings(db: WfDb): Promise<WfRuntimeSettings> {
  return (await getRuntimeSettings(db)).settings
}

/**
 * Replace the stored settings with `settings`, keeping only the values that
 * differ from the code defaults. The caller validates first.
 */
export async function saveRuntimeSettings(
  db: WfDb,
  args: { settings: WfRuntimeSettings; userId: string | null },
): Promise<StoredRuntimeSettings> {
  const overrides = runtimeSettingsOverrides(args.settings)
  const updatedAt = new Date()
  await db
    .insert(wfSetting)
    .values({
      key: RUNTIME_SETTINGS_KEY,
      value: overrides,
      updatedAt,
      updatedByUserId: args.userId,
    })
    .onConflictDoUpdate({
      target: wfSetting.key,
      set: { value: overrides, updatedAt, updatedByUserId: args.userId },
    })
  return {
    settings: args.settings,
    overrides,
    updatedAt,
    updatedByUserId: args.userId,
  }
}

// ── API key pools (`./engine/key-pools`) ─────────────────────────────────────

export const KEY_POOLS_SETTINGS_KEY = 'keyPools'

export type StoredKeyPools = {
  keyPools: WfKeyPools
  updatedAt: Date | null
  updatedByUserId: string | null
}

export async function getKeyPools(db: WfDb): Promise<StoredKeyPools> {
  let row: typeof wfSetting.$inferSelect | undefined
  try {
    const rows = await db
      .select()
      .from(wfSetting)
      .where(eq(wfSetting.key, KEY_POOLS_SETTINGS_KEY))
      .limit(1)
    row = rows[0]
  } catch (err) {
    if (!isMissingTable(err)) throw err
  }
  return {
    keyPools: resolveKeyPools(row?.value),
    updatedAt: row?.updatedAt ?? null,
    updatedByUserId: row?.updatedByUserId ?? null,
  }
}

/** The pools a new run snapshots. */
export async function loadKeyPools(db: WfDb): Promise<WfKeyPools> {
  return (await getKeyPools(db)).keyPools
}

/** Replace the stored pools. The caller validates first. */
export async function saveKeyPools(
  db: WfDb,
  args: { keyPools: WfKeyPools; userId: string | null },
): Promise<StoredKeyPools> {
  const updatedAt = new Date()
  await db
    .insert(wfSetting)
    .values({
      key: KEY_POOLS_SETTINGS_KEY,
      value: args.keyPools,
      updatedAt,
      updatedByUserId: args.userId,
    })
    .onConflictDoUpdate({
      target: wfSetting.key,
      set: { value: args.keyPools, updatedAt, updatedByUserId: args.userId },
    })
  return { keyPools: args.keyPools, updatedAt, updatedByUserId: args.userId }
}
