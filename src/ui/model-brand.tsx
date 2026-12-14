import { cn } from './cn'
import { getProvider, ProviderLogo } from './evals/provider-logos'

// A best-effort vendor tag for a model, used to render a colored logomark next
// to a model name (in the model picker and anywhere models are listed).

export type ModelBrand =
  | 'openai'
  | 'anthropic'
  | 'venice'
  | 'openrouter'
  | 'google'
  | 'meta'
  | 'mistral'
  | 'qwen'
  | 'deepseek'

/**
 * Colored monogram fallback for vendors we don't ship a real logo for. Brands
 * with a logomark (openai, anthropic, venice, openrouter) are handled by
 * ProviderLogo in BrandMark below and never hit this table.
 */
const BRAND_MARK: Partial<
  Record<ModelBrand, { label: string; className: string }>
> = {
  google: { label: 'G', className: 'bg-blue-100 text-blue-700' },
  meta: { label: 'M', className: 'bg-indigo-100 text-indigo-700' },
  mistral: { label: 'Mi', className: 'bg-rose-100 text-rose-700' },
  qwen: { label: 'Qw', className: 'bg-purple-100 text-purple-700' },
  deepseek: { label: 'Ds', className: 'bg-cyan-100 text-cyan-700' },
}

export function BrandMark({
  brand,
  fallback,
}: {
  brand?: ModelBrand | null
  /** Text (e.g. the model name) to derive a neutral mark from when brand is unknown. */
  fallback?: string
}) {
  // Prefer the real vendor logomark when we have one.
  const provider = getProvider(brand)
  if (provider) return <ProviderLogo id={provider.id} />

  const b = brand ? BRAND_MARK[brand] : undefined
  const label = b?.label ?? (fallback?.trim()?.slice(0, 2) || '··')
  return (
    <span
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded text-[10px] font-bold',
        b?.className ?? 'bg-neutral-100 text-neutral-500',
      )}
    >
      {label}
    </span>
  )
}

/**
 * Best-effort vendor guess from a model id/name, so a bare model option (which
 * carries no brand) still gets a colored mark. Returns undefined when nothing
 * matches — the caller then renders a neutral fallback.
 */
export function inferModelBrand(idOrLabel: string): ModelBrand | undefined {
  const t = idOrLabel.toLowerCase()
  if (t.includes('claude') || t.includes('anthropic')) return 'anthropic'
  if (t.includes('gpt') || t.includes('openai') || /\bo[134]\b/.test(t)) return 'openai'
  if (t.includes('venice')) return 'venice'
  if (t.includes('openrouter')) return 'openrouter'
  if (t.includes('gemini') || t.includes('google')) return 'google'
  if (t.includes('llama') || t.includes('meta')) return 'meta'
  if (t.includes('qwen')) return 'qwen'
  if (t.includes('deepseek')) return 'deepseek'
  if (t.includes('mistral') || t.includes('mixtral')) return 'mistral'
  return undefined
}
