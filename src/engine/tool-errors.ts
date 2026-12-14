import type { AgentNodeMeta } from './nodes/agent-generation-types'

// Tool calls that failed inside an agent step. The failure lives only in the
// step's recorded transcript (`meta.steps[].toolCalls[].error`) — the step
// itself still completes, because the model got the error back and carried on.
// One reader, shared by the recorder (which stores the count on the step row)
// and the run viewer's Errors tab, so the two never disagree on what counts.

export type AgentToolError = {
  toolName: string
  error: string
  input: unknown
  /** 0-based turn of the agent loop the call was made on. */
  turn: number
}

export function agentToolErrors(args: { meta: unknown }): AgentToolError[] {
  const steps =
    args.meta && typeof args.meta === 'object'
      ? (args.meta as { steps?: unknown }).steps
      : undefined
  if (!Array.isArray(steps)) return []
  const errors: AgentToolError[] = []
  for (const st of steps as AgentNodeMeta['steps']) {
    for (const tc of st.toolCalls ?? []) {
      if (tc.error == null) continue
      errors.push({
        toolName: tc.toolName,
        error: tc.error,
        input: tc.input,
        turn: st.stepNumber,
      })
    }
  }
  return errors
}
