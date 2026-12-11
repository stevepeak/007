import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// Workspace-wide settings, one row per settings document: `runtime` (timeouts,
// budgets, retries — see `engine/settings`) and `keyPools` (API key pools —
// see `engine/key-pools`, which stores the whole document, not overrides).
//
// `value` holds only the OVERRIDES — keys whose value differs from the code
// default — so a default changed in code still reaches every setting nobody
// has touched. Readers resolve it with `resolveRuntimeSettings`, which drops
// any key it doesn't recognise or can't validate, so old and new shapes both
// read safely and no backfill is ever needed.
export const wfSetting = sqliteTable('wf_setting', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  /** Opaque host user id of whoever saved it last; null for system writes. */
  updatedByUserId: text('updated_by_user_id'),
})
