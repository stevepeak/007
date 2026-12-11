import { z } from 'zod'

// API key pools: which provider credentials serve a run's model calls.
//
// The SDK never holds a key. The host owns its credentials (Worker secrets) and
// names each with a LABEL (`listCredentials`); a pool is a named list of those
// labels. A pool with several labels spreads one budget-limited upstream over
// several keys: the host picks a key per request (rotating through them, say).
//
// Which pool a model call uses, first match wins:
//   1. an explicit pick for this run (an eval launch, the agent playground);
//   2. the calling agent's `keyPoolId`;
//   3. the workflow's (its trigger node's `keyPoolId`);
//   4. the workspace default pool.
// An id that names no pool (deleted since it was set) is skipped, so a run
// falls through to the next choice instead of failing. With no pool at all the
// host uses its own default credential, which is how a workspace that never
// configured pools behaves.
//
// Pools are a workspace setting (`wf_setting` key `keyPools`), snapshotted once
// per run like the runtime settings, so a save never changes a run in flight.

/** Pool ids are slugs so a spec can name the same pool in every environment. */
export const KEY_POOL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

export const keyPoolIdSchema = z
  .string()
  .regex(
    KEY_POOL_ID_PATTERN,
    'A pool id is 1-40 lowercase letters, digits or dashes.',
  )

export const wfKeyPoolSchema = z.object({
  id: keyPoolIdSchema,
  name: z.string().trim().min(1).max(80),
  /** Host credential labels, in no particular order. */
  credentials: z.array(z.string().min(1)).min(1).max(32),
})
export type WfKeyPool = z.infer<typeof wfKeyPoolSchema>

export const wfKeyPoolsSchema = z
  .object({
    pools: z.array(wfKeyPoolSchema).max(64),
    /** The pool a call uses when nothing more specific names one. */
    defaultPoolId: keyPoolIdSchema.nullable(),
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>()
    for (const pool of value.pools) {
      if (ids.has(pool.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Two pools share the id "${pool.id}".`,
        })
      }
      ids.add(pool.id)
      if (new Set(pool.credentials).size !== pool.credentials.length) {
        ctx.addIssue({
          code: 'custom',
          message: `Pool "${pool.id}" lists a credential twice.`,
        })
      }
    }
    if (value.defaultPoolId != null && !ids.has(value.defaultPoolId)) {
      ctx.addIssue({
        code: 'custom',
        message: `The default pool "${value.defaultPoolId}" does not exist.`,
      })
    }
  })
export type WfKeyPools = z.infer<typeof wfKeyPoolsSchema>

export const EMPTY_KEY_POOLS: WfKeyPools = { pools: [], defaultPoolId: null }

/** The pool a model call resolved to, as the host's `getModel` receives it. */
export type ResolvedKeyPool = { id: string; credentials: string[] }

/** One credential the host can serve a request with. The secret never leaves
 * the host; `hint` is a masked tail (`••••a1b2`) for the editor. */
export type WfCredential = {
  label: string
  /** The `ModelProvider.id` this credential authenticates against. */
  providerId: string
  hint?: string
}

/**
 * Stored pools (any shape) read tolerantly: a value that no longer validates
 * reads as no pools rather than failing every run that snapshots it.
 */
export function resolveKeyPools(stored: unknown): WfKeyPools {
  const parsed = wfKeyPoolsSchema.safeParse(stored)
  return parsed.success ? parsed.data : EMPTY_KEY_POOLS
}

/**
 * The pool for one model call. `poolIds` is the precedence list, most specific
 * first (see the file comment); the default pool closes it.
 */
export function resolveKeyPool(args: {
  keyPools: WfKeyPools | undefined
  poolIds: (string | undefined)[]
}): ResolvedKeyPool | undefined {
  const pools = args.keyPools?.pools ?? []
  const candidates = [...args.poolIds, args.keyPools?.defaultPoolId ?? undefined]
  for (const id of candidates) {
    if (!id) continue
    const pool = pools.find((p) => p.id === id)
    if (pool) return { id: pool.id, credentials: [...pool.credentials] }
  }
  return undefined
}
