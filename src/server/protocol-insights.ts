// Wire DTOs for insights — recorded investigation requests. Pure types, no
// React / no Drizzle. The author is stamped server-side from the authenticated
// context, never taken from the input.

// One recorded insight. Timestamps are epoch millis.
export type WfInsightRow = {
  id: string
  prompt: string
  expectedOutput: string | null
  createdByUserId: string | null
  createdByLabel: string | null
  createdAt: number
  archivedAt: number | null
}

export type WfInsightCreateInput = {
  prompt: string
  expectedOutput?: string | null
}

export type WfInsightListInput = {
  /** `true` lists archived insights; otherwise active ones. */
  archived?: boolean
  /** Only the caller's own insights. */
  mine?: boolean
  search?: string
}
