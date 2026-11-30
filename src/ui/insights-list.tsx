import { Lightbulb } from 'lucide-react'
import { useState, type FormEvent } from 'react'

import type { WfInsightRow } from '../server/protocol'

import { cn } from './cn'
import { useWfComponents } from './context'
import { formatTimestamp } from './cost'
import { Segmented } from './filters'
import {
  useCreateInsight,
  useInsights,
  useSetInsightArchived,
} from './hooks-insights'
import { QueryState } from './query-state'
import { useDebounced } from './use-debounced'

// Insights: questions someone wants an agent to investigate and write up. Today
// the page only RECORDS them — nothing runs — so the requests themselves show
// what the investigating agent will need. Mounted as a WfApp section.

type Scope = 'all' | 'mine' | 'archived'

const SCOPE_OPTIONS: { value: Scope; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'mine', label: 'Mine' },
  { value: 'archived', label: 'Archived' },
]

// Shown on an empty list; clicking one fills the composer as a starting point.
const EXAMPLES = [
  'Why did a workflow get slower, and which change caused it?',
  'What do thumbs-down answers have in common?',
  'Could a cheaper model do this agent’s job without hurting quality?',
]

export type InsightsListProps = { className?: string }

export function InsightsList({ className }: InsightsListProps) {
  const [scope, setScope] = useState<Scope>('all')
  const [search, setSearch] = useState('')
  const [prompt, setPrompt] = useState('')
  const debouncedSearch = useDebounced(search, 250)

  const query = useInsights({
    archived: scope === 'archived',
    mine: scope === 'mine',
    search: debouncedSearch.trim() || undefined,
  })
  const filtered = scope !== 'all' || debouncedSearch.trim().length > 0

  return (
    <div className={cn('mx-auto max-w-4xl space-y-5 p-6', className)}>
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-orange-50 text-orange-700">
          <Lightbulb className="size-5" />
        </span>
        <div>
          <h1 className="text-lg font-semibold text-neutral-900">Insights</h1>
          <p className="text-sm text-neutral-500">
            Questions you want an agent to investigate and write up. Describe
            the goal in plain words — insights don&apos;t run yet; we&apos;re
            collecting them to learn what to build.
          </p>
        </div>
      </div>

      <InsightComposer prompt={prompt} onPromptChange={setPrompt} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Show"
          options={SCOPE_OPTIONS}
          value={scope}
          onChange={setScope}
        />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search insights…"
          aria-label="Search insights"
          className="h-8 w-56 rounded-md border border-neutral-300 bg-transparent px-3 text-sm outline-none focus:border-neutral-500"
        />
      </div>

      <QueryState
        query={query}
        isEmpty={(rows) => !rows?.length}
        empty={
          filtered ? (
            <p className="rounded-lg border py-12 text-center text-sm text-neutral-500">
              No insights match.
            </p>
          ) : (
            <EmptyInsights onPick={setPrompt} />
          )
        }
      >
        {(rows) => (
          <div className="space-y-2">
            {rows.map((row) => (
              <InsightItem key={row.id} row={row} />
            ))}
          </div>
        )}
      </QueryState>
    </div>
  )
}

function InsightComposer({
  prompt,
  onPromptChange,
}: {
  prompt: string
  onPromptChange: (value: string) => void
}) {
  const { Button, Label, Textarea, Input } = useWfComponents()
  const [expectedOutput, setExpectedOutput] = useState('')
  const create = useCreateInsight()
  const canSubmit = prompt.trim().length > 0 && !create.isPending

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    create.mutate(
      { prompt, expectedOutput: expectedOutput.trim() || null },
      {
        onSuccess: () => {
          onPromptChange('')
          setExpectedOutput('')
        },
      },
    )
  }

  return (
    <form
      onSubmit={submit}
      className="space-y-3 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm"
    >
      <Label htmlFor="wf-insight-prompt">What do you want to understand?</Label>
      <Textarea
        id="wf-insight-prompt"
        rows={4}
        value={prompt}
        onChange={(e) => onPromptChange(e.target.value)}
        placeholder="e.g. Which tools do our agents call that never make it into the final answer? I want a list per agent and an estimate of the wasted cost."
      />
      <details className="text-sm text-neutral-600">
        <summary className="cursor-pointer">
          Add what a useful answer looks like (optional)
        </summary>
        <div className="space-y-1 pt-2">
          <Label htmlFor="wf-insight-expected">Useful answer</Label>
          <Input
            id="wf-insight-expected"
            value={expectedOutput}
            onChange={(e) => setExpectedOutput(e.target.value)}
            placeholder="A ranked table, a yes/no with evidence, a weekly digest…"
          />
        </div>
      </details>
      {create.error ? (
        <p className="text-sm text-red-700">{create.error.message}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-neutral-500">
          Saved as a request. Nothing runs yet.
        </span>
        <Button type="submit" disabled={!canSubmit}>
          {create.isPending ? 'Recording…' : 'Record insight'}
        </Button>
      </div>
    </form>
  )
}

function EmptyInsights({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-neutral-200 p-8 text-center">
      <p className="text-sm text-neutral-500">
        No insights yet. Write down a question you&apos;d hand to an analyst for
        an afternoon — or start from one of these:
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            onClick={() => onPick(example)}
            className="rounded-full border border-neutral-200 bg-white px-3 py-1.5 text-xs text-neutral-700 hover:border-neutral-400"
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  )
}

function InsightItem({ row }: { row: WfInsightRow }) {
  const { Button } = useWfComponents()
  const setArchived = useSetInsightArchived()
  const archived = row.archivedAt != null
  const { title, rest } = splitTitle(row.prompt)

  return (
    <div className="flex items-start gap-3 rounded-lg border border-neutral-200 bg-white px-4 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-semibold text-neutral-900">{title}</p>
        {rest ? (
          <p className="whitespace-pre-line text-sm text-neutral-600">{rest}</p>
        ) : null}
        {row.expectedOutput ? (
          <p className="text-sm text-neutral-600">
            <span className="text-neutral-500">Useful answer: </span>
            {row.expectedOutput}
          </p>
        ) : null}
        <p className="pt-1 text-xs text-neutral-500">
          {row.createdByLabel ?? 'Unknown'} · {formatTimestamp(row.createdAt)}
        </p>
      </div>
      <Button
        variant="ghost"
        size="sm"
        disabled={setArchived.isPending}
        onClick={() => setArchived.mutate({ id: row.id, archived: !archived })}
      >
        {archived ? 'Restore' : 'Archive'}
      </Button>
    </div>
  )
}

// The first sentence (or line) reads as the heading; the remainder is the body.
// A prompt with no break shows whole as the heading.
function splitTitle(prompt: string): { title: string; rest: string } {
  const text = prompt.trim()
  const match = /^(.+?[.?!])(?=\s|$)|^(.+?)\n/s.exec(text)
  const title = (match?.[1] ?? match?.[2] ?? text).trim()
  return { title, rest: text.slice(title.length).trim() }
}
