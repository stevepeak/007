import {
  describeConnectionOwner,
  WORKSPACE_CONNECTION_OWNER,
  type WfConnectionOwner,
} from '../engine/connection-owner'
import type { WfDb } from '../storage/client'
import { setConnectionStatus } from '../storage/data/connectors'

import { McpUnauthorizedError, type McpAuth } from './client'
import {
  isCredentialFresh,
  resolveAccessToken,
  type ResolvedCredential,
} from './oauth'

/**
 * Credentials already resolved in this run, keyed by connector id. An agent can
 * call one connector's tools many times per turn; without this every call
 * re-reads (and re-decrypts) the same connection row. Scope one per run and
 * owner — the key does not carry the owner.
 */
export type ConnectorCredentialCache = Map<string, ResolvedCredential>

/**
 * Talk to a connector's server with its stored credential, keeping the
 * connection's status honest in both directions — the one path a tool call and
 * a catalog refresh share.
 *
 * - No credential: `requireCredential` callers (a tool call) fail with an
 *   unauthorized error naming the connector; the others (a refresh — a server
 *   may expose its catalog unauthenticated) go ahead with no auth.
 * - A 401 with a credential: the token went bad mid-life (revoked upstream, or
 *   minted with the wrong scopes). The connection flips to `expired` so the
 *   connectors page offers Reconnect, instead of every call failing anonymously.
 * - Success with a credential: an `expired` connection the server honours again
 *   flips back to `connected`, or the page keeps offering Reconnect forever.
 *
 * With a `cache`, a still-fresh credential is reused instead of re-read; a 401
 * evicts it so the next call resolves (and possibly refreshes) again.
 */
export async function withConnectorAuth<T>(args: {
  db: WfDb
  connector: Parameters<typeof resolveAccessToken>[0]['connector']
  secret: string
  requireCredential: boolean
  /** Whose credential to use. Defaults to the workspace's. */
  owner?: WfConnectionOwner
  cache?: ConnectorCredentialCache
  run: (auth: McpAuth) => Promise<T>
}): Promise<T> {
  const { db, connector, cache } = args
  const owner = args.owner ?? WORKSPACE_CONNECTION_OWNER
  const cached = cache?.get(connector.id)
  const credential =
    cached && isCredentialFresh(cached)
      ? cached
      : await resolveAccessToken({
          db,
          connector,
          secret: args.secret,
          owner,
        })
  if (credential) cache?.set(connector.id, credential)
  else cache?.delete(connector.id)
  if (!credential && args.requireCredential) {
    throw new McpUnauthorizedError(
      `${connector.label} is not connected${describeConnectionOwner(owner)}. Connect it first.`,
    )
  }
  let result: T
  try {
    result = await args.run(
      credential
        ? { kind: 'bearer', token: credential.token }
        : { kind: 'none' },
    )
  } catch (err) {
    if (err instanceof McpUnauthorizedError && credential) {
      cache?.delete(connector.id)
      await setConnectionStatus(db, {
        connectionId: credential.connectionId,
        status: 'expired',
        error: err.message,
      })
    }
    throw err
  }
  if (credential?.status === 'expired') {
    await setConnectionStatus(db, {
      connectionId: credential.connectionId,
      status: 'connected',
      error: null,
    })
    credential.status = 'connected'
  }
  return result
}
