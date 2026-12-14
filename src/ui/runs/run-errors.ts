import { agentToolErrors } from '../../engine/tool-errors'
import type { WfRunStepDTO } from '../../server/protocol'

// Pure derivation for the run dock's Errors tab: every failure the run
// recorded, in step order. Two kinds — a step that failed outright, and a tool
// call that failed inside an agent step that itself completed. The second kind
// is otherwise visible only by opening that step's trace.

export type RunErrorRow = {
  key: string
  kind: 'step' | 'tool'
  nodeId: string
  nodeKind: string
  itemIndex: number | null
  /** The failed tool, for a `tool` row. */
  toolName?: string
  message: string
}

export function collectRunErrors(args: {
  steps: WfRunStepDTO[]
}): RunErrorRow[] {
  const rows: RunErrorRow[] = []
  const ordered = [...args.steps].sort((a, b) => a.cursor - b.cursor)
  for (const step of ordered) {
    const base = {
      nodeId: step.nodeId,
      nodeKind: step.nodeKind,
      itemIndex: step.itemIndex,
    }
    for (const [i, e] of agentToolErrors({ meta: step.meta }).entries()) {
      rows.push({
        ...base,
        key: `${step.cursor}:tool:${i}`,
        kind: 'tool',
        toolName: e.toolName,
        message: e.error,
      })
    }
    if (step.error) {
      rows.push({
        ...base,
        key: `${step.cursor}:step`,
        kind: 'step',
        message: step.error,
      })
    }
  }
  return rows
}
