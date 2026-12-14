import {
  Braces,
  Eye,
  Globe,
  Lock,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react'
import type { MouseEvent, ReactNode } from 'react'

import type {
  ModelCapabilities,
  WfEvalRunSummary,
} from '../../server/protocol'
import { agentColor, agentIcon } from '../agent-appearance'
import { cn } from '../cn'
import { formatDurationMs, formatTimestamp } from '../cost'
import { EmptyState } from '../empty-state'
import { isEvalRunInFlight, useAgents, useEvalRuns } from '../hooks'
import { useOpenAsset } from '../nav'
import { RunStatusBadge } from '../runs/run-status'
import type { WfCrumb } from '../shell'
import { Tooltip } from '../tooltip'

// Small presentational bits shared across the Evals catalog, set, sample, and
// check pages. All real-data — nothing here depends on the (deleted) mock store.

export function PassRate({
  passed,
  total,
}: {
  passed: number
  total: number
}) {
  const ok = total > 0 && passed === total
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums',
        ok ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700',
      )}
    >
      {passed}/{total}
      <span className="ml-1">{ok ? '✓' : '✗'}</span>
    </span>
  )
}

/** Judge-only score, 0..1. Renders "—" when there are no scored checks. */
export function Score({ value }: { value: number | null }) {
  return (
    <span className="text-sm tabular-nums text-neutral-700">
      {value == null ? '—' : value.toFixed(2)}
    </span>
  )
}

// ── Model capability badges ──────────────────────────────────────────────────
// Compact icon pills for what a model supports (tool calling, reasoning, vision,
// structured output, provider-side web search). Shown on the Models page and in the model picker. Icons
// only (with a title tooltip) so a row of them stays narrow.

const CAPABILITY_META = [
  { key: 'tools', label: 'Tool calling', icon: Wrench },
  { key: 'reasoning', label: 'Reasoning', icon: Sparkles },
  { key: 'vision', label: 'Vision', icon: Eye },
  { key: 'structuredOutput', label: 'Structured output', icon: Braces },
  { key: 'webSearch', label: 'Web search', icon: Globe },
  { key: 'private', label: 'Private (zero retention)', icon: ShieldCheck },
  { key: 'e2ee', label: 'End-to-end encrypted', icon: Lock },
] as const

export function CapabilityBadges({
  capabilities,
  className,
}: {
  capabilities: ModelCapabilities | undefined
  className?: string
}) {
  if (!capabilities) return null
  const shown = CAPABILITY_META.filter((c) => capabilities[c.key])
  if (shown.length === 0) return null
  return (
    <span className={cn('inline-flex items-center gap-1', className)}>
      {shown.map(({ key, label, icon: Icon }) => (
        <Tooltip key={key} content={label}>
          <span className="inline-flex items-center rounded bg-neutral-100 p-0.5 text-neutral-500">
            <Icon className="size-3" />
          </span>
        </Tooltip>
      ))}
    </span>
  )
}

// Shared "test runs" table: When / [Agent] / Pass / Score / Duration columns
// over a list of eval runs. Clicking a row opens its report via `onOpenRun`. The
// first cell defaults to a timestamp + RunStatusBadge; pass `renderFirstCell`
// for a richer cell (e.g. the goals list's subtitle line). The Agent column only
// renders when `renderAgentCell` is given — a goal's own page already names it.
//
// Pass, Score and Duration read "—" while the run is in flight: `passed` only
// counts cells that have settled, so a partial tally would read as failures.
export function EvalRunsTable({
  runs,
  emptyMessage,
  loadingMessage,
  isLoading,
  onOpenRun,
  renderFirstCell,
  renderAgentCell,
}: {
  runs: WfEvalRunSummary[]
  emptyMessage: string
  loadingMessage?: string
  isLoading?: boolean
  onOpenRun: (runId: string, e: MouseEvent) => void
  renderFirstCell?: (run: WfEvalRunSummary) => ReactNode
  renderAgentCell?: (run: WfEvalRunSummary) => ReactNode
}) {
  // Takes `isLoading` as a PROP rather than owning a query, so there is no
  // query result here for `QueryState` to sequence — the caller has already
  // reduced its own to a list plus a flag.
  if (isLoading && loadingMessage) return <EmptyState message={loadingMessage} />
  if (runs.length === 0) return <EmptyState message={emptyMessage} />
  const cols = renderAgentCell
    ? 'grid-cols-[1fr_auto_auto_4rem_5rem]'
    : 'grid-cols-[1fr_auto_4rem_5rem]'
  return (
    <div className="overflow-hidden rounded-lg border border-neutral-200">
      <div
        className={cn(
          'grid items-center gap-4 border-b border-neutral-100 bg-neutral-50 px-4 py-2 text-[11px] font-medium uppercase tracking-wide text-neutral-400',
          cols,
        )}
      >
        <span>When</span>
        {renderAgentCell ? <span>Agent</span> : null}
        <span className="text-right">Pass</span>
        <span className="text-right">Score</span>
        <span className="text-right">Duration</span>
      </div>
      {runs.map((r) => {
        const inFlight = isEvalRunInFlight(r)
        return (
          <button
            key={r.id}
            type="button"
            onClick={(e) => onOpenRun(r.id, e)}
            className={cn(
              'grid w-full items-center gap-4 border-b border-neutral-100 px-4 py-3 text-left last:border-b-0 hover:bg-neutral-50',
              cols,
            )}
          >
            {renderFirstCell ? (
              renderFirstCell(r)
            ) : (
              <div className="flex items-center gap-2">
                <span className="text-sm text-neutral-700">
                  {formatTimestamp(r.createdAt)}
                </span>
                <RunStatusBadge status={r.status} />
              </div>
            )}
            {renderAgentCell ? renderAgentCell(r) : null}
            <div className="text-right">
              {inFlight ? (
                <Dash />
              ) : (
                <PassRate passed={r.passed} total={r.total} />
              )}
            </div>
            <div className="text-right">
              {inFlight ? <Dash /> : <Score value={r.score} />}
            </div>
            <div className="text-right text-sm tabular-nums text-neutral-700">
              {inFlight || r.startedAt == null || r.finishedAt == null ? (
                <Dash />
              ) : (
                formatDurationMs(r.finishedAt - r.startedAt)
              )}
            </div>
          </button>
        )
      })}
    </div>
  )
}

// The runs of one goal (eval set). A run spans one or more sets by `setIds` —
// there is no per-set run table — so these are filtered from the global
// history. Clicking a row opens the full run report.
export function GoalRunsTable({
  setId,
  emptyMessage,
}: {
  setId: string
  emptyMessage: string
}) {
  const open = useOpenAsset()
  const runsQuery = useEvalRuns()
  const runs = (runsQuery.data ?? []).filter((r) => r.setIds.includes(setId))
  return (
    <EvalRunsTable
      runs={runs}
      isLoading={runsQuery.isLoading}
      loadingMessage="Loading test runs…"
      emptyMessage={emptyMessage}
      onOpenRun={(id, e) => {
        return open(`evals/runs/${id}`, { newTab: e.metaKey || e.ctrlKey })
      }}
    />
  )
}

function Dash() {
  return <span className="text-sm text-neutral-400">—</span>
}

// The goal's target agent, as a breadcrumb crumb sitting right after the Goal
// crumb on the Sample / Test pages. The target lives on the goal (see the
// TargetRow on the goal page), but every sample and test is authored against
// it, so the trail names it too. Returns null until the agent list resolves.
export function useTargetAgentCrumb(
  targetId: string | undefined,
  targetVersion: number | null | undefined,
): WfCrumb | null {
  const agents = useAgents()
  const agent = agents.data?.find((a) => a.id === targetId)
  if (!targetId || !agent) return null
  return {
    separator: 'for',
    assetLabel: 'Agent',
    label:
      targetVersion == null ? agent.name : `${agent.name} v${targetVersion}`,
    to: `agents/${targetId}/edit`,
    icon: agentIcon(agent.icon),
    iconClassName: agentColor(agent.color).text,
  }
}
