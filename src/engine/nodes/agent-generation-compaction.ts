import { generateText, type LanguageModel, type ModelMessage } from 'ai'

import { errorMessage } from '../error-message'
import type { StreamSink } from '../stream-sink'

import type {
  AgentLoopState,
  PreparedStep,
  PrepareStepOpts,
} from './agent-generation-turn'

// Thread compaction: when the conversation fills `atPercent` of the model's
// window, the older messages are replaced by ONE summary a compactor agent
// writes, and the loop carries on with room to spare.
//
// It wraps the turn policy rather than living inside it, for two reasons. The
// compactor is a model call, so the wrapper is async while the policy stays a
// plain function its tests can drive synchronously. And compaction has to come
// FIRST: it changes the messages every rule after it reads, including the
// final-turn rule, which an agent with `maxTurns: 1` hits on its only turn.
//
// The rewrite only has to happen once. In AI SDK v7 the messages `prepareStep`
// returns become the base of every later step (`messagesForNextStep` is built
// from them), so the summary stays in place for the rest of the loop. A test
// pins that, since the whole design rests on it.

/** The compactor a generation will call, resolved by the caller. */
type CompactorPlan = {
  /** `BUILTIN_COMPACTOR_ID`, or the `wf_agent.id` of a custom compactor. */
  id: string
  name: string
  /** The published version of a custom compactor, or the built-in's code version. */
  version: number | null
  /** How to compact: the compactor's own system prompt. */
  systemPrompt: string
  model: LanguageModel
  modelId: string
}

export type CompactionPlan = {
  /** Compact once the conversation reaches this share of the window. */
  atPercent: number
  compactor: CompactorPlan
}

/** One compaction, as recorded on the step's meta. */
export type CompactionRecord = {
  /** The turn the compaction ran before (0-based, like `steps[].stepNumber`). */
  stepNumber: number
  /** The conversation's size when compaction was triggered. */
  beforeTokens: number
  /** True when `beforeTokens` is a character-count estimate (turn 1 has no
   * reading yet) rather than the provider's own count. */
  estimated: boolean
  compactedMessages: number
  keptMessages: number
  compactorId: string
  compactorName: string
  compactorVersion: number | null
  model: string
  usage: { inputTokens: number; outputTokens: number }
  durationMs: number
  /** The summary that replaced the older messages. Absent when it failed. */
  summary?: string
  /** Why the compaction failed. The loop carried on uncompacted. */
  error?: string
}

/**
 * Compaction attempts per execution, failed ones included. A summary that does
 * not shrink the thread enough would otherwise trigger again on every turn, and
 * a failing compactor would be retried on every turn.
 */
const MAX_COMPACTIONS = 2

/** Rough tokens for text: four characters a token. Only used before the
 * provider has reported a real count, i.e. for turn 1. */
const CHARS_PER_TOKEN = 4

export function estimateTokens(args: {
  systemPrompt: string
  messages: ModelMessage[]
}): number {
  const chars =
    args.systemPrompt.length +
    args.messages.reduce((n, m) => n + messageText(m).length, 0)
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/**
 * Where to cut: everything before the last turn is summarized, the last turn
 * is kept word for word.
 *
 * The last turn is the trailing run of `tool` messages plus the message before
 * them — an assistant's tool calls with their results, or the newest user
 * message. Cutting there can never leave a tool result without the call that
 * produced it, which providers reject. Null when there is nothing before the
 * last turn to summarize.
 */
export function splitForCompaction(
  messages: ModelMessage[],
): { head: ModelMessage[]; tail: ModelMessage[] } | null {
  let cut = messages.length - 1
  while (cut >= 0 && messages[cut]?.role === 'tool') cut--
  if (cut <= 0) return null
  return { head: messages.slice(0, cut), tail: messages.slice(cut) }
}

/**
 * The older messages as plain text, for the compactor.
 *
 * A transcript rather than the messages themselves: tool calls and results sent
 * to a request that declares no tools are rejected by some providers, and the
 * compactor must not be offered the agent's tools.
 */
function renderTranscript(messages: ModelMessage[]): string {
  return messages
    .map((m) => `[${m.role}]\n${messageText(m)}`)
    .join('\n\n')
}

/** The fields `messageText` reads, across every part kind of every role. */
type AnyPart = {
  type: string
  text?: string
  toolName?: string
  input?: unknown
  output?: unknown
  mediaType?: string
}

function messageText(message: ModelMessage): string {
  const { content } = message
  if (typeof content === 'string') return content
  // The roles' part unions don't merge into one array type, so read each part
  // through the fields this needs.
  return (content as readonly AnyPart[])
    .map((part) => {
      switch (part.type) {
        case 'text':
        case 'reasoning':
          return part.text ?? ''
        case 'tool-call':
          return `[tool call ${part.toolName}] ${stringify(part.input)}`
        case 'tool-result':
          return `[tool result ${part.toolName}] ${stringify(part.output)}`
        case 'image':
          return '[image]'
        case 'file':
          return `[file ${part.mediaType}]`
        default:
          return ''
      }
    })
    .filter((s) => s.length > 0)
    .join('\n')
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** The message that stands in for the summarized ones. */
function summaryMessage(summary: string, count: number): ModelMessage {
  return {
    role: 'user',
    content:
      `[Earlier conversation, compacted] The ${count} earlier messages of this conversation ` +
      `were replaced by this summary to free up the context window. Continue the task from it.\n\n${summary}`,
  }
}

export type CompactionArgs = {
  plan: CompactionPlan
  state: AgentLoopState
  /** The window the threshold is a share of. Without one, compaction stands down. */
  contextLength: number | undefined
  /** The compacted agent's own system prompt — context for the compactor. */
  agentSystemPrompt: string
  abortSignal?: AbortSignal
  maxRetries?: number
  sink?: StreamSink
}

/**
 * Wrap the turn policy so each turn first compacts the conversation when it has
 * reached the threshold. A failed compaction is logged and recorded, and the
 * turn goes ahead uncompacted: the context guard behind it still protects the
 * window.
 */
export function withCompaction(
  prepare: (opts: PrepareStepOpts) => PreparedStep,
  args: CompactionArgs,
): (opts: PrepareStepOpts) => Promise<PreparedStep> {
  const { plan, state, contextLength } = args
  return async (opts) => {
    const compacted =
      contextLength != null ? await maybeCompact(opts, args, contextLength) : null
    if (!compacted) return prepare(opts)
    const step = prepare({ ...opts, messages: compacted })
    // A rule that already rewrote the messages built them on the compacted ones.
    return step.messages ? step : { ...step, messages: compacted }
  }

  async function maybeCompact(
    opts: PrepareStepOpts,
    a: CompactionArgs,
    window: number,
  ): Promise<ModelMessage[] | null> {
    const messages = opts.messages
    if (!messages || state.compactions.length >= MAX_COMPACTIONS) return null
    // The provider's count of the last request is exact. Turn 1 has none yet,
    // and a long chat thread can be over the line before the first call.
    const measured = state.lastInputTokens
    const estimated = measured === 0 && opts.stepNumber === 0
    const tokens = estimated
      ? estimateTokens({ systemPrompt: a.agentSystemPrompt, messages })
      : measured
    if (tokens === 0 || tokens < (window * plan.atPercent) / 100) return null
    const split = splitForCompaction(messages)
    if (!split) return null

    const { compactor } = plan
    const startedAt = Date.now()
    void a.sink?.log?.({
      level: 'info',
      message: `⇣ compacting ${split.head.length} earlier messages (${estimated ? '~' : ''}${tokens.toLocaleString()} of ${window.toLocaleString()} tokens) with ${compactor.name}`,
    })
    const base = {
      stepNumber: opts.stepNumber,
      beforeTokens: tokens,
      estimated,
      compactedMessages: split.head.length,
      keptMessages: split.tail.length,
      compactorId: compactor.id,
      compactorName: compactor.name,
      compactorVersion: compactor.version,
      model: compactor.modelId,
    }
    try {
      const result = await generateText({
        model: compactor.model,
        system: compactor.systemPrompt,
        messages: [
          {
            role: 'user',
            content:
              `<agent_instructions>\n${a.agentSystemPrompt}\n</agent_instructions>\n\n` +
              `<conversation>\n${renderTranscript(split.head)}\n</conversation>\n\n` +
              'Write the summary that will replace <conversation>.',
          },
        ],
        abortSignal: a.abortSignal,
        maxRetries: a.maxRetries,
      })
      const usage = {
        inputTokens: result.usage.inputTokens ?? 0,
        outputTokens: result.usage.outputTokens ?? 0,
      }
      // Compaction is spend like any turn, so the token budget sees it too.
      // TODO: a custom compactor on another model is priced at the agent's
      // model, since a step's cost is priced against one model.
      state.totalUsage.inputTokens += usage.inputTokens
      state.totalUsage.outputTokens += usage.outputTokens
      const summary = result.text.trim()
      if (summary === '') throw new Error('The compactor returned an empty summary.')
      state.compactions.push({
        ...base,
        usage,
        durationMs: Date.now() - startedAt,
        summary,
      })
      // The last reading describes the conversation before compaction. Zero
      // makes the context guard wait for the next turn's real count, and the
      // growth tracker skip the drop.
      state.lastInputTokens = 0
      void a.sink?.log?.({
        level: 'info',
        message: `⇣ compacted ${split.head.length} messages into a ${usage.outputTokens.toLocaleString()}-token summary`,
      })
      return [summaryMessage(summary, split.head.length), ...split.tail]
    } catch (err) {
      if (a.abortSignal?.aborted) throw err
      const error = errorMessage(err)
      state.compactions.push({
        ...base,
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - startedAt,
        error,
      })
      void a.sink?.log?.({
        level: 'warn',
        message: `⇣ compaction failed, continuing uncompacted: ${error}`,
      })
      return null
    }
  }
}
