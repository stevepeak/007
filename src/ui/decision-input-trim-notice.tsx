import { Scissors } from 'lucide-react'

import type { DecisionInputTrim } from '../engine'

// What a decision model was NOT shown. A decision whose input was cut to fit
// the model's limit still answers, so without this notice a reader tuning its
// thresholds would be tuning against text the model never saw.

/** The trim, or undefined — read off a step's `meta` or a preview result. */
export function readInputTrim(value: unknown): DecisionInputTrim | undefined {
  const trim = (value as { inputTrim?: unknown } | null | undefined)?.inputTrim
  if (trim == null || typeof trim !== 'object') return undefined
  return Array.isArray((trim as { values?: unknown }).values)
    ? (trim as DecisionInputTrim)
    : undefined
}

export function DecisionInputTrimNotice({ trim }: { trim: DecisionInputTrim }) {
  return (
    <div className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900">
      <div className="flex items-center gap-1.5 font-medium">
        <Scissors className="size-3.5 text-amber-600" />
        Input trimmed to fit the decision model
      </div>
      <p className="text-amber-800">
        The request was over the model's limit (~
        {trim.limitChars.toLocaleString('en-US')} characters), so the longest
        values were cut from the middle, keeping their start and end. The model
        answered on the trimmed text.
        {trim.retries > 0
          ? ` The model refused the first cut as still too large; it was cut ${trim.retries === 1 ? 'once more' : `${trim.retries} more times`}.`
          : null}
      </p>
      <ul className="space-y-0.5 font-mono text-[11px]">
        {trim.values.map((v) => (
          <li key={v.field}>
            {v.field === 'state' ? 'judged value' : `\${${v.field}}`}:{' '}
            {v.fromChars.toLocaleString('en-US')} →{' '}
            {v.toChars.toLocaleString('en-US')} chars
            {v.field !== 'state' && v.reads > 1
              ? ` · read by ${v.reads} questions`
              : null}
          </li>
        ))}
      </ul>
    </div>
  )
}
