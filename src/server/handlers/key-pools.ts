import type { WfCredential } from '../../engine/key-pools'
import {
  getKeyPools,
  KEY_POOLS_SETTINGS_KEY,
  saveKeyPools,
  type StoredKeyPools,
} from '../../storage/data'
import type { WfKeyPoolsDTO } from '../protocol'

import {
  BadRequestError,
  toEpoch,
  type CreateWfSdkHandlersOptions,
  type WfHandlers,
} from './shared'

function toDto(
  stored: StoredKeyPools,
  credentials: WfCredential[] | null,
): WfKeyPoolsDTO {
  return {
    keyPools: stored.keyPools,
    credentials,
    updatedAt: toEpoch(stored.updatedAt),
    updatedByUserId: stored.updatedByUserId,
  }
}

export function buildKeyPoolHandlers<TDeps>(
  opts: CreateWfSdkHandlersOptions<TDeps>,
): Pick<WfHandlers, 'getKeyPools' | 'updateKeyPools'> {
  // Null when the host wires no `listCredentials`: key pools are off.
  const credentialsFor = async (env: unknown) => {
    const list = opts.config.listCredentials
    return list ? await list({ env }) : null
  }

  return {
    getKeyPools: async (c) => {
      return toDto(await getKeyPools(c.db), await credentialsFor(await c.env()))
    },

    updateKeyPools: async (c) => {
      const credentials = await credentialsFor(await c.env())
      if (!credentials) {
        throw new BadRequestError(
          'This host lists no API key credentials (WfSdkConfig.listCredentials), so key pools are off.',
        )
      }
      const { keyPools } = c.params
      // A label the host can't serve would fall back to its default key at
      // run time, silently. Refuse it here, where the author can fix it.
      const known = new Set(credentials.map((cr) => cr.label))
      const unknown = keyPools.pools.flatMap((pool) => {
        return pool.credentials
          .filter((label) => !known.has(label))
          .map((label) => `"${label}" in pool "${pool.id}"`)
      })
      if (unknown.length > 0) {
        throw new BadRequestError(
          `Key pools not saved: this host has no credential ${unknown.join(', ')}.`,
        )
      }

      const current = await getKeyPools(c.db)
      if (c.params.dryRun) {
        return toDto({ ...current, keyPools }, credentials)
      }
      const saved = await saveKeyPools(c.db, {
        keyPools,
        userId: c.ctx.userId ?? null,
      })
      await c.change({
        entityKind: 'setting',
        entityId: KEY_POOLS_SETTINGS_KEY,
        action: 'update',
        fields: ['Key pools'],
        before: current.keyPools,
        after: keyPools,
        note: 'API key pools',
      })
      return toDto(saved, credentials)
    },
  }
}
