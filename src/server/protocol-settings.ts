import type { WfCredential, WfKeyPools } from '../engine/key-pools'
import type {
  WfRuntimeSettingIssue,
  WfRuntimeSettingKey,
  WfRuntimeSettings,
  WfRuntimeSettingsPatch,
} from '../engine/settings'

// Wire DTOs for workspace runtime settings (timeouts, budgets, retries). The
// per-setting metadata — labels, descriptions, units, ranges — is not sent: it
// is the `WF_RUNTIME_SETTING_DEFS` registry, imported directly by the UI and
// the MCP, so it can't drift from what the server enforces.

export type WfRuntimeSettingsDTO = {
  /** What a run started now would execute under. */
  settings: WfRuntimeSettings
  /** The code defaults, for "reset" and "changed" markers. */
  defaults: WfRuntimeSettings
  /** Only the keys that differ from the defaults — what is stored. */
  overrides: WfRuntimeSettingsPatch
  /** Cross-field errors and out-of-suggested-range warnings for `settings`. */
  issues: WfRuntimeSettingIssue[]
  /** Epoch millis of the last save; null when nothing was ever saved. */
  updatedAt: number | null
  updatedByUserId: string | null
}

export type WfRuntimeSettingsUpdateInput = {
  /** Values to set, merged over the current settings. */
  values?: WfRuntimeSettingsPatch
  /** Keys to put back to their code default. Applied before `values`. */
  reset?: WfRuntimeSettingKey[]
  /** Validate and report without saving. */
  dryRun?: boolean
}

export type WfRuntimeSettingsUpdateResult = WfRuntimeSettingsDTO & {
  /** The keys whose value this call changed. */
  changed: WfRuntimeSettingKey[]
  /** True when nothing was written (a dry run, or no change). */
  dryRun: boolean
}

// ── API key pools (`engine/key-pools`) ───────────────────────────────────────

export type WfKeyPoolsDTO = {
  keyPools: WfKeyPools
  /**
   * The credential labels the host can serve requests with. Null when the
   * host wires no `listCredentials`, which means key pools are off.
   */
  credentials: WfCredential[] | null
  /** Epoch millis of the last save; null when nothing was ever saved. */
  updatedAt: number | null
  updatedByUserId: string | null
}

export type WfKeyPoolsUpdateInput = {
  /** The whole pools document; it replaces what is stored. */
  keyPools: WfKeyPools
  /** Validate and report without saving. */
  dryRun?: boolean
}
