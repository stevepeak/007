import {
  convertToModelMessages,
  generateText,
  stepCountIs,
  streamText,
} from 'ai'

import { errorFeedLine } from '../error-detail'
import { MODEL_MAX_RETRIES } from '../model-budget'
import { strictifyToolSet } from '../strict-schema'

import { withCompaction } from './agent-generation-compaction'
import {
  canStreamAnswer,
  driveGenerate,
  driveStream,
} from './agent-generation-drive'
import type { DriveArgs, LoopOutcome } from './agent-generation-drive'
import {
  armTotalBudget,
  attachPartialMeta,
  logModelCallEnd,
  logModelCallStart,
  markNoOutput,
  runGuarded,
} from './agent-generation-guard'
import {
  runStructuredGeneration,
  structuredResult,
  structuredSchema,
  withResponseFormat,
} from './agent-generation-structured'
import { withToolFailureLimit } from './agent-generation-tool-failures'
import {
  createToolSearch,
  TOOL_SEARCH_NAME,
  type ToolSearch,
} from './agent-generation-tool-search'
import {
  createLoopState,
  createOnStepFinish,
  createPrepareStep,
  type AgentLoopState,
  type PreparedStep,
  type PrepareStepOpts,
} from './agent-generation-turn'
import {
  recordedMessages,
  type AgentNodeMeta,
  type AgentNodeResult,
  type RunAgentGenerationArgs,
} from './agent-generation-types'
import { withWireToolNames } from './agent-tool-wire-names'

// The shared model-loop core, factored out of `executeAgentNode` so a spawned
// sub-agent (see `nodes/sub-agent.ts`) runs the IDENTICAL generation logic — one
// place owns the generateObject / YES-NO / tool-calling-loop behavior, so the two
// entry points can never drift. Callers resolve the model, system prompt,
// messages, and tool set; this owns only how the model is driven and how the
// result is shaped into an {@link AgentNodeResult}.
//
// The pieces live beside this file, one concern each, and this module is the loop
// that composes them:
//   • `-types`      the request/result contract and the recorded meta
//   • `-guard`      the total-budget clock, and which failures are fatal
//   • `-turn`       per-turn policy (`prepareStep`) and tracing (`onStepFinish`)
//   • `-drive`      the two ways the one options object is run
//   • `-structured` everything about asking for an object rather than prose
//   • `-tool-search` deferred tools, loaded by the model on demand

// Re-exported so every consumer's import path is unchanged — the loop used to be
// one file and these are the symbols it published.
export {
  AGENT_NO_OUTPUT,
  attachPartialMeta,
  isFatalAgentError,
  isTotalBudgetOverrun,
  partialMetaOf,
} from './agent-generation-guard'
export { stepAgentVersion } from './agent-generation-types'
export type {
  AgentNodeMeta,
  AgentNodeResult,
  RunAgentGenerationArgs,
} from './agent-generation-types'

/**
 * The tool-calling agent loop: one `generateText`/`streamText` call whose policy
 * is re-decided every turn.
 *
 * A structured agent runs the SAME loop as a text one — same turn ceiling,
 * context guard, spend budget — and differs only in what its final turn has to
 * write: the schema's object rather than prose. `withResponseFormat` puts the
 * schema on the answering turn only; see `-structured` for why research turns go
 * out bare.
 */
async function runToolLoop(
  args: RunAgentGenerationArgs,
  toolSearch: ToolSearch | null,
): Promise<AgentNodeResult> {
  const {
    model: givenModel,
    modelId,
    output,
    maxTurns,
    requireToolFirstTurn,
    toolTokenBudget,
    contextLength,
    answerReservePercent,
    compaction,
    streamReasoning,
    streamToolCalls,
    systemPrompt,
    messages,
    toolStatusLabels,
    sink,
    budget,
  } = args
  // Counts failures per tool across the whole execution — a re-issue below
  // only happens before any tool ran, so it shares the counts.
  const failureLimit =
    args.maxToolFailures != null
      ? withToolFailureLimit({
          tools: args.tools,
          maxFailures: args.maxToolFailures,
          sink,
        })
      : null
  const tools = failureLimit?.tools ?? args.tools
  const schema = structuredSchema(output)
  const model = withWireToolNames(givenModel)
  const answeringModel = withResponseFormat(model, schema)
  const guard = armTotalBudget(budget)

  // Heartbeat before the loop opens. Until `onStepFinish` fires — a full model
  // round-trip away — this is the only evidence the node is alive, so it names
  // what it's about to do rather than just that it started.
  const startedAt = logModelCallStart(sink, modelId, {
    mode: output.kind,
    tools: Object.keys(tools),
    maxTurns,
    budgetSeconds: budget && Math.round(budget.totalMs / 1000),
  })
  const messagesForModel = await convertToModelMessages(messages)

  const streamAnswer = canStreamAnswer(sink, schema)

  // One attempt of the whole loop, on its own loop state. The total-budget
  // guard is shared, so a re-issue spends what the first attempt left.
  const attempt = (state: AgentLoopState): Promise<LoopOutcome> => {
    const callOptions = {
      model,
      system: systemPrompt,
      messages: messagesForModel,
      tools,
      stopWhen: stepCountIs(maxTurns),
      prepareStep: withActiveTools(
        withOptionalCompaction(
          createPrepareStep({
            state,
            modelId,
            maxTurns,
            answeringModel,
            hasTools: Object.keys(tools).length > 0,
            contextLength,
            answerReservePercent,
            toolTokenBudget,
            requireToolFirstTurn,
            sink,
          }),
          compaction && {
            plan: compaction,
            state,
            contextLength,
            agentSystemPrompt: systemPrompt,
            abortSignal: guard.signal,
            maxRetries: budget?.maxRetries ?? MODEL_MAX_RETRIES,
            sink,
          },
        ),
        toolSearch,
      ),
      // Per-round-trip and per-tool watchdogs, native to the AI SDK: each is armed
      // and cleared around its own call, so a single stalled request or hung tool
      // fails fast instead of silently consuming the node's whole window.
      // `abortSignal` carries our separate total-budget guard.
      timeout: budget && { stepMs: budget.stepMs, toolMs: budget.toolMs },
      abortSignal: guard.signal,
      maxRetries: budget?.maxRetries ?? MODEL_MAX_RETRIES,
      onStepFinish: createOnStepFinish({
        state,
        modelId,
        maxTurns,
        streamReasoning,
        streamToolCalls,
        toolStatusLabels,
        sink,
      }),
      // Turn, model-call and tool-call timing, plus the live tool lines — see
      // `-timing`. Callbacks the SDK fires on both paths.
      ...state.clock.callbacks,
    }

    const driveArgs: DriveArgs = {
      state,
      model,
      modelId,
      maxTurns,
      schema,
      systemPrompt,
      messagesForModel,
      guard,
      sink,
    }
    return streamAnswer
      ? driveStream(
          // Chunks exist only on this path, and they are what splits a turn's
          // model time into reasoning and writing.
          () => streamText({ ...callOptions, onChunk: state.clock.onChunk }),
          driveArgs,
        )
      : driveGenerate(() => generateText(callOptions), driveArgs)
  }

  let state = createLoopState({ streamToolCalls, toolStatusLabels, sink })
  const metaSoFar = (): AgentNodeMeta => ({
    model: modelId,
    systemPrompt,
    messages: recordedMessages(messages),
    steps: state.stepTraces,
    totalUsage: state.totalUsage,
    ...(contextLength != null ? { contextLength } : {}),
    ...(state.stoppedOnTokenBudget ? { stoppedOnTokenBudget: true } : {}),
    ...(state.stoppedOnContextLimit ? { stoppedOnContextLimit: true } : {}),
    ...(state.compactions.length > 0 ? { compactions: state.compactions } : {}),
    ...disabledToolsMeta(failureLimit?.disabled() ?? []),
  })
  // Every throw below leaves carrying the trace built so far, so a failed step
  // records the turns that led to the failure, as a successful one does.
  try {
    const result = await runGuarded(
      sink,
      modelId,
      startedAt,
      guard,
      async () => {
        const first = await attempt(state)
        if (!closedBeforeAnything(first, state)) return first
        // The connection was cut before the model did anything a reader saw or
        // a tool acted on, so the same request can go out again in place. Once
        // only: a second cut is reported as the cutoff it is.
        void sink?.log?.({
          level: 'warn',
          message: `↻ ${modelId} stream closed before a finish reason; re-issuing once`,
        })
        state = createLoopState({ streamToolCalls, toolStatusLabels, sink })
        return await attempt(state)
      },
    )
    logModelCallEnd(sink, modelId, startedAt, {
      finishReason: result.finishReason,
      steps: state.stepTraces.length,
      ...state.totalUsage,
    })

    if (result.text.trim() === '') {
      throwForEmptyAnswer(result, state, maxTurns)
    }

    const meta = metaSoFar()
    if (schema) {
      // Either the answering turn's parsed text or the transcript call's
      // object. The one way to get here without one is a failed final
      // round-trip that still carried text — which a text agent returns as its
      // answer, but a structured one has nothing to shape.
      if (result.object === undefined) {
        throw new Error(
          `Agent's model call failed after ${state.stepTraces.length} of ${maxTurns} turns ` +
            `(finish reason: ${result.finishReason}) before it produced the structured result.`,
        )
      }
      return structuredResult(output, result.object, meta)
    }
    return { output: { text: result.text }, meta }
  } catch (err) {
    throw attachPartialMeta(err, metaSoFar())
  }
}

function disabledToolsMeta(disabled: string[]): {
  disabledTools?: string[]
} {
  return disabled.length > 0 ? { disabledTools: disabled } : {}
}

/**
 * True when the provider closed the response without a finish reason, and
 * before any text was written or any tool was called. Nothing has reached the
 * reader and no tool has had an effect, so re-issuing the call is safe.
 */
function closedBeforeAnything(
  result: LoopOutcome,
  state: AgentLoopState,
): boolean {
  return (
    result.rawFinishReason === undefined &&
    result.streamError === undefined &&
    result.finishReason !== 'error' &&
    result.text.trim() === '' &&
    state.stepTraces.every((s) => s.toolCalls.length === 0)
  )
}

/**
 * Diagnose a loop that finished with no answer text, and throw saying which
 * fault it was. Never returns.
 *
 * A text agent that returns nothing has failed, and must say so here. The node
 * itself is happy to hand an empty string downstream, and everything after it —
 * the Output node, the chat message — faithfully carries the emptiness all the
 * way to a blank bubble the reader can only read as "it broke, silently".
 * `prepareStep` removes the ordinary cause; anything still landing here is a
 * genuine fault.
 *
 * WHICH fault, though, is the whole diagnosis, and for a long time this said
 * "produced no answer after N of M turns" to all of them — including the case
 * where the model call simply failed on turn 2 of 10. That reads as a turn
 * ceiling that was never reached, and it sent readers (and the chat's copy)
 * looking for a prompt problem instead of a provider outage. Five outcomes, five
 * messages, and only the last two are a wall a retry would hit again — those are
 * the ones marked fatal.
 */
function throwForEmptyAnswer(
  result: LoopOutcome,
  state: AgentLoopState,
  maxTurns: number,
): never {
  const turns = state.stepTraces.length
  const toolCount = state.stepTraces.reduce((n, s) => n + s.toolCalls.length, 0)
  // The model call itself failed and we caught the provider's own error on the
  // way past. Rethrow it UNWRAPPED: `apiErrorDetail` reads `APICallError` /
  // `RetryError` natively, so the status code, the response body and — the part
  // that decides whether the engine retries — `isRetryable` all survive. Wrapping
  // it in a message here would throw every one of those away, which is what made
  // this class of failure undiagnosable.
  if (result.streamError instanceof Error) throw result.streamError
  // The chunk's `error` is typed `unknown` — a provider is free to put a string
  // or a plain object there, and JS is free to throw one, but nothing downstream
  // can read a stack off it. Name it instead of rethrowing it.
  if (result.streamError !== undefined) {
    throw new Error(
      `Agent's model call failed: ${errorFeedLine(result.streamError)}`,
    )
  }
  if (result.finishReason === 'error') {
    // Same fault, but the error part never arrived (or carried nothing) —
    // deliberately NOT marked fatal, since unlike a turn ceiling there's no
    // evidence a second attempt hits the same wall.
    throw new Error(
      `Agent's model call failed after ${turns} of ${maxTurns} turns ` +
        `(finish reason: error), and the provider reported no error detail. ` +
        `It called ${toolCount} tools and wrote no text.`,
    )
  }
  if (result.rawFinishReason === undefined) {
    // The response ended before the provider sent any finish reason (the SDK
    // fills in `other`). The connection was cut off. The model did not decide
    // to stop, so nothing says a second attempt would end the same way, and
    // this is not marked fatal.
    throw new Error(
      `Agent's model stream closed before the provider sent a finish reason, ` +
        `after ${turns} of ${maxTurns} turns. It called ${toolCount} tools and ` +
        `wrote no text.`,
    )
  }
  if (result.finishReason === 'length') {
    // The answering turn ran out of output tokens — on a reasoning model,
    // typically spent entirely inside `<think>`. Fatal: the same prompt reasons
    // its way to the same cliff.
    throw markNoOutput(
      new Error(
        `Agent was cut off before it wrote an answer, after ${turns} of ` +
          `${maxTurns} turns (finish reason: length). It called ${toolCount} tools ` +
          `and wrote no text.`,
      ),
    )
  }
  throw markNoOutput(
    new Error(
      `Agent produced no answer after ${turns} of ${maxTurns} turns ` +
        `(finish reason: ${result.finishReason}). It called ` +
        `${toolCount} tools and wrote no text.`,
    ),
  )
}

export async function runAgentGeneration(
  args: RunAgentGenerationArgs,
): Promise<AgentNodeResult> {
  // The one place every tool set reaches a model — the agent node's registry
  // tools, a sub-agent's synthesized spawn tools, the playground's mocks — so it
  // is the one place the strict-dialect conversion belongs. Doing it per tool
  // definition instead would mean a tool authored anywhere else silently ships a
  // schema the provider drops. See `../strict-schema`.
  const toolSearch = createToolSearch({
    tools: args.tools,
    deferred: args.deferredTools ?? [],
  })
  const prepared: RunAgentGenerationArgs = {
    ...args,
    tools: strictifyToolSet(
      toolSearch
        ? { ...args.tools, [TOOL_SEARCH_NAME]: toolSearch.tool }
        : args.tools,
    ),
  }
  // A structured agent takes the single-call path only when the loop would have
  // nothing to do: no tools, or one turn — which `prepareStep` makes the
  // answering turn, denying tools. Anything else is a real loop that happens to
  // end in an object. Gating on `maxTurns` as well as on tools keeps every stored
  // config that could never call its tools on exactly the call it made before;
  // only agents that were actually being denied their tools change.
  const structured =
    prepared.output.kind === 'object' || prepared.output.kind === 'boolean'
  const nothingToCall =
    Object.keys(prepared.tools).length === 0 || prepared.maxTurns < 2
  if (structured && nothingToCall) {
    return await runStructuredGeneration(prepared)
  }
  return await runToolLoop(prepared, toolSearch)
}

/** The per-turn policy, narrowed to the tools loaded so far when some are
 * deferred. Re-read every turn, so a tool loaded on turn 2 is callable on 3.
 * A turn the policy already narrowed (an answering turn: none) stays narrowed. */
function withActiveTools(
  prepareStep: (opts: PrepareStepOpts) => PreparedStep | Promise<PreparedStep>,
  toolSearch: ToolSearch | null,
): (opts: PrepareStepOpts) => PreparedStep | Promise<PreparedStep> {
  if (!toolSearch) return prepareStep
  return async (opts) => {
    const step = await prepareStep(opts)
    return { ...step, activeTools: step.activeTools ?? toolSearch.activeTools() }
  }
}

/** The turn policy, behind compaction when the agent has it on. */
function withOptionalCompaction(
  prepareStep: (opts: PrepareStepOpts) => PreparedStep,
  compaction: Parameters<typeof withCompaction>[1] | undefined,
): (opts: PrepareStepOpts) => PreparedStep | Promise<PreparedStep> {
  return compaction ? withCompaction(prepareStep, compaction) : prepareStep
}
