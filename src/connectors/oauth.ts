import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationFull,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'

import type { WfDb } from '../storage/client'
import {
  consumeOauthState,
  createOauthState,
  getConnection,
  getConnector,
  connectionOwnerOf,
  getConnectorClient,
  saveConnection,
  saveConnectorClient,
  setConnectionStatus,
  updateConnectionTokens,
  WORKSPACE_OWNER,
  type ConnectionOwner,
  type ConnectorConnectionRow,
  type ConnectorRow,
} from '../storage/data/connectors'

import { McpUnauthorizedError } from './client'
import { connectorFetch } from './fetch'
import { decryptSecret, encryptSecret, fromBase64Url } from './crypto'

// The OAuth half of a connector: discovery, registration, the authorization
// round trip, and keeping the resulting token alive.
//
// The SDK's `client/auth.js` primitives do the protocol work (RFC 9728 resource
// metadata, RFC 8414 server metadata, RFC 7591 dynamic registration, PKCE, the
// token grants). What this module owns is everything they deliberately leave to
// the application: WHERE the credential lives (D1, encrypted), WHO it belongs
// to, and what happens when two runs try to refresh it at the same moment.
//
// We do NOT implement the SDK's `OAuthClientProvider` and hand it to the
// transport. That interface assumes a client that can redirect a user agent
// mid-request and retry; our flow is a browser round trip through a host route,
// and the token is shared workspace state rather than per-process. Driving the
// primitives directly keeps the token lifecycle in one readable place instead
// of split across a callback interface.

/** How early, before real expiry, we treat a token as due for refresh. */
const REFRESH_SKEW_MS = 60_000

/** How long an authorization attempt may sit unredeemed. */
const AUTH_ATTEMPT_TTL_MS = 10 * 60_000

/** Thrown when a connector cannot be authorized — with a reason for the UI. */
export class ConnectorAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectorAuthError'
  }
}

export type ConnectorDiscovery = {
  /** The AS base URL the grant endpoints belong to. */
  authorizationServerUrl: string
  metadata: AuthorizationServerMetadata | undefined
  resourceMetadata: OAuthProtectedResourceMetadata | undefined
  /** RFC 8707 resource indicator — binds the token to THIS server. */
  resource: URL | undefined
  scopesSupported: string[] | undefined
}

/**
 * Resolve a server's authorization configuration.
 *
 * Protected-resource metadata first (that is the MCP-blessed path and it names
 * the authorization server), falling back to treating the MCP server's own
 * origin as the issuer — which is what servers that predate RFC 9728 expect.
 */
export async function discoverConnectorAuth(
  serverUrl: string,
): Promise<ConnectorDiscovery> {
  let resourceMetadata: OAuthProtectedResourceMetadata | undefined
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(
      serverUrl,
      undefined,
      connectorFetch,
    )
  } catch {
    // No `.well-known/oauth-protected-resource`. Not fatal — fall through to
    // the origin-as-issuer assumption below.
  }

  const authorizationServerUrl =
    resourceMetadata?.authorization_servers?.[0] ?? new URL(serverUrl).origin

  let metadata: AuthorizationServerMetadata | undefined
  try {
    metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, {
      fetchFn: connectorFetch,
    })
  } catch {
    // Leave undefined; the SDK's primitives fall back to the default endpoint
    // paths (`/authorize`, `/token`, `/register`) when metadata is absent.
  }

  return {
    authorizationServerUrl,
    metadata,
    resourceMetadata,
    resource: resourceMetadata?.resource
      ? new URL(resourceMetadata.resource)
      : new URL(serverUrl),
    scopesSupported:
      resourceMetadata?.scopes_supported ?? metadata?.scopes_supported,
  }
}

/** A stored client registration as the SDK's grant helpers take it. */
async function clientInformation(args: {
  client: { clientId: string; clientSecret: string | null }
  secret: string
}): Promise<{ client_id: string; client_secret: string | undefined }> {
  return {
    client_id: args.client.clientId,
    client_secret: args.client.clientSecret
      ? await decryptSecret(args.client.clientSecret, args.secret)
      : undefined,
  }
}

/**
 * The OAuth client for a connector, registering one if we don't have it yet.
 *
 * Registration is cached per connector and keyed on the issuer + redirect URI:
 * if either changes, the stored registration is meaningless and we register
 * again rather than sending an authorization request the AS will reject.
 */
async function ensureClient(
  db: WfDb,
  connector: ConnectorRow,
  discovery: ConnectorDiscovery,
  redirectUri: string,
  secret: string,
): Promise<OAuthClientInformationFull> {
  const existing = await getConnectorClient(db, connector.id)
  if (
    existing &&
    existing.redirectUri === redirectUri &&
    (!existing.issuer || existing.issuer === discovery.authorizationServerUrl)
  ) {
    return {
      ...(await clientInformation({ client: existing, secret })),
      redirect_uris: [existing.redirectUri],
    }
  }

  let registered: OAuthClientInformationFull
  try {
    registered = await registerClient(discovery.authorizationServerUrl, {
      metadata: discovery.metadata,
      clientMetadata: {
        client_name: '007 Workflows',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      scope: connector.scopes ?? undefined,
      fetchFn: connectorFetch,
    })
  } catch (err) {
    throw new ConnectorAuthError(
      `Could not register an OAuth client with ${discovery.authorizationServerUrl}. ` +
        `The server may not support dynamic client registration. ` +
        `Underlying error: ${(err as Error).message}`,
    )
  }

  await saveConnectorClient(db, {
    connectorId: connector.id,
    clientId: registered.client_id,
    clientSecret: registered.client_secret
      ? await encryptSecret(registered.client_secret, secret)
      : null,
    redirectUri,
    issuer: discovery.authorizationServerUrl,
    raw: registered,
  })
  return registered
}

/**
 * Start an authorization: returns the URL to send the browser to.
 *
 * The PKCE verifier is stored encrypted alongside a single-use `state`, so the
 * callback can finish the exchange without the browser ever carrying anything
 * secret.
 */
export async function beginAuthorization(input: {
  db: WfDb
  connector: ConnectorRow
  redirectUri: string
  secret: string
  userId?: string
  returnTo?: string
  /** Who the resulting credential belongs to. Defaults to the workspace. */
  owner?: ConnectionOwner
}): Promise<{ authorizationUrl: string }> {
  const { db, connector, redirectUri, secret } = input
  const discovery = await discoverConnectorAuth(connector.url)
  const client = await ensureClient(
    db,
    connector,
    discovery,
    redirectUri,
    secret,
  )

  const state = crypto.randomUUID().replaceAll('-', '')
  const { authorizationUrl, codeVerifier } = await startAuthorization(
    discovery.authorizationServerUrl,
    {
      metadata: discovery.metadata,
      clientInformation: client,
      redirectUrl: redirectUri,
      // No configured scopes → ask for everything the resource advertises. A
      // scopeless request is not "default access": servers such as Linear
      // grant it, issue a token with no scopes, and then 401 every call.
      scope:
        connector.scopes ??
        discovery.scopesSupported?.join(' ') ??
        undefined,
      state,
      resource: discovery.resource,
    },
  )

  await createOauthState(db, {
    state,
    connectorId: connector.id,
    codeVerifier: await encryptSecret(codeVerifier, secret),
    redirectUri,
    // The same default the SDK's grant helpers use without metadata: `/token`
    // at the issuer's origin, replacing any path.
    tokenEndpoint:
      discovery.metadata?.token_endpoint ??
      new URL('/token', discovery.authorizationServerUrl).href,
    issuer: discovery.authorizationServerUrl,
    scopes: connector.scopes ?? null,
    returnTo: input.returnTo ?? null,
    userId: input.userId ?? null,
    owner: input.owner,
    expiresAt: new Date(Date.now() + AUTH_ATTEMPT_TTL_MS),
  })

  return { authorizationUrl: authorizationUrl.toString() }
}

/**
 * Best-effort human label for whoever just authorized.
 *
 * Read from the `id_token`'s claims when the grant included one (Linear
 * advertises `openid` and `email`). The JWT signature is NOT verified, and does
 * not need to be: this value came straight back from the token endpoint over
 * TLS and is used only as a display string next to the connection. It never
 * grants anything.
 */
function accountLabelFrom(tokens: OAuthTokens): string | null {
  const idToken = (tokens as { id_token?: unknown }).id_token
  if (typeof idToken !== 'string') return null
  const payload = idToken.split('.')[1]
  if (!payload) return null
  try {
    // UTF-8, not `atob`'s Latin-1: a non-ASCII name must survive.
    const json = new TextDecoder().decode(fromBase64Url(payload))
    const claims = JSON.parse(json) as {
      email?: string
      name?: string
      preferred_username?: string
    }
    return claims.email ?? claims.name ?? claims.preferred_username ?? null
  } catch {
    return null
  }
}

function expiresAtFrom(tokens: OAuthTokens): Date | null {
  return typeof tokens.expires_in === 'number'
    ? new Date(Date.now() + tokens.expires_in * 1000)
    : null
}

/**
 * Finish an authorization started by {@link beginAuthorization}.
 *
 * The `state` row is consumed (read-and-deleted) before anything else, so a
 * replayed callback fails here rather than minting a second credential. The
 * credential is stored under the owner the attempt was started for.
 *
 * `userId` is whoever is completing it. An attempt started by one user cannot
 * be completed by another: otherwise anyone could start a flow for their own
 * tenant and get someone else's browser to finish it, attaching the victim's
 * account to the attacker's tenant.
 */
export async function completeAuthorization(input: {
  db: WfDb
  secret: string
  state: string
  code: string
  userId?: string
}): Promise<{ connectorId: string; returnTo: string | null }> {
  const { db, secret } = input
  const attempt = await consumeOauthState(db, input.state)
  if (!attempt) {
    throw new ConnectorAuthError(
      'This authorization link has expired or was already used. Start again from the connectors page.',
    )
  }
  if (attempt.userId && attempt.userId !== input.userId) {
    throw new ConnectorAuthError(
      'This authorization was started by a different user. Start again from the connectors page.',
    )
  }

  const client = await getConnectorClient(db, attempt.connectorId)
  if (!client) {
    throw new ConnectorAuthError(
      'The OAuth client registration for this connector is missing. Start again.',
    )
  }

  // RFC 8707: the token request names the same resource the authorization
  // request did, so the token is bound to this server.
  const connector = await getConnector(db, attempt.connectorId)
  const resource = connector
    ? (await discoverConnectorAuth(connector.url)).resource
    : undefined

  let tokens: OAuthTokens
  try {
    tokens = await exchangeAuthorization(attempt.issuer ?? '', {
      metadata: { token_endpoint: attempt.tokenEndpoint } as
        | AuthorizationServerMetadata
        | undefined,
      clientInformation: await clientInformation({ client, secret }),
      authorizationCode: input.code,
      codeVerifier: await decryptSecret(attempt.codeVerifier, secret),
      redirectUri: attempt.redirectUri,
      resource,
      fetchFn: connectorFetch,
    })
  } catch (err) {
    throw new ConnectorAuthError(
      `The authorization server rejected the token exchange: ${(err as Error).message}`,
    )
  }

  await saveConnection(db, {
    connectorId: attempt.connectorId,
    owner: connectionOwnerOf(attempt),
    accessToken: await encryptSecret(tokens.access_token, secret),
    refreshToken: tokens.refresh_token
      ? await encryptSecret(tokens.refresh_token, secret)
      : null,
    tokenType: tokens.token_type ?? 'Bearer',
    expiresAt: expiresAtFrom(tokens),
    scopes: tokens.scope ?? attempt.scopes ?? null,
    accountLabel: accountLabelFrom(tokens),
    connectedBy: attempt.userId,
  })

  return { connectorId: attempt.connectorId, returnTo: attempt.returnTo }
}

/** Store a pasted API key / PAT as a connector's credential. */
export async function saveBearerToken(input: {
  db: WfDb
  connectorId: string
  token: string
  secret: string
  userId?: string
  accountLabel?: string | null
  owner?: ConnectionOwner
}): Promise<void> {
  await saveConnection(input.db, {
    connectorId: input.connectorId,
    owner: input.owner ?? WORKSPACE_OWNER,
    accessToken: await encryptSecret(input.token, input.secret),
    // A pasted token has no refresh lineage and no stated expiry; it is valid
    // until the service says otherwise, which surfaces as a 401.
    refreshToken: null,
    expiresAt: null,
    accountLabel: input.accountLabel ?? null,
    connectedBy: input.userId ?? null,
  })
}

function needsRefresh(connection: { expiresAt: Date | null }): boolean {
  if (!connection.expiresAt) return false
  return connection.expiresAt.getTime() - REFRESH_SKEW_MS <= Date.now()
}

/**
 * A usable token plus the connection row it came from. The row's id and status
 * ride along so a caller can flip the status after the call without reading
 * the row a second time.
 */
export type ResolvedCredential = {
  token: string
  tokenType: string
  connectionId: string
  status: ConnectorConnectionRow['status']
  expiresAt: Date | null
}

/** Whether a resolved credential is still good to hand out without re-reading. */
export function isCredentialFresh(credential: ResolvedCredential): boolean {
  return !needsRefresh(credential)
}

async function credentialOf(
  row: ConnectorConnectionRow,
  secret: string,
): Promise<ResolvedCredential> {
  return {
    token: await decryptSecret(row.accessToken, secret),
    tokenType: row.tokenType,
    connectionId: row.id,
    status: row.status,
    expiresAt: row.expiresAt,
  }
}

/**
 * The usable access token for a connector, refreshing it if it is due.
 *
 * Returns null when the connector has no connection at all — the caller turns
 * that into "not connected" rather than an error, because it is a setup state,
 * not a failure.
 *
 * The refresh is guarded: two nodes of the same run can arrive here at the same
 * moment with the same expired token, and a refresh token is single-use. The
 * loser of the compare-and-swap does NOT retry the grant (its token is already
 * spent) — it re-reads the row the winner just wrote and uses that.
 */
export async function resolveAccessToken(input: {
  db: WfDb
  connector: ConnectorRow
  secret: string
  owner?: ConnectionOwner
}): Promise<ResolvedCredential | null> {
  const { db, connector, secret } = input
  const owner = input.owner ?? WORKSPACE_OWNER
  const connection = await getConnection(db, connector.id, owner)
  if (!connection) return null

  if (connection.status === 'revoked') {
    throw new McpUnauthorizedError(
      `The ${connector.label} connection was revoked. Reconnect it from the connectors page.`,
    )
  }

  if (!needsRefresh(connection)) return await credentialOf(connection, secret)

  if (!connection.refreshToken) {
    await setConnectionStatus(db, {
      connectionId: connection.id,
      status: 'expired',
      error: 'The access token expired and the server issued no refresh token.',
    })
    throw new McpUnauthorizedError(
      `The ${connector.label} connection has expired. Reconnect it from the connectors page.`,
    )
  }

  const client = await getConnectorClient(db, connector.id)
  if (!client) {
    throw new McpUnauthorizedError(
      `The ${connector.label} OAuth registration is missing. Reconnect it.`,
    )
  }

  // Discovered again rather than stored: the refresh must hit the same
  // `token_endpoint` and name the same resource as the exchange did, and
  // without metadata the SDK falls back to `/token` at the issuer's origin.
  // Discovery failing leaves exactly that fallback.
  const discovery = await discoverConnectorAuth(connector.url)
  const issuer = client.issuer ?? discovery.authorizationServerUrl

  let tokens: OAuthTokens
  try {
    tokens = await refreshAuthorization(issuer, {
      metadata:
        discovery.authorizationServerUrl === issuer
          ? discovery.metadata
          : undefined,
      clientInformation: await clientInformation({ client, secret }),
      refreshToken: await decryptSecret(connection.refreshToken, secret),
      resource: discovery.resource,
      fetchFn: connectorFetch,
    })
  } catch (err) {
    // A concurrent caller may have spent this refresh token first: providers
    // that rotate refresh tokens reject the second use. If the row moved on
    // while we were in flight, its token is live — use it, and do not mark a
    // healthy connection expired.
    const fresh = await getConnection(db, connector.id, owner)
    if (fresh && fresh.tokenVersion !== connection.tokenVersion) {
      return await credentialOf(fresh, secret)
    }
    await setConnectionStatus(db, {
      connectionId: connection.id,
      status: 'expired',
      error: `Token refresh failed: ${(err as Error).message}`,
    })
    throw new McpUnauthorizedError(
      `Could not refresh the ${connector.label} connection. Reconnect it from the connectors page.`,
    )
  }

  const expiresAt = expiresAtFrom(tokens)
  const won = await updateConnectionTokens(db, {
    connectionId: connection.id,
    expectedVersion: connection.tokenVersion,
    accessToken: await encryptSecret(tokens.access_token, secret),
    refreshToken: tokens.refresh_token
      ? await encryptSecret(tokens.refresh_token, secret)
      : null,
    expiresAt,
    scopes: tokens.scope ?? undefined,
  })

  if (won) {
    return {
      token: tokens.access_token,
      tokenType: tokens.token_type ?? connection.tokenType,
      connectionId: connection.id,
      // `updateConnectionTokens` sets it.
      status: 'connected',
      expiresAt,
    }
  }

  // Someone else refreshed while we were in flight. Their token is the live
  // one; ours may already have been rotated out from under us.
  const fresh = await getConnection(db, connector.id, owner)
  if (!fresh) {
    throw new McpUnauthorizedError(
      `The ${connector.label} connection disappeared mid-refresh.`,
    )
  }
  return await credentialOf(fresh, secret)
}
