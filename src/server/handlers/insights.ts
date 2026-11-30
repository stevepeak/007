import {
  createInsight,
  listInsights,
  setInsightArchived,
  type InsightRecord,
} from '../../storage/data'
import type { WfInsightRow } from '../protocol'

import { NotFoundError, toEpoch, type WfHandlers } from './shared'

function rowToDto(r: InsightRecord): WfInsightRow {
  return {
    id: r.id,
    prompt: r.prompt,
    expectedOutput: r.expectedOutput,
    createdByUserId: r.createdByUserId,
    createdByLabel: r.createdByLabel,
    createdAt: toEpoch(r.createdAt) ?? 0,
    archivedAt: toEpoch(r.archivedAt),
  }
}

export function buildInsightHandlers(): Pick<
  WfHandlers,
  'createInsight' | 'listInsights' | 'setInsightArchived'
> {
  return {
    // The author comes from the authenticated context, never the input.
    createInsight: async (c) => {
      const row = await createInsight(c.db, {
        prompt: c.params.prompt.trim(),
        expectedOutput: c.params.expectedOutput?.trim() || null,
        createdByUserId: c.ctx.userId ?? null,
        createdByLabel: c.ctx.userLabel ?? null,
      })
      return rowToDto(row)
    },

    listInsights: async (c) => {
      // "Mine" with no authenticated user matches nothing rather than everything.
      if (c.params.mine && !c.ctx.userId) return []
      const rows = await listInsights(c.db, {
        archived: c.params.archived,
        createdByUserId: c.params.mine ? c.ctx.userId : undefined,
        search: c.params.search?.trim() || undefined,
      })
      return rows.map(rowToDto)
    },

    setInsightArchived: async (c) => {
      const row = await setInsightArchived(c.db, c.params)
      if (!row) throw new NotFoundError('Insight not found')
      return { ok: true as const }
    },
  }
}
