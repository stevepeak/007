import { CircleX, Wrench } from 'lucide-react'

import type { WorkflowGraph } from '../../engine'
import { firstLine } from '../../engine/text'

import type { RunErrorRow } from './run-errors'

// The run dock's Errors tab: every failed step and every failed tool call, one
// row each. A row selects its node and opens its trace in Inspect.

export function RunErrorsList({
  rows,
  graph,
  onInspect,
}: {
  rows: RunErrorRow[]
  graph: WorkflowGraph | null
  onInspect: (row: RunErrorRow) => void
}) {
  if (rows.length === 0) {
    return <p className="text-xs text-neutral-500">No errors in this run.</p>
  }
  const labelOf = (nodeId: string, nodeKind: string) => {
    return graph?.nodes.find((n) => n.id === nodeId)?.label ?? nodeKind
  }
  return (
    <ul className="divide-y divide-neutral-100">
      {rows.map((row) => (
        <li key={row.key}>
          <button
            type="button"
            onClick={() => onInspect(row)}
            title={row.message}
            className="flex w-full items-start gap-2 px-1 py-1.5 text-left text-xs hover:bg-neutral-50"
          >
            {row.kind === 'tool' ? (
              <Wrench className="mt-0.5 size-3.5 shrink-0 text-red-500" />
            ) : (
              <CircleX className="mt-0.5 size-3.5 shrink-0 text-red-500" />
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="font-medium text-neutral-700">
                  {labelOf(row.nodeId, row.nodeKind)}
                </span>
                {row.itemIndex != null ? (
                  <span className="text-[11px] text-neutral-400 tabular-nums">
                    item {row.itemIndex + 1}
                  </span>
                ) : null}
                <span className="text-[11px] text-neutral-400">
                  {row.kind === 'tool'
                    ? `tool call · ${row.toolName}`
                    : 'step failed'}
                </span>
              </span>
              <span className="block truncate text-red-700">
                {firstLine(row.message)}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}
