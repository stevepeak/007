import { sql } from 'drizzle-orm'

import type { WfDb } from './client'

/**
 * Probe that the SDK's `wf_*` tables exist in the bound D1, throwing a clear,
 * actionable error if they don't. The failure mode this prevents is silent: an
 * unmigrated D1 surfaces as empty editor lists or an opaque "no such table"
 * from deep inside a query — easy to mistake for an app bug rather than a
 * missing migration.
 *
 * Call it once at startup (or once per process, memoized) in **dev** — it runs
 * a single trivial query, so it's cheap, but there's no need to run it per
 * request. In production the migrations are applied by the deploy pipeline, so
 * you can skip it there.
 *
 * ```ts
 * if (isDev) await assertWfSchema(db) // throws → "run `wrangler d1 migrations apply`"
 * ```
 */
export async function assertWfSchema(db: WfDb): Promise<void> {
  try {
    await db.run(sql`select 1 from wf_workflow limit 1`)
    // Probe an eval table too, so a DB migrated before the evals migration
    // (0006) surfaces the same actionable error rather than a late failure.
    await db.run(sql`select 1 from wf_eval_set limit 1`)
    // Probe the model catalog table, so a DB migrated before the models
    // migration surfaces the same actionable error.
    await db.run(sql`select 1 from wf_model limit 1`)
    // Probe the feedback table, so a DB migrated before the feedback migration
    // (0019) surfaces the same actionable error.
    await db.run(sql`select 1 from wf_feedback limit 1`)
    // Probe the change log, so a DB migrated before 0026 surfaces the same
    // actionable error rather than failing on the first edit anyone makes.
    await db.run(sql`select 1 from wf_change limit 1`)
    // Probe the connector catalog, so a DB migrated before 0030 surfaces the
    // same actionable error rather than an empty Connectors page.
    await db.run(sql`select 1 from wf_connector_tool limit 1`)
    // Probe the insights table, so an unmigrated DB names the missing
    // migration instead of failing the first time someone records one.
    await db.run(sql`select 1 from wf_insight limit 1`)
    // Probe a COLUMN, not just a table: an unmigrated 0028 has a perfectly
    // valid wf_run and would surface only as a permanently empty children list
    // under every parent run — a wrong answer, not an error.
    await db.run(sql`select parent_run_id from wf_run limit 1`)
  } catch (err) {
    throw new Error(
      "@stevepeak/007: the bound D1 database is missing wf_* tables or columns. " +
        "Apply the SDK migrations before serving — e.g. `wrangler d1 migrations " +
        "apply <db> --local --persist-to <shared-state>` (see guide §3). " +
        `Underlying error: ${(err as Error).message}`,
    )
  }
}
