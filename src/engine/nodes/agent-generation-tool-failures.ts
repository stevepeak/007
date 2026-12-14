import type { Tool } from 'ai'

import { errorMessage } from '../error-message'
import type { StreamSink } from '../stream-sink'

// The per-tool failure limit (`maxToolFailures` on `AgentConfig`).
//
// A thrown tool error already reaches the model: the AI SDK turns it into the
// call's result, so the model can fix its arguments or take another route. This
// only bounds how often ONE tool may fail in one agent execution. At the limit
// the tool stops executing; later calls fail fast with a message that tells the
// model the tool is gone and that its answer must say what it couldn't check —
// the failure is the model's to report, never to paper over.

/** Wraps every executable tool so failures are counted per tool name. Returns
 * the wrapped set and the names that hit the limit (read after the loop). */
export function withToolFailureLimit(args: {
  tools: Record<string, Tool>
  maxFailures: number
  sink?: StreamSink
}): { tools: Record<string, Tool>; disabled: () => string[] } {
  const { maxFailures, sink } = args
  const failures = new Map<string, number>()
  const wrapped: Record<string, Tool> = {}
  for (const [name, tool] of Object.entries(args.tools)) {
    const execute = tool.execute
    if (!execute) {
      wrapped[name] = tool
      continue
    }
    wrapped[name] = {
      ...tool,
      execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
        const count = failures.get(name) ?? 0
        if (count >= maxFailures) {
          throw new Error(disabledMessage({ name, count }))
        }
        try {
          const result: unknown = await execute(input, options)
          return result
        } catch (err) {
          // A run-wide abort is not the tool's fault; don't count it.
          if (options?.abortSignal?.aborted) throw err
          const next = count + 1
          failures.set(name, next)
          if (next < maxFailures) throw err
          void sink?.log?.({
            level: 'warn',
            message: `${name} failed ${next}× — disabled for the rest of this agent run`,
            meta: { tool: name, failures: next },
          })
          throw new Error(
            `${errorMessage(err)}\n\n${disabledMessage({ name, count: next })}`,
            { cause: err },
          )
        }
      },
    }
  }
  return {
    tools: wrapped,
    disabled: () => {
      return [...failures]
        .filter(([, n]) => n >= maxFailures)
        .map(([name]) => name)
    },
  }
}

function disabledMessage(args: { name: string; count: number }): string {
  return (
    `Tool "${args.name}" has failed ${args.count} time${args.count === 1 ? '' : 's'} in this run and is now disabled. ` +
    'Do not call it again. Continue with your other tools, and in your answer tell the user ' +
    'what you could not check because this tool failed.'
  )
}
