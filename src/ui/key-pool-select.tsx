import { useWfComponents } from './context'
import { useKeyPools } from './hooks-settings'

// One picker for "which API key pool", used wherever a pool can be named: an
// agent's config, a workflow's trigger, the playground and an eval launch. The
// empty option means "don't name one here" and says what that falls back to,
// because the fallback differs by place (the workflow's pool, the agent's own,
// the workspace default). Renders nothing when the host has key pools off.

export type KeyPoolSelectProps = {
  value: string | undefined
  onChange: (value: string | undefined) => void
  /** What an unset value falls back to, e.g. "The workflow's pool". */
  inheritLabel: string
  id?: string
  disabled?: boolean
  className?: string
}

export function KeyPoolSelect({
  value,
  onChange,
  inheritLabel,
  id,
  disabled,
  className,
}: KeyPoolSelectProps) {
  const { Select } = useWfComponents()
  const query = useKeyPools()
  const dto = query.data
  if (!dto?.credentials) return null
  const { pools, defaultPoolId } = dto.keyPools
  // A stored id that names no pool still shows, so it can be seen and cleared.
  const missing = value && !pools.some((p) => p.id === value)
  return (
    <Select
      id={id}
      className={className}
      disabled={disabled}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || undefined)}
    >
      <option value="">{inheritLabel}</option>
      {pools.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
          {p.id === defaultPoolId ? ' (default)' : ''} · {p.credentials.length}{' '}
          key{p.credentials.length === 1 ? '' : 's'}
        </option>
      ))}
      {missing ? (
        <option value={value}>{value} (deleted, uses the fallback)</option>
      ) : null}
    </Select>
  )
}

/** True when the host lists credentials, i.e. key pools are on. */
export function useKeyPoolsEnabled(): boolean {
  return Boolean(useKeyPools().data?.credentials)
}
