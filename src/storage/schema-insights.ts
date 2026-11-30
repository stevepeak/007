import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createdAt } from './schema-common'

// A question someone wants an agent to investigate and write up. Today an
// insight is ONLY the recorded request — nothing executes it — so the table
// holds the words and who asked. Collecting them first is how we learn what the
// investigating agent needs (data access, a notepad, a sandbox) before building it.
//
// The author is an opaque host user id plus a display snapshot captured at
// write time, mirroring `wf_feedback`: the SDK never joins host tables.
export const wfInsight = sqliteTable(
  'wf_insight',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** The goal, in the asker's own words. */
    prompt: text('prompt').notNull(),
    /** Optional: what a useful answer would look like (a table, a yes/no, …). */
    expectedOutput: text('expected_output'),
    createdByUserId: text('created_by_user_id'),
    createdByLabel: text('created_by_label'),
    createdAt: createdAt(),
    /** Set = hidden from the default list. Archiving never deletes the request. */
    archivedAt: integer('archived_at', { mode: 'timestamp' }),
  },
  (t) => [index('wf_insight_created_idx').on(t.createdAt)],
)
