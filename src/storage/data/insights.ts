import { and, desc, eq, isNotNull, isNull, like, or, type SQL } from 'drizzle-orm'

import type { WfDb } from '../client'
import { wfInsight } from '../schema'

// Data-access for insights — recorded investigation requests. Pure functions
// over `WfDb`; the host gatekeeps the route and supplies the author identity.

export type InsightRecord = typeof wfInsight.$inferSelect

export type CreateInsightInput = {
  prompt: string
  expectedOutput?: string | null
  createdByUserId?: string | null
  createdByLabel?: string | null
}

export type ListInsightsFilters = {
  /** `true` lists only archived insights; otherwise only active ones. */
  archived?: boolean
  /** Restrict to one author's insights. */
  createdByUserId?: string
  search?: string
}

// A request log read by people, not a feed — this bounds the payload, not use.
const LIST_LIMIT = 500

export async function createInsight(
  db: WfDb,
  input: CreateInsightInput,
): Promise<InsightRecord> {
  const rows = await db
    .insert(wfInsight)
    .values({
      prompt: input.prompt,
      expectedOutput: input.expectedOutput ?? null,
      createdByUserId: input.createdByUserId ?? null,
      createdByLabel: input.createdByLabel ?? null,
    })
    .returning()
  return rows[0]
}

/** Newest-first insights matching the filters. */
export async function listInsights(
  db: WfDb,
  filters: ListInsightsFilters = {},
): Promise<InsightRecord[]> {
  const conds: SQL[] = [
    filters.archived
      ? isNotNull(wfInsight.archivedAt)
      : isNull(wfInsight.archivedAt),
  ]
  if (filters.createdByUserId) {
    conds.push(eq(wfInsight.createdByUserId, filters.createdByUserId))
  }
  if (filters.search) {
    const pattern = `%${filters.search}%`
    const match = or(
      like(wfInsight.prompt, pattern),
      like(wfInsight.expectedOutput, pattern),
    )
    if (match) conds.push(match)
  }
  return await db
    .select()
    .from(wfInsight)
    .where(and(...conds))
    .orderBy(desc(wfInsight.createdAt), desc(wfInsight.id))
    .limit(LIST_LIMIT)
}

/** Archive or restore an insight. Returns null when the id is unknown. */
export async function setInsightArchived(
  db: WfDb,
  input: { id: string; archived: boolean },
): Promise<InsightRecord | null> {
  const rows = await db
    .update(wfInsight)
    .set({ archivedAt: input.archived ? new Date() : null })
    .where(eq(wfInsight.id, input.id))
    .returning()
  return rows[0] ?? null
}
