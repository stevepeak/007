import {
  DEFAULT_RUNTIME_SETTINGS,
  runtimeSettingDef,
  validateRuntimeSettings,
  WF_RUNTIME_SETTING_DEFS,
  type WfRuntimeSettingKey,
  type WfRuntimeSettings,
} from '../../engine/settings'
import {
  getRuntimeSettings,
  RUNTIME_SETTINGS_KEY,
  saveRuntimeSettings,
  type StoredRuntimeSettings,
} from '../../storage/data'
import type { WfRuntimeSettingsDTO } from '../protocol'

import { BadRequestError, toEpoch, type WfHandlers } from './shared'

function toDto(stored: StoredRuntimeSettings): WfRuntimeSettingsDTO {
  return {
    settings: stored.settings,
    defaults: DEFAULT_RUNTIME_SETTINGS,
    overrides: stored.overrides,
    issues: validateRuntimeSettings(stored.settings),
    updatedAt: toEpoch(stored.updatedAt),
    updatedByUserId: stored.updatedByUserId,
  }
}

export function buildSettingsHandlers(): Pick<
  WfHandlers,
  'getRuntimeSettings' | 'updateRuntimeSettings'
> {
  return {
    getRuntimeSettings: async (c) => {
      return toDto(await getRuntimeSettings(c.db))
    },

    updateRuntimeSettings: async (c) => {
      const current = await getRuntimeSettings(c.db)
      const next: WfRuntimeSettings = { ...current.settings }
      for (const key of c.params.reset ?? []) {
        next[key] = DEFAULT_RUNTIME_SETTINGS[key] as never
      }
      for (const [key, value] of Object.entries(c.params.values ?? {})) {
        if (value !== undefined) {
          next[key as WfRuntimeSettingKey] = value as never
        }
      }

      const changed = WF_RUNTIME_SETTING_DEFS.map((d) => d.key).filter(
        (key) => next[key] !== current.settings[key],
      )
      const issues = validateRuntimeSettings(next)
      const errors = issues.filter((i) => i.level === 'error')
      if (errors.length > 0) {
        throw new BadRequestError(
          `Settings not saved: ${errors
            .map((e) => `${runtimeSettingDef(e.key).label} — ${e.message}`)
            .join(' ')}`,
        )
      }

      if (c.params.dryRun || changed.length === 0) {
        return {
          ...toDto({ ...current, settings: next }),
          issues,
          changed,
          dryRun: true,
        }
      }

      const saved = await saveRuntimeSettings(c.db, {
        settings: next,
        userId: c.ctx.userId ?? null,
      })
      await c.change({
        entityKind: 'setting',
        entityId: RUNTIME_SETTINGS_KEY,
        action: 'update',
        fields: changed.map((key) => runtimeSettingDef(key).label),
        before: Object.fromEntries(
          changed.map((key) => [key, current.settings[key]]),
        ),
        after: Object.fromEntries(changed.map((key) => [key, next[key]])),
        note: 'Runtime settings',
      })
      return { ...toDto(saved), changed, dryRun: false }
    },
  }
}
