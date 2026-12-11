import { z } from 'zod'

import { wfKeyPoolsSchema } from '../engine/key-pools'
import {
  runtimeSettingDef,
  WF_RUNTIME_SETTING_DEFS,
  WF_RUNTIME_SETTING_GROUP_INFO,
  type WfRuntimeSettingDef,
  type WfRuntimeSettingKey,
  type WfRuntimeSettingsPatch,
} from '../engine/settings'
import type { WfRuntimeSettingsDTO } from '../server/protocol'

import type { WfMcpTool } from './tools'

// Workspace runtime settings — the timeouts, budgets and retries every new run
// snapshots when it starts. The same registry backs the Settings page, so the
// descriptions and ranges here are the ones a person sees there.

function human(def: WfRuntimeSettingDef, v: number | null): string {
  if (v == null) return 'off'
  if (def.unit === 'count') return String(v)
  if (v < 60_000) return `${Math.round(v / 1000)} s`
  const m = v / 60_000
  return `${Number.isSafeInteger(m) ? m : m.toFixed(1)} min`
}

function rowsOf(dto: WfRuntimeSettingsDTO) {
  return WF_RUNTIME_SETTING_DEFS.map((def) => {
    const value = dto.settings[def.key]
    const issues = dto.issues.filter((i) => i.key === def.key)
    return {
      key: def.key,
      group: WF_RUNTIME_SETTING_GROUP_INFO[def.group].title,
      label: def.label,
      description: def.description,
      unit: def.unit,
      value,
      valueText: human(def, value),
      default: def.default,
      defaultText: human(def, def.default),
      changed: value !== def.default,
      allowed: { min: def.min, max: def.max, nullable: def.nullable === true },
      suggested: def.suggested,
      suggestedText: `${human(def, def.suggested.min)} – ${human(def, def.suggested.max)}`,
      ...(issues.length > 0 ? { issues } : {}),
    }
  })
}

function valueField(def: WfRuntimeSettingDef): z.ZodType {
  const unit = def.unit === 'ms' ? 'milliseconds' : 'a count'
  const base = z.number()
  return (def.nullable ? base.nullable() : base)
    .optional()
    .describe(
      `${def.label} (${unit}). ${def.description} Allowed ${def.min}–${def.max}` +
        `${def.nullable ? ', or null for off' : ''}; suggested ${def.suggested.min}–${def.suggested.max}; default ${def.default ?? 'null (off)'}.`,
    )
}

const KEY_LIST = WF_RUNTIME_SETTING_DEFS.map((d) => d.key).join(', ')

export function settingsReadTools(): WfMcpTool[] {
  return [
    {
      name: 'get_settings',
      title: 'Get runtime settings',
      description:
        'The workspace runtime settings — node timeouts and retries, the agent model budget, provider request timeouts, Wait polling, inline-engine heartbeat, MCP connector call timeout and eval limits. Each row has its current value, code default, allowed and suggested range, and any warning or error. Durations are milliseconds. Runs snapshot these when they START: a change never affects a run already in flight, and a node’s own execution policy still overrides them. Read this before explaining why something timed out.',
      inputSchema: {},
      readOnly: true,
      run: async (client) => {
        const dto = await client.getRuntimeSettings()
        return {
          updatedAt: dto.updatedAt,
          updatedByUserId: dto.updatedByUserId,
          settings: rowsOf(dto),
        }
      },
    },
    {
      name: 'get_key_pools',
      title: 'Get API key pools',
      description:
        'The API key pools: named sets of the host\'s provider credentials (by label; secrets never leave the host) and which pool is the default. Also lists every credential label the host can serve, or `credentials: null` when key pools are off on this host. Which pool a model call uses, first match wins: an eval launch or playground pick, the calling agent\'s `keyPoolId`, the workflow trigger\'s `keyPoolId`, the default. A pool with several keys spreads requests across them, adding their rate limits together.',
      inputSchema: {},
      readOnly: true,
      run: async (client) => {
        return await client.getKeyPools()
      },
    },
  ]
}

export function settingsWriteTools(): WfMcpTool[] {
  return [
    {
      name: 'update_settings',
      title: 'Update runtime settings',
      description:
        `Change workspace runtime settings. Pass only the keys you want to change in \`values\` (milliseconds for durations), and/or keys to put back to their default in \`reset\`. Keys: ${KEY_LIST}. ` +
        'The change applies to every run started afterwards, across every workflow, so read get_settings first and say what you are changing and why. Use `dryRun: true` to see the result and any warnings without saving. A value outside its allowed range, or a combination that breaks a rule (e.g. a model round-trip longer than the AI node budget), is rejected with the reason; a value outside the suggested range saves with a warning. Every save is recorded in the change history.',
      inputSchema: {
        values: z
          .object(
            Object.fromEntries(
              WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, valueField(d)]),
            ),
          )
          .optional()
          .describe('Settings to change, keyed by setting key.'),
        reset: z
          .array(z.string())
          .optional()
          .describe(`Setting keys to put back to their code default. One of: ${KEY_LIST}.`),
        dryRun: z
          .boolean()
          .optional()
          .describe('true validates and reports without saving.'),
      },
      readOnly: false,
      run: async (client, args) => {
        const values: WfRuntimeSettingsPatch = {}
        const raw = (args.values ?? {}) as Record<string, unknown>
        for (const def of WF_RUNTIME_SETTING_DEFS) {
          const v = raw[def.key]
          if (v === undefined) continue
          ;(values as Record<string, unknown>)[def.key] = v
        }
        const reset = Array.isArray(args.reset)
          ? (args.reset.filter((k) => typeof k === 'string') as WfRuntimeSettingKey[])
          : undefined
        const result = await client.updateRuntimeSettings({
          values,
          reset,
          dryRun: args.dryRun === true,
        })
        return {
          saved: !result.dryRun,
          changed: result.changed.map((key) => {
            const def = runtimeSettingDef(key)
            const value = result.settings[key]
            return { key, label: def.label, value, valueText: human(def, value) }
          }),
          warnings: result.issues.filter((i) => i.level === 'warning'),
          note: result.dryRun
            ? result.changed.length === 0
              ? 'Nothing to change — every value already matches.'
              : 'Dry run — nothing was saved.'
            : 'Saved. Applies to runs started from now on; runs already in flight keep their values.',
        }
      },
    },
    {
      name: 'update_key_pools',
      title: 'Update API key pools',
      description:
        'Replace the API key pools document: every pool `{ id, name, credentials }` and `defaultPoolId`. Read get_key_pools first and send the whole document back with your change; a pool left out is deleted (workflows and agents that named it fall back to the default). `id` is a slug (lowercase letters, digits, dashes) that workflows and agents reference; `credentials` are host credential labels from get_key_pools. A label the host does not have is rejected. Applies to runs started afterwards. To make a workflow or agent use a pool, set `keyPoolId` on its trigger node config or agent config and publish.',
      inputSchema: {
        keyPools: wfKeyPoolsSchema.describe(
          'The whole pools document: { pools: [{ id, name, credentials: string[] }], defaultPoolId: string | null }.',
        ),
        dryRun: z
          .boolean()
          .optional()
          .describe('true validates and reports without saving.'),
      },
      readOnly: false,
      run: async (client, args) => {
        const keyPools = wfKeyPoolsSchema.parse(args.keyPools)
        const result = await client.updateKeyPools({
          keyPools,
          dryRun: args.dryRun === true,
        })
        return {
          saved: args.dryRun !== true,
          ...result,
        }
      },
    },
  ]
}
