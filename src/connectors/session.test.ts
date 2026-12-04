import { describe, expect, test } from 'bun:test'

import {
  deleteConnection,
  getConnection,
  getConnector,
  setConnectionStatus,
  upsertConnector,
} from '../storage/data/connectors'
import { freshDb } from '../storage/db-test-helpers'

import { McpUnauthorizedError, type McpAuth } from './client'
import { saveBearerToken } from './oauth'
import { type ConnectorCredentialCache, withConnectorAuth } from './session'

const SECRET = 'test-key-do-not-use-in-prod'

async function setup(args: { connected: boolean }) {
  const db = freshDb()
  await upsertConnector(db, {
    id: 'acme',
    label: 'Acme',
    url: 'https://mcp.example.com',
    authKind: 'bearer',
  })
  if (args.connected) {
    await saveBearerToken({
      db,
      connectorId: 'acme',
      token: 'tok',
      secret: SECRET,
    })
  }
  const connector = (await getConnector(db, 'acme'))!
  return { db, connector }
}

describe('withConnectorAuth', () => {
  test('passes the stored token as bearer auth', async () => {
    const { db, connector } = await setup({ connected: true })
    let seen: McpAuth | undefined
    await withConnectorAuth({
      db,
      connector,
      secret: SECRET,
      requireCredential: true,
      run: (auth) => {
        seen = auth
        return Promise.resolve(null)
      },
    })
    expect(seen).toEqual({ kind: 'bearer', token: 'tok' })
  })

  test('no credential: required → unauthorized, optional → no auth', async () => {
    const { db, connector } = await setup({ connected: false })
    const base = { db, connector, secret: SECRET }
    await expect(
      withConnectorAuth({
        ...base,
        requireCredential: true,
        run: () => Promise.resolve(null),
      }),
    ).rejects.toThrow(McpUnauthorizedError)
    let seen: McpAuth | undefined
    await withConnectorAuth({
      ...base,
      requireCredential: false,
      run: (auth) => {
        seen = auth
        return Promise.resolve(null)
      },
    })
    expect(seen).toEqual({ kind: 'none' })
  })

  test('a 401 marks the connection expired; a later success clears it', async () => {
    const { db, connector } = await setup({ connected: true })
    const base = { db, connector, secret: SECRET, requireCredential: true }
    await expect(
      withConnectorAuth({
        ...base,
        run: () => Promise.reject(new McpUnauthorizedError('401')),
      }),
    ).rejects.toThrow('401')
    expect((await getConnection(db, 'acme'))?.status).toBe('expired')

    // `resolveAccessToken` still hands out an expired bearer token (only
    // `revoked` refuses), so the next call goes through and recovers.
    await withConnectorAuth({ ...base, run: () => Promise.resolve('ok') })
    expect((await getConnection(db, 'acme'))?.status).toBe('connected')
  })

  test('a revoked connection is not revived', async () => {
    const { db, connector } = await setup({ connected: true })
    const connection = (await getConnection(db, 'acme'))!
    await setConnectionStatus(db, {
      connectionId: connection.id,
      status: 'revoked',
      error: null,
    })
    await expect(
      withConnectorAuth({
        db,
        connector,
        secret: SECRET,
        requireCredential: true,
        run: () => Promise.resolve('ok'),
      }),
    ).rejects.toThrow(McpUnauthorizedError)
  })
})

describe('withConnectorAuth with a credential cache', () => {
  test('reuses the cached credential instead of re-reading the row', async () => {
    const { db, connector } = await setup({ connected: true })
    const cache: ConnectorCredentialCache = new Map()
    const base = { db, connector, secret: SECRET, requireCredential: true, cache }
    await withConnectorAuth({ ...base, run: () => Promise.resolve(null) })
    // Gone from the table: only the cache can still answer.
    await deleteConnection(db, 'acme')
    let seen: McpAuth | undefined
    await withConnectorAuth({
      ...base,
      run: (auth) => {
        seen = auth
        return Promise.resolve(null)
      },
    })
    expect(seen).toEqual({ kind: 'bearer', token: 'tok' })
  })

  test('a 401 evicts the cached credential', async () => {
    const { db, connector } = await setup({ connected: true })
    const cache: ConnectorCredentialCache = new Map()
    const base = { db, connector, secret: SECRET, requireCredential: true, cache }
    await withConnectorAuth({ ...base, run: () => Promise.resolve(null) })
    await expect(
      withConnectorAuth({
        ...base,
        run: () => Promise.reject(new McpUnauthorizedError('401')),
      }),
    ).rejects.toThrow('401')
    expect(cache.has('acme')).toBe(false)
    expect((await getConnection(db, 'acme'))?.status).toBe('expired')
  })
})

describe('withConnectorAuth for an owner', () => {
  const tenantA = { scope: 'tenant', id: 'a' } as const
  const tenantB = { scope: 'tenant', id: 'b' } as const

  async function setupTenants() {
    const { db, connector } = await setup({ connected: true })
    await saveBearerToken({
      db,
      connectorId: 'acme',
      token: 'tok-a',
      secret: SECRET,
      owner: tenantA,
    })
    return { db, connector }
  }

  test("uses the owner's own credential", async () => {
    const { db, connector } = await setupTenants()
    let seen: McpAuth | undefined
    await withConnectorAuth({
      db,
      connector,
      secret: SECRET,
      requireCredential: true,
      owner: tenantA,
      run: (auth) => {
        seen = auth
        return Promise.resolve(null)
      },
    })
    expect(seen).toEqual({ kind: 'bearer', token: 'tok-a' })
  })

  // A run for one tenant must never act through another's account — the
  // workspace's included.
  test('never falls back to the workspace credential', async () => {
    const { db, connector } = await setupTenants()
    await expect(
      withConnectorAuth({
        db,
        connector,
        secret: SECRET,
        requireCredential: true,
        owner: tenantB,
        run: () => Promise.resolve(null),
      }),
    ).rejects.toThrow("Acme is not connected for tenant 'b'")
  })

  test("a 401 expires only that owner's connection", async () => {
    const { db, connector } = await setupTenants()
    await expect(
      withConnectorAuth({
        db,
        connector,
        secret: SECRET,
        requireCredential: true,
        owner: tenantA,
        run: () => Promise.reject(new McpUnauthorizedError('401')),
      }),
    ).rejects.toThrow('401')
    expect((await getConnection(db, 'acme', tenantA))?.status).toBe('expired')
    expect((await getConnection(db, 'acme'))?.status).toBe('connected')
  })
})
