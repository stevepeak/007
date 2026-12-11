import { AlertTriangle, ArrowRight, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { useMemo, useState } from 'react'

import { WAIT_MAX_TIMEOUT_MS } from '../../engine/graph-schema'
import {
  validateRuntimeSettings,
  WF_RUNTIME_SETTING_DEFS,
  WF_RUNTIME_SETTING_GROUP_INFO,
  WF_RUNTIME_SETTING_GROUPS,
  type WfRuntimeSettingDef,
  type WfRuntimeSettingIssue,
  type WfRuntimeSettingKey,
  type WfRuntimeSettings,
} from '../../engine/settings'
import type { WfRuntimeSettingsDTO } from '../../server/protocol'
import { cn } from '../cn'
import { useWfComponents } from '../context'
import { formatTimestamp } from '../cost'
import { useRuntimeSettings, useUpdateRuntimeSettings } from '../hooks-settings'
import { Modal } from '../modal'
import { QueryState } from '../query-state'

import { KeyPoolsSection } from './key-pools-section'

// Settings › Timeouts: every workspace runtime setting from the registry in
// `engine/settings`, with what it does, its default, and its allowed and
// suggested range. Saved values apply to runs started afterwards — a run
// snapshots its settings when it starts.

type DisplayUnit = 'min' | 's' | 'count'

const FACTOR: Record<DisplayUnit, number> = { min: 60_000, s: 1000, count: 1 }

// One fixed unit per setting, so a value never changes unit under the cursor.
function displayUnit(def: WfRuntimeSettingDef): DisplayUnit {
  if (def.unit === 'count') return 'count'
  return (def.default ?? def.suggested.min) >= 120_000 ? 'min' : 's'
}

function unitLabel(def: WfRuntimeSettingDef): string {
  const u = displayUnit(def)
  return u === 'count' ? 'times' : u
}

function fmt(def: WfRuntimeSettingDef, v: number | null): string {
  if (v == null) return 'off'
  if (def.unit === 'count') return String(v)
  if (v < 60_000) return `${Number((v / 1000).toFixed(1))} s`
  return `${Number((v / 60_000).toFixed(1))} min`
}

function toText(def: WfRuntimeSettingDef, v: number | null): string {
  if (v == null) return ''
  return String(Number((v / FACTOR[displayUnit(def)]).toFixed(2)))
}

function parseText(def: WfRuntimeSettingDef, text: string): number | null {
  const n = Number(text.trim())
  if (text.trim() === '' || !Number.isFinite(n)) return null
  return Math.round(n * FACTOR[displayUnit(def)])
}

/** 0–100 along the allowed range: log scale for durations, linear for counts. */
function pos(def: WfRuntimeSettingDef, v: number): number {
  const clamped = Math.min(Math.max(v, def.min), def.max)
  if (def.unit === 'count') {
    return ((clamped - def.min) / (def.max - def.min)) * 100
  }
  const l = Math.log
  return ((l(clamped) - l(def.min)) / (l(def.max) - l(def.min))) * 100
}

// Limits that are deliberately not settings, listed so nobody hunts for them.
const FIXED: { name: string; value: string; why: string }[] = [
  {
    name: 'Wait node maximum',
    value: `${WAIT_MAX_TIMEOUT_MS / 60_000} min`,
    why: 'Checked when a workflow is published, so it can’t vary by workspace.',
  },
  {
    name: 'Eval sweep step',
    value: '5 min',
    why: 'Sized for one judge call inside the sweep.',
  },
  {
    name: 'PDF.js load (OCR)',
    value: '15 s',
    why: 'A one-off library load, not part of a run.',
  },
  {
    name: 'Connector sign-in / token refresh',
    value: '10 min / 60 s',
    why: 'Security windows for connector OAuth.',
  },
  {
    name: 'Model price cache',
    value: '60 s',
    why: 'Cache freshness, not a timeout.',
  },
  {
    name: 'Trace flush',
    value: '2 s',
    why: 'End-of-request telemetry flush.',
  },
  {
    name: 'Host limits',
    value: '—',
    why: 'Provider rate-limit waits and the console’s own request timeout are set in the host’s code.',
  },
]

export type SettingsPageProps = { className?: string }

export function SettingsPage({ className }: SettingsPageProps) {
  const query = useRuntimeSettings()
  return (
    <div className={cn('mx-auto max-w-6xl space-y-5 p-6 pb-28', className)}>
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
          <SlidersHorizontal className="size-5" />
        </span>
        <div className="max-w-3xl">
          <h1 className="text-lg font-semibold text-neutral-900">Timeouts</h1>
          <p className="text-sm text-neutral-500">
            Workspace-wide limits for how long runs, nodes and provider calls
            may take. Changes apply to runs started after you save — runs
            already in flight keep the values they started with. A node&apos;s
            own execution policy still overrides these.
          </p>
        </div>
      </div>
      <QueryState query={query}>
        {(dto) => <SettingsEditor key={dto.updatedAt ?? 0} dto={dto} />}
      </QueryState>
      <KeyPoolsSection />
    </div>
  )
}

type RowState = {
  def: WfRuntimeSettingDef
  value: number | null
  text: string
  changed: boolean
  issue: WfRuntimeSettingIssue | null
}

function SettingsEditor({ dto }: { dto: WfRuntimeSettingsDTO }) {
  const { Button } = useWfComponents()
  const [values, setValues] = useState<WfRuntimeSettings>(dto.settings)
  const [texts, setTexts] = useState<Record<string, string>>(() => {
    return Object.fromEntries(
      WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, toText(d, dto.settings[d.key])]),
    )
  })
  const [reviewing, setReviewing] = useState(false)

  const setValue = (key: WfRuntimeSettingKey, value: number | null) => {
    const def = WF_RUNTIME_SETTING_DEFS.find((d) => d.key === key)!
    setValues((v) => ({ ...v, [key]: value }))
    setTexts((t) => ({ ...t, [key]: toText(def, value) }))
  }

  const rows = useMemo((): RowState[] => {
    // A field that doesn't parse or is out of bounds is its own error; the
    // cross-field rules only make sense over values that are each valid.
    const fieldErrors = new Map<WfRuntimeSettingKey, string>()
    for (const def of WF_RUNTIME_SETTING_DEFS) {
      const v = values[def.key]
      const text = texts[def.key] ?? ''
      if (v == null && def.nullable) continue
      if (parseText(def, text) == null) {
        fieldErrors.set(def.key, 'Enter a number.')
      } else if (v != null && (v < def.min || v > def.max)) {
        fieldErrors.set(
          def.key,
          `Allowed ${fmt(def, def.min)} – ${fmt(def, def.max)}.`,
        )
      }
    }
    const cross = fieldErrors.size === 0 ? validateRuntimeSettings(values) : []
    return WF_RUNTIME_SETTING_DEFS.map((def) => {
      const fieldError = fieldErrors.get(def.key)
      return {
        def,
        value: values[def.key],
        text: texts[def.key] ?? '',
        changed: values[def.key] !== dto.settings[def.key],
        issue: fieldError
          ? { key: def.key, level: 'error' as const, message: fieldError }
          : (cross.find((i) => i.key === def.key) ?? null),
      }
    })
  }, [values, texts, dto.settings])

  const changed = rows.filter((r) => r.changed)
  const errors = rows.filter((r) => r.issue?.level === 'error')
  const warnings = rows.filter((r) => r.issue?.level === 'warning' && r.changed)

  const discard = () => {
    setValues(dto.settings)
    setTexts(
      Object.fromEntries(
        WF_RUNTIME_SETTING_DEFS.map((d) => [d.key, toText(d, dto.settings[d.key])]),
      ),
    )
  }

  return (
    <>
      {dto.updatedAt ? (
        <p className="text-xs text-neutral-500">
          Last saved {formatTimestamp(dto.updatedAt)}.
        </p>
      ) : null}

      {errors.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          <AlertTriangle className="size-4 shrink-0" />
          <span className="flex-1">
            <strong className="font-semibold">
              {errors.length === 1
                ? '1 setting needs fixing'
                : `${errors.length} settings need fixing`}{' '}
              before you can save.
            </strong>{' '}
            {errors.map((r) => r.def.label).join(', ')}.
          </span>
          <a href={`#wf-setting-${errors[0].def.key}`} className="font-medium underline">
            Go to setting
          </a>
        </div>
      ) : null}

      <div className="flex flex-wrap items-start gap-8">
        <nav
          aria-label="Settings sections"
          className="flex max-w-[220px] flex-[1_1_180px] flex-col gap-0.5 max-md:hidden"
        >
          <p className="mb-2 text-[11px] font-semibold tracking-wider text-neutral-500 uppercase">
            On this page
          </p>
          {WF_RUNTIME_SETTING_GROUPS.map((g) => {
            const groupRows = rows.filter((r) => r.def.group === g)
            const err = groupRows.filter((r) => r.issue?.level === 'error').length
            const n = groupRows.filter((r) => r.changed).length
            return (
              <a
                key={g}
                href={`#wf-settings-${g}`}
                className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-neutral-800 hover:bg-neutral-100"
              >
                <span>{WF_RUNTIME_SETTING_GROUP_INFO[g].title}</span>
                {err > 0 ? (
                  <span className="rounded-full bg-red-50 px-1.5 text-[11px] font-semibold text-red-700">
                    {err} error
                  </span>
                ) : n > 0 ? (
                  <span className="rounded-full bg-indigo-50 px-1.5 text-[11px] font-semibold text-indigo-700">
                    {n} changed
                  </span>
                ) : null}
              </a>
            )
          })}
          <a
            href="#wf-settings-fixed"
            className="rounded-md px-2.5 py-1.5 text-sm text-neutral-500 hover:bg-neutral-100"
          >
            Fixed in code
          </a>
        </nav>

        <div className="min-w-0 flex-[999_1_640px] space-y-6">
          {WF_RUNTIME_SETTING_GROUPS.map((g) => (
            <section
              key={g}
              id={`wf-settings-${g}`}
              aria-labelledby={`wf-settings-${g}-title`}
              className="overflow-hidden rounded-xl border border-neutral-200 bg-white"
            >
              <div className="px-6 pt-4 pb-3">
                <h2
                  id={`wf-settings-${g}-title`}
                  className="text-base font-semibold text-neutral-900"
                >
                  {WF_RUNTIME_SETTING_GROUP_INFO[g].title}
                </h2>
                <p className="mt-0.5 max-w-2xl text-sm text-neutral-500">
                  {WF_RUNTIME_SETTING_GROUP_INFO[g].intro}
                </p>
              </div>
              <div className="overflow-x-auto">
                <div className="min-w-[760px]">
                  <div
                    aria-hidden="true"
                    className="grid grid-cols-[minmax(0,1fr)_176px_232px_36px] gap-6 border-t border-neutral-200 bg-neutral-50 px-6 py-2 text-[11px] font-semibold tracking-wider text-neutral-500 uppercase"
                  >
                    <span>Setting</span>
                    <span>Value</span>
                    <span>Range</span>
                    <span />
                  </div>
                  {rows
                    .filter((r) => r.def.group === g)
                    .map((r) => (
                      <SettingRow
                        key={r.def.key}
                        row={r}
                        onText={(text) => {
                          setTexts((t) => ({ ...t, [r.def.key]: text }))
                          const parsed = parseText(r.def, text)
                          if (parsed != null) {
                            setValues((v) => ({ ...v, [r.def.key]: parsed }))
                          }
                        }}
                        onSet={(value) => setValue(r.def.key, value)}
                      />
                    ))}
                </div>
              </div>
            </section>
          ))}

          <FixedInCode />
        </div>
      </div>

      {changed.length > 0 ? (
        <div className="sticky bottom-4 z-10 flex flex-wrap items-center gap-3 rounded-xl bg-neutral-900 px-4 py-3 text-white shadow-lg">
          <span className="flex-1 text-sm">
            <strong className="font-semibold">
              {changed.length} unsaved change{changed.length === 1 ? '' : 's'}
            </strong>
            {errors.length > 0 || warnings.length > 0 ? (
              <span className="text-neutral-300">
                {errors.length > 0 ? ` · ${errors.length} error` : ''}
                {warnings.length > 0
                  ? ` · ${warnings.length} outside suggested range`
                  : ''}
              </span>
            ) : null}
          </span>
          <Button
            variant="outline"
            className="border-neutral-600 text-white hover:bg-neutral-800"
            onClick={discard}
          >
            Discard
          </Button>
          <Button
            className="bg-white text-neutral-900 hover:bg-neutral-100"
            disabled={errors.length > 0}
            onClick={() => setReviewing(true)}
          >
            Review &amp; save
          </Button>
          {errors.length > 0 ? (
            <span className="basis-full text-xs text-neutral-300">
              Fix the errors above to continue.
            </span>
          ) : null}
        </div>
      ) : null}

      <ReviewDialog
        open={reviewing}
        onClose={() => setReviewing(false)}
        rows={changed}
        before={dto.settings}
      />
    </>
  )
}

function SettingRow({
  row,
  onText,
  onSet,
}: {
  row: RowState
  onText: (text: string) => void
  onSet: (value: number | null) => void
}) {
  const { def, value, text, changed, issue } = row
  const isDefault = value === def.default
  const inputId = `wf-setting-input-${def.key}`
  const tone =
    issue?.level === 'error'
      ? 'error'
      : issue?.level === 'warning' && changed
        ? 'warn'
        : 'none'
  return (
    <div
      id={`wf-setting-${def.key}`}
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_176px_232px_36px] items-start gap-6 border-t border-neutral-200 px-6 py-4',
        tone === 'error' && 'bg-red-50/60',
        tone === 'warn' && 'bg-amber-50/60',
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={inputId} className="text-sm font-medium text-neutral-900">
            {def.label}
          </label>
          {changed ? (
            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-1.5 text-[11px] font-medium text-indigo-700">
              Changed
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 text-sm text-neutral-500">{def.description}</p>
        {issue && tone !== 'none' ? (
          <p
            className={cn(
              'mt-2 flex gap-1.5 text-sm font-medium',
              tone === 'error' ? 'text-red-700' : 'text-amber-800',
            )}
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{issue.message}</span>
          </p>
        ) : null}
      </div>

      <div>
        {def.nullable ? (
          <label className="mb-2 flex cursor-pointer items-center gap-2 text-sm text-neutral-600">
            <input
              type="checkbox"
              role="switch"
              checked={value != null}
              onChange={(e) => onSet(e.target.checked ? def.suggested.min : null)}
              className="size-4 accent-neutral-900"
            />
            {value == null ? 'Off — no limit' : 'On'}
          </label>
        ) : null}
        {value != null || !def.nullable ? (
          <div
            className={cn(
              'flex h-9 overflow-hidden rounded-md border bg-white',
              tone === 'error'
                ? 'border-red-500 ring-3 ring-red-500/15'
                : tone === 'warn'
                  ? 'border-amber-600 ring-3 ring-amber-600/15'
                  : changed
                    ? 'border-indigo-300'
                    : 'border-neutral-300',
            )}
          >
            <input
              id={inputId}
              inputMode="decimal"
              value={text}
              onChange={(e) => onText(e.target.value)}
              aria-invalid={tone === 'error' ? true : undefined}
              className="min-w-0 flex-1 bg-transparent px-2.5 font-mono text-sm outline-none"
            />
            <span className="border-l border-neutral-200 bg-neutral-50 px-2.5 text-xs leading-[34px] text-neutral-500">
              {unitLabel(def)}
            </span>
          </div>
        ) : null}
        <p className="mt-1 text-xs text-neutral-500">Default {fmt(def, def.default)}</p>
      </div>

      <RangeBar def={def} value={value} tone={tone} />

      <button
        type="button"
        aria-label={`Reset ${def.label} to default`}
        title="Reset to default"
        disabled={isDefault}
        onClick={() => onSet(def.default)}
        className="flex size-9 items-center justify-center rounded-md border border-neutral-300 text-neutral-500 hover:bg-neutral-100 disabled:border-transparent disabled:text-neutral-300"
      >
        <RotateCcw className="size-4" />
      </button>
    </div>
  )
}

function RangeBar({
  def,
  value,
  tone,
}: {
  def: WfRuntimeSettingDef
  value: number | null
  tone: 'error' | 'warn' | 'none'
}) {
  const left = pos(def, def.suggested.min)
  const right = pos(def, def.suggested.max)
  const dot =
    tone === 'error' ? 'bg-red-600' : tone === 'warn' ? 'bg-amber-600' : 'bg-indigo-600'
  return (
    <div className="pt-1.5" aria-hidden="true">
      <div className="relative h-2 rounded-full bg-neutral-200">
        <span
          className="absolute inset-y-0 rounded-full bg-indigo-200"
          style={{ left: `${left}%`, width: `${right - left}%` }}
        />
        {def.default != null ? (
          <span
            className="absolute -top-[3px] h-3.5 w-0.5 rounded bg-neutral-500"
            style={{ left: `${pos(def, def.default)}%` }}
          />
        ) : null}
        {value != null ? (
          <span
            className={cn(
              'absolute -top-1 -ml-2 size-4 rounded-full border-2 border-white shadow',
              dot,
            )}
            style={{ left: `${pos(def, value)}%` }}
          />
        ) : null}
      </div>
      <p className="mt-2 text-xs text-neutral-500">
        Suggested{' '}
        <strong className="font-semibold text-neutral-900">
          {fmt(def, def.suggested.min)} – {fmt(def, def.suggested.max)}
        </strong>
      </p>
      <p className="text-xs text-neutral-400">
        Allowed {fmt(def, def.min)} – {fmt(def, def.max)}
      </p>
    </div>
  )
}

function FixedInCode() {
  return (
    <section
      id="wf-settings-fixed"
      aria-labelledby="wf-settings-fixed-title"
      className="overflow-hidden rounded-xl border border-neutral-200 bg-white"
    >
      <div className="px-6 pt-4 pb-3">
        <h2 id="wf-settings-fixed-title" className="text-base font-semibold text-neutral-900">
          Fixed in code
        </h2>
        <p className="mt-0.5 max-w-2xl text-sm text-neutral-500">
          Shown for reference. These are validated when a workflow is
          published, owned by the host, or too low-level to be worth changing.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <thead>
            <tr className="bg-neutral-50 text-left text-[11px] tracking-wider text-neutral-500 uppercase">
              <th scope="col" className="border-t border-neutral-200 px-6 py-2 font-semibold">
                Limit
              </th>
              <th scope="col" className="border-t border-neutral-200 px-3 py-2 font-semibold">
                Value
              </th>
              <th scope="col" className="border-t border-neutral-200 px-6 py-2 pl-3 font-semibold">
                Why it&apos;s fixed
              </th>
            </tr>
          </thead>
          <tbody>
            {FIXED.map((f) => (
              <tr key={f.name}>
                <th
                  scope="row"
                  className="border-t border-neutral-200 px-6 py-3 text-left align-top font-medium text-neutral-900"
                >
                  {f.name}
                </th>
                <td className="border-t border-neutral-200 px-3 py-3 align-top font-mono text-xs whitespace-nowrap">
                  {f.value}
                </td>
                <td className="border-t border-neutral-200 px-6 py-3 pl-3 align-top text-neutral-500">
                  {f.why}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function ReviewDialog({
  open,
  onClose,
  rows,
  before,
}: {
  open: boolean
  onClose: () => void
  rows: RowState[]
  before: WfRuntimeSettings
}) {
  const { Button } = useWfComponents()
  const update = useUpdateRuntimeSettings()
  const save = () => {
    update.mutate(
      { values: Object.fromEntries(rows.map((r) => [r.def.key, r.value])) },
      { onSuccess: onClose },
    )
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Save ${rows.length} timeout change${rows.length === 1 ? '' : 's'}?`}
      panelClassName="w-full max-w-xl overflow-hidden rounded-xl bg-white shadow-2xl"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Back to editing
          </Button>
          <Button onClick={save} disabled={update.isPending}>
            {update.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 p-5">
        <div className="overflow-hidden rounded-lg border border-neutral-200">
          {rows.map((r, i) => (
            <div
              key={r.def.key}
              className={cn(
                'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-3.5 py-2.5',
                i > 0 && 'border-t border-neutral-200',
                r.issue?.level === 'warning' && 'bg-amber-50',
              )}
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-neutral-900">{r.def.label}</p>
                <p className="text-xs text-neutral-500">
                  {WF_RUNTIME_SETTING_GROUP_INFO[r.def.group].title}
                </p>
              </div>
              <div className="flex items-center gap-2 font-mono text-sm whitespace-nowrap">
                <span className="text-neutral-500 line-through">
                  {fmt(r.def, before[r.def.key])}
                </span>
                <ArrowRight className="size-3.5 text-neutral-400" aria-label="changes to" />
                <span className="font-medium text-neutral-900">{fmt(r.def, r.value)}</span>
              </div>
              {r.issue?.level === 'warning' ? (
                <p className="col-span-2 text-xs font-medium text-amber-800">
                  {r.issue.message}
                </p>
              ) : null}
            </div>
          ))}
        </div>
        <p className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
          Applies to runs started after you save. Runs already in flight keep
          the values they started with, and nodes with their own execution
          policy are unaffected. The change is recorded in Activity.
        </p>
        {update.error ? (
          <p className="text-sm text-red-700">{update.error.message}</p>
        ) : null}
      </div>
    </Modal>
  )
}
