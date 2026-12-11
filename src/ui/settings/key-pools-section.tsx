import { Check, KeyRound, Plus, Star, Trash2 } from 'lucide-react'
import { useState } from 'react'

import {
  KEY_POOL_ID_PATTERN,
  wfKeyPoolsSchema,
  type WfKeyPool,
  type WfKeyPools,
} from '../../engine/key-pools'
import type { WfCredential } from '../../engine/key-pools'
import type { WfKeyPoolsDTO } from '../../server/protocol'
import { cn } from '../cn'
import { useWfComponents } from '../context'
import { formatTimestamp } from '../cost'
import { useKeyPools, useUpdateKeyPools } from '../hooks-settings'
import { QueryState } from '../query-state'

// Settings › API key pools. A pool is a named set of the host's provider
// credentials (by label; the secrets stay with the host). Workflows and agents
// name a pool; the default serves everything that names none. A pool with
// several keys spreads requests across them. See `engine/key-pools`.

export function KeyPoolsSection() {
  const query = useKeyPools()
  return (
    <section id="wf-settings-key-pools" className="space-y-3">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
          <KeyRound className="size-5" />
        </span>
        <div className="max-w-3xl">
          <h2 className="text-lg font-semibold text-neutral-900">
            API key pools
          </h2>
          <p className="text-sm text-neutral-500">
            Which provider API keys serve model calls. An agent&apos;s pool
            wins over its workflow&apos;s; anything that names neither uses the
            default. A pool with several keys sends each request on the key
            with the most room, so it adds their rate limits together.
          </p>
        </div>
      </div>
      <QueryState query={query}>
        {(dto) => { return dto.credentials ? (
            <KeyPoolsEditor key={dto.updatedAt ?? 0} dto={dto} />
          ) : (
            <p className="rounded-lg border border-neutral-200 bg-neutral-50 px-4 py-3 text-sm text-neutral-600">
              Key pools are off: this host lists no credentials
              (<code>WfSdkConfig.listCredentials</code>). Every call uses the
              host&apos;s own key.
            </p>
          ) }
        }
      </QueryState>
    </section>
  )
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 40)
}

function KeyPoolsEditor({ dto }: { dto: WfKeyPoolsDTO }) {
  const { Button, Input } = useWfComponents()
  const update = useUpdateKeyPools()
  const credentials = dto.credentials ?? []
  const [draft, setDraft] = useState<WfKeyPools>(dto.keyPools)
  const [newName, setNewName] = useState('')

  const changed = JSON.stringify(draft) !== JSON.stringify(dto.keyPools)
  const parsed = wfKeyPoolsSchema.safeParse(draft)
  const error = parsed.success ? null : parsed.error.issues[0]?.message

  const setPool = (id: string, patch: Partial<WfKeyPool>) => {
    setDraft((d) => ({
      ...d,
      pools: d.pools.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }))
  }
  const removePool = (id: string) => {
    setDraft((d) => ({
      pools: d.pools.filter((p) => p.id !== id),
      defaultPoolId: d.defaultPoolId === id ? null : d.defaultPoolId,
    }))
  }
  const newId = slugify(newName)
  const canAdd =
    KEY_POOL_ID_PATTERN.test(newId) && !draft.pools.some((p) => p.id === newId)
  const addPool = () => {
    if (!canAdd) return
    setDraft((d) => ({
      pools: [
        ...d.pools,
        {
          id: newId,
          name: newName.trim(),
          credentials: credentials[0] ? [credentials[0].label] : [],
        },
      ],
      // The first pool becomes the default, which is what a workspace with
      // one pool means.
      defaultPoolId: d.defaultPoolId ?? (d.pools.length === 0 ? newId : null),
    }))
    setNewName('')
  }

  return (
    <div className="space-y-3">
      {dto.updatedAt ? (
        <p className="text-xs text-neutral-500">
          Last saved {formatTimestamp(dto.updatedAt)}.
        </p>
      ) : null}

      {credentials.length === 0 ? (
        <p className="text-sm text-neutral-600">
          The host lists no credentials yet.
        </p>
      ) : null}

      {draft.pools.length === 0 ? (
        <p className="rounded-lg border border-dashed border-neutral-300 px-4 py-3 text-sm text-neutral-600">
          No pools yet: every call uses the host&apos;s own key. Add one to
          choose keys per workflow or agent.
        </p>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {draft.pools.map((pool) => (
            <PoolCard
              key={pool.id}
              pool={pool}
              credentials={credentials}
              isDefault={draft.defaultPoolId === pool.id}
              onChange={(patch) => setPool(pool.id, patch)}
              onMakeDefault={() => {
                setDraft((d) => ({ ...d, defaultPoolId: pool.id }))
              }}
              onRemove={() => removePool(pool.id)}
            />
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="max-w-xs"
          placeholder="New pool name, e.g. Bulk import"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addPool()
          }}
        />
        <Button variant="outline" disabled={!canAdd} onClick={addPool}>
          <Plus className="size-4" /> Add pool
        </Button>
      </div>

      {draft.pools.length > 0 && !draft.defaultPoolId ? (
        <p className="text-sm text-amber-800">
          No default pool: anything that names no pool uses the host&apos;s own
          key.
        </p>
      ) : null}
      <p className="text-xs text-neutral-500">
        Deleting a pool is safe: workflows and agents that named it fall back to
        the default. Changes apply to runs started after you save.
      </p>

      {changed ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-neutral-200 bg-white px-4 py-3 shadow-sm">
          <span className="text-sm font-medium text-neutral-900">
            Unsaved key pool changes
          </span>
          {error ? <span className="text-sm text-red-700">{error}</span> : null}
          {update.error ? (
            <span className="text-sm text-red-700">{update.error.message}</span>
          ) : null}
          <div className="ml-auto flex gap-2">
            <Button
              variant="outline"
              disabled={update.isPending}
              onClick={() => setDraft(dto.keyPools)}
            >
              Discard
            </Button>
            <Button
              disabled={Boolean(error) || update.isPending}
              onClick={() => update.mutate({ keyPools: draft })}
            >
              {update.isPending ? 'Saving…' : 'Save pools'}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * One pool: its name and id, whether it is the default, and which of the
 * host's keys it holds. Keys are toggle chips rather than checkboxes so the
 * selection reads at a glance; the count under them is the pool's rate-limit
 * multiple, which is the reason to add a key at all.
 */
function PoolCard({
  pool,
  credentials,
  isDefault,
  onChange,
  onMakeDefault,
  onRemove,
}: {
  pool: WfKeyPool
  credentials: WfCredential[]
  isDefault: boolean
  onChange: (patch: Partial<WfKeyPool>) => void
  onMakeDefault: () => void
  onRemove: () => void
}) {
  const selected = pool.credentials.length
  // A label the host no longer lists still counts until it is removed, so it
  // is shown (and can be toggled off) rather than silently kept.
  const known = new Set(credentials.map((c) => c.label))
  const chips: WfCredential[] = [
    ...credentials,
    ...pool.credentials
      .filter((label) => !known.has(label))
      .map((label) => ({ label, providerId: '', hint: 'not on this host' })),
  ]
  const toggle = (label: string) => {
    const on = pool.credentials.includes(label)
    onChange({
      credentials: on
        ? pool.credentials.filter((l) => l !== label)
        : [...pool.credentials, label],
    })
  }

  return (
    <div
      className={cn(
        'flex flex-col rounded-xl border bg-white shadow-sm transition-colors',
        isDefault ? 'border-indigo-200 ring-1 ring-indigo-100' : 'border-neutral-200',
      )}
    >
      <div className="flex items-start gap-3 border-b border-neutral-100 px-4 pt-3 pb-2.5">
        <span
          className={cn(
            'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg',
            isDefault ? 'bg-indigo-50 text-indigo-600' : 'bg-neutral-100 text-neutral-500',
          )}
        >
          <KeyRound className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          {/* A raw input: the injected Input can't be restyled to sit flush
              as a heading. */}
          <input
            aria-label={`Name of pool ${pool.id}`}
            value={pool.name}
            onChange={(e) => onChange({ name: e.target.value })}
            className="-mx-1.5 w-full rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-semibold text-neutral-900 outline-none hover:border-neutral-200 focus:border-neutral-400"
          />
          <div className="mt-0.5 flex items-center gap-2">
            <code className="rounded bg-neutral-100 px-1.5 py-px font-mono text-[11px] text-neutral-600">
              {pool.id}
            </code>
            {isDefault ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2 py-px text-[11px] font-medium text-indigo-700">
                <Star className="size-3 fill-current" /> Default
              </span>
            ) : (
              <button
                type="button"
                onClick={onMakeDefault}
                className="rounded-full px-2 py-px text-[11px] font-medium text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800"
              >
                Make default
              </button>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label={`Delete pool ${pool.name}`}
          title="Delete pool"
          onClick={onRemove}
          className="rounded-md p-1.5 text-neutral-400 hover:bg-red-50 hover:text-red-600"
        >
          <Trash2 className="size-4" />
        </button>
      </div>

      <div className="flex-1 space-y-2 px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[11px] font-semibold tracking-wider text-neutral-500 uppercase">
            Keys
          </span>
          <span
            className={cn(
              'text-xs',
              selected === 0 ? 'font-medium text-red-700' : 'text-neutral-500',
            )}
          >
            {selected === 0
              ? 'Pick at least one key'
              : selected === 1
                ? '1 key · one key’s rate limit'
                : `${selected} keys · ${selected}× one key’s rate limit`}
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {chips.map((cr) => {
            const on = pool.credentials.includes(cr.label)
            const missing = !known.has(cr.label)
            return (
              <button
                key={cr.label}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(cr.label)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                  on && !missing && 'border-indigo-300 bg-indigo-50 text-indigo-900',
                  on && missing && 'border-amber-300 bg-amber-50 text-amber-900',
                  !on && 'border-neutral-200 bg-white text-neutral-600 hover:border-neutral-300 hover:bg-neutral-50',
                )}
              >
                <span
                  className={cn(
                    'flex size-3.5 items-center justify-center rounded-full',
                    on ? 'bg-current' : 'border border-neutral-300',
                  )}
                >
                  {on ? <Check className="size-2.5 text-white" strokeWidth={3} /> : null}
                </span>
                <span className="font-mono font-medium">{cr.label}</span>
                {cr.hint ? (
                  <span className={cn('font-mono', on ? 'opacity-60' : 'text-neutral-400')}>
                    {cr.hint}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
