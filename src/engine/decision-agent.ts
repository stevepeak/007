import type { DeciderFactory } from './config'
import {
  buildProviderQuestion,
  chunkQuestions,
  DecisionStateTooLargeError,
  resolveVerdicts,
  verdictReasoning,
  type DecisionAnswer,
  type Decider,
  type DecisionQuestion,
  type DecisionUsage,
  type DecisionVerdict,
} from './decision'
import {
  decisionAgentProviderChoices,
  type DecisionAgentConfig,
  type DecisionAgentQuestion,
  type DecisionRule,
  type DecisionRuleCondition,
} from './decision-agent-schema'
import {
  PROMPT_VARIABLE_RE,
  promptVariableName,
  substitutePromptVariables,
} from './prompt-variables'
import { fairShare, truncateMiddle } from './text'

// Running a decision agent — the direct invoke path.
//
// A decision agent is ONE provider call. No tool loop, no graph, no run
// manifest, no durability question, and so no reason to go through the engine's
// executor: the playground, the eval runner and the MCP preview all call this
// function and get the same answer the same way.
//
// That is a real divergence from generation agents, whose evals run through a
// hidden single-agent wrapper workflow (`eval/wrapper.ts`) precisely because
// they need the executor's tool loop, step recording and manifest freezing. A
// decision agent needs none of it, and wrapping it in a graph to get a `wf_run`
// would buy a trace of one node and cost an executor, a Durable Object and a
// minute of latency per eval cell.

/** What a decision agent answers with. Its whole output contract. */
export type DecisionAgentResult = {
  /** The verdict the first matching rule named. Never null — a fallback is required. */
  verdict: string
  /** Which rule fired and what it read: `rule 1 (is_urgent 0.82, topic outage)`. */
  because: string
  /** The raw judgment, per question id — distributions, thresholds and all. */
  answers: Record<string, DecisionVerdict>
  /**
   * What ACTUALLY answered, echoed by the provider.
   *
   * Not the id we asked with, and the difference is the point: a `-latest`
   * alias floats, so a decision agent can be fully version-pinned in 007 and still
   * change behaviour with no version bump anywhere. Recording the echo is what
   * lets an eval report attribute a moved score to the model rather than to the
   * questions.
   */
  modelId?: string
  usage?: DecisionUsage
  /**
   * Present only when the request was too large for the decision model and
   * values were cut to fit — so the provider judged LESS than the run holds.
   * Every surface that shows a decision (run log, step, playground, MCP) shows
   * this, because a threshold tuned against trimmed input is tuned blind.
   */
  inputTrim?: DecisionInputTrim
}

/** One value cut to fit the decision model's input limit. */
export type DecisionInputTrimmedValue = {
  /** `state`, or the `${variable}` name. */
  field: string
  /** Its length before the cut, in characters. */
  fromChars: number
  /** Its length as sent, in characters (start and end kept). */
  toChars: number
  /** How many questions read it — the state counts as every question's. */
  reads: number
}

export type DecisionInputTrim = {
  /** The request budget the values were cut to, in characters. */
  limitChars: number
  /** Refusals that sent it back for a smaller cut. 0 when the first fit took. */
  retries: number
  values: DecisionInputTrimmedValue[]
}

/** One line for a log feed or a notice: what was cut, from what, to what. */
export function inputTrimSummary(trim: DecisionInputTrim): string {
  const values = trim.values
    .map((v) => {
      const name = v.field === 'state' ? 'the judged value' : `\${${v.field}}`
      const reads = v.field !== 'state' && v.reads > 1 ? ` (read by ${v.reads} questions)` : ''
      return `${name} ${v.fromChars.toLocaleString('en-US')} → ${v.toChars.toLocaleString('en-US')} chars${reads}`
    })
    .join('; ')
  return `Input too long for the decision model (limit ~${trim.limitChars.toLocaleString('en-US')} chars) — trimmed, keeping the start and end: ${values}.`
}

export type RunDecisionAgentInput = {
  config: DecisionAgentConfig
  /** The shared context every question is judged against. Any JSON value. */
  state: unknown
  /** Resolves `config.modelId` to a decider. `WfSdkConfig.getDecider`, bound. */
  getDecider: DeciderFactory
  /**
   * Values for `${name}` tokens in the question prompts and yes/no definitions.
   * The same bag shape a generation agent's prompts interpolate from, so a Goal
   * can parameterise a question the way it parameterises a prompt.
   */
  variables?: Record<string, string>
  /** Deep-rehydrates blob-ref values in `state` before it is judged. */
  rehydrate?: (value: unknown) => Promise<unknown>
}

/** `${var}` substitution over a question's author-written text. */
function interpolateQuestion(
  question: DecisionAgentQuestion,
  variables: Record<string, string> | undefined,
): DecisionAgentQuestion {
  if (!variables || Object.keys(variables).length === 0) return question
  const fill = (text: string | undefined) => {
    return text == null ? undefined : substitutePromptVariables(text, variables)
  }
  return {
    ...question,
    prompt: substitutePromptVariables(question.prompt, variables),
    yesMeans: fill(question.yesMeans),
    noMeans: fill(question.noMeans),
  }
}

/** The provider-facing question list, in the config's order. */
export function decisionAgentQuestions(
  config: Pick<DecisionAgentConfig, 'questions'>,
  variables?: Record<string, string>,
): DecisionQuestion[] {
  return config.questions.map((raw) => {
    const question = interpolateQuestion(raw, variables)
    return buildProviderQuestion(
      {
        id: question.id,
        type: question.type,
        prompt: question.prompt,
        yesMeans: question.yesMeans,
        noMeans: question.noMeans,
      },
      decisionAgentProviderChoices(question),
      `Decision agent question '${question.id}'`,
    )
  })
}

/** Room left per trimmed value for the "[… chars cut from the middle …]" marker. */
const TRIM_MARKER_CHARS = 120

/** How many times each variable name is read across the questions' text. */
function variableReads(
  questions: readonly DecisionAgentQuestion[],
): Map<string, number> {
  const reads = new Map<string, number>()
  for (const q of questions) {
    for (const text of [q.prompt, q.yesMeans, q.noMeans]) {
      for (const match of (text ?? '').matchAll(PROMPT_VARIABLE_RE)) {
        const name = promptVariableName(match[1])
        if (name) reads.set(name, (reads.get(name) ?? 0) + 1)
      }
    }
  }
  return reads
}

type DecisionRequestBody = { state: unknown; questions: DecisionQuestion[] }

type FittedRequest = {
  request: DecisionRequestBody
  /** What was cut; empty when the request fit as it was. */
  trimmed: DecisionInputTrimmedValue[]
}

/**
 * The state and interpolated questions of one decision, sized to `maxChars`
 * (the decider's `maxStateChars`). A provider caps the whole request by tokens
 * and refuses an oversize one outright, and both halves grow with the run: the
 * state is whatever the upstream node produced, and a `${variable}` bound to a
 * client message lands in EVERY question that reads it. Whichever of those
 * values is longest is cut from the middle first until the serialized request
 * fits; the author's own question text is never cut. A state cut down becomes
 * a string. What was cut is returned, so no caller can trim silently.
 */
function fitDecisionRequest(args: {
  config: Pick<DecisionAgentConfig, 'questions'>
  state: unknown
  variables: Record<string, string> | undefined
  maxChars: number | undefined
}): FittedRequest {
  const { config, state, variables = {}, maxChars } = args
  const full = { state, questions: decisionAgentQuestions(config, variables) }
  if (maxChars == null || JSON.stringify(full).length <= maxChars) {
    return { request: full, trimmed: [] }
  }

  const reads = variableReads(config.questions)
  const names = Object.keys(variables).filter((n) => reads.has(n))
  const stateText =
    typeof state === 'string' ? state : (JSON.stringify(state) ?? '')
  const fields = [
    { field: 'state', text: stateText, reads: config.questions.length },
    ...names.map((n) => ({ field: n, text: variables[n], reads: reads.get(n) ?? 0 })),
  ]
  const hint = "trimmed to fit the decision model's input limit"

  const render = (cap: number): FittedRequest => {
    const cut = (text: string) => truncateMiddle({ text, max: cap, hint })
    const trimmed: DecisionInputTrimmedValue[] = []
    for (const f of fields) {
      if (f.text.length > cap) {
        trimmed.push({ field: f.field, fromChars: f.text.length, toChars: cap, reads: f.reads })
      }
    }
    const fitted = { ...variables }
    for (const name of names) fitted[name] = cut(variables[name])
    return {
      request: {
        state: stateText.length <= cap ? state : cut(stateText),
        questions: decisionAgentQuestions(config, fitted),
      },
      trimmed,
    }
  }

  // A value read by several questions counts once per read, and JSON escaping
  // adds a text-dependent amount, so shrink the budget until the result fits.
  const skeleton = JSON.stringify(render(0).request).length
  let budget = maxChars - skeleton - TRIM_MARKER_CHARS * fields.length
  while (true) {
    const fitted = render(
      fairShare({ lengths: fields.map((f) => f.text.length), budget }),
    )
    if (budget <= 0 || JSON.stringify(fitted.request).length <= maxChars) {
      return fitted
    }
    budget = Math.floor(budget * 0.9)
  }
}

/**
 * How hard to shrink a request the provider refused as too large, and how many
 * times to try. `maxStateChars` estimates a token cap in characters, and dense
 * text packs more tokens per character, so a refusal aims well under the size
 * that was refused.
 */
const OVERSIZE_SHRINK = 0.6
const OVERSIZE_RETRIES = 2

/**
 * Ask the decider, trimming the request and asking again on a size refusal.
 * Returns the response with what the ANSWERED request had cut, if anything.
 */
async function decideFitting(args: {
  decide: Decider
  requestFor: (maxChars: number | undefined) => FittedRequest
}) {
  const { decide, requestFor } = args
  let limit = decide.maxStateChars
  let fitted = requestFor(limit)
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await decide(fitted.request)
      const trim: DecisionInputTrim | undefined =
        fitted.trimmed.length > 0 && limit != null
          ? { limitChars: limit, retries: attempt, values: fitted.trimmed }
          : undefined
      return { response, trim }
    } catch (error) {
      if (
        !(error instanceof DecisionStateTooLargeError) ||
        attempt >= OVERSIZE_RETRIES
      ) {
        throw error
      }
      const size = JSON.stringify(fitted.request).length
      const smallerLimit = Math.floor(size * OVERSIZE_SHRINK)
      const smaller = requestFor(smallerLimit)
      // Nothing left to trim: the same request would be refused the same way.
      if (JSON.stringify(smaller.request).length >= size) throw error
      fitted = smaller
      limit = smallerLimit
    }
  }
}

/** Two chunks' trims as one: the smallest cut of each value, the most retries. */
function mergeTrims(
  a: DecisionInputTrim | undefined,
  b: DecisionInputTrim | undefined,
): DecisionInputTrim | undefined {
  if (!a || !b) return a ?? b
  const byField = new Map(a.values.map((v) => [v.field, v]))
  for (const v of b.values) {
    const seen = byField.get(v.field)
    byField.set(
      v.field,
      seen
        ? { ...v, toChars: Math.min(seen.toChars, v.toChars), reads: seen.reads + v.reads }
        : v,
    )
  }
  return {
    limitChars: Math.min(a.limitChars, b.limitChars),
    retries: Math.max(a.retries, b.retries),
    values: [...byField.values()],
  }
}

/**
 * Does one condition hold against one verdict?
 *
 * Scale comparisons go through the question's declared level ORDER, not the
 * weighted index and not the provider's labels. The index is a float across a
 * scale whose length the rule doesn't know; the labels collide when two levels
 * share a description. The position in `question.levels` is the only thing that
 * means the same to the author and to the answer.
 */
function conditionHolds(
  condition: DecisionRuleCondition,
  verdict: DecisionVerdict | undefined,
  question: DecisionAgentQuestion | undefined,
): boolean {
  if (!verdict || !question) return false
  switch (condition.op) {
    case 'gte':
      return (
        verdict.type === 'boolean' &&
        condition.probability != null &&
        verdict.probability >= condition.probability
      )
    case 'lt':
      return (
        verdict.type === 'boolean' &&
        condition.probability != null &&
        verdict.probability < condition.probability
      )
    case 'is':
      return verdict.type === 'boolean' && verdict.value === condition.yes
    case 'equals':
      return verdict.type === 'category' && verdict.value === condition.keys[0]
    case 'in':
      return verdict.type === 'category' && condition.keys.includes(verdict.value)
    case 'atLeast':
    case 'atMost': {
      if (verdict.type !== 'scale') return false
      const order = question.choices.map((c) => c.key)
      const want = order.indexOf(condition.keys[0] ?? '')
      const got = order.indexOf(verdict.level)
      if (want < 0 || got < 0) return false
      return condition.op === 'atLeast' ? got >= want : got <= want
    }
  }
}

/** How a condition read, for the `because` line: `is_urgent 0.82`. */
function conditionTrace(
  condition: DecisionRuleCondition,
  verdict: DecisionVerdict | undefined,
): string {
  if (!verdict) return `${condition.questionId} (unanswered)`
  if (verdict.type === 'boolean') {
    return `${verdict.id} ${verdict.probability.toFixed(2)}`
  }
  if (verdict.type === 'category') return `${verdict.id} ${verdict.value}`
  return `${verdict.id} ${verdict.level} (${verdict.value.toFixed(2)})`
}

export type DecisionRollup = {
  verdict: string
  because: string
  /** The rule that fired, for a caller that wants to link to it. */
  ruleId: string
}

/**
 * Apply the ordered rules to a set of verdicts — the policy layer a calibrated
 * provider requires its caller to own, and the step that makes the output a DECISION rather than
 * a measurement.
 *
 * First match wins. The fallback is required by the schema, so the only way to
 * reach the end of the list is a config that was saved before the rule existed
 * or hand-written past the schema; that throws rather than returning a null
 * verdict, because every consumer downstream is written against a total value.
 */
export function applyDecisionRules(
  rules: readonly DecisionRule[],
  answers: Record<string, DecisionVerdict>,
  questions: readonly DecisionAgentQuestion[],
): DecisionRollup {
  const byId = new Map(questions.map((q) => [q.id, q]))
  for (const [index, rule] of rules.entries()) {
    const holds = rule.conditions.every((condition) => { return conditionHolds(condition, answers[condition.questionId], byId.get(condition.questionId)) },
    )
    if (!holds) continue
    const trace = rule.conditions
      .map((c) => conditionTrace(c, answers[c.questionId]))
      .join(', ')
    return {
      verdict: rule.verdict,
      ruleId: rule.id,
      because: trace
        ? `rule ${index + 1} (${trace})`
        : `rule ${index + 1} (fallback)`,
    }
  }
  throw new Error(
    'No rule matched and this decision agent has no fallback rule, so there is no verdict. Add a final rule with no conditions.',
  )
}

/**
 * Nothing a model could judge: `null`, a blank string, or an object or array
 * with nothing in it. Decision providers reject these with an opaque 400, and
 * they almost always mean the upstream node produced no output.
 */
function isEmptyState(state: unknown): boolean {
  if (state == null) return true
  if (typeof state === 'string') return state.trim() === ''
  if (Array.isArray(state)) return state.length === 0
  if (typeof state === 'object') return Object.keys(state).length === 0
  return false
}

/**
 * Judge `state` with the agent's questions and roll the answers up into one
 * verdict. The whole of what a decision agent does.
 */
export async function runDecisionAgent(
  input: RunDecisionAgentInput,
): Promise<DecisionAgentResult> {
  const { config, getDecider, variables } = input
  if (!config.modelId) {
    throw new Error(
      'This decision agent has no decision model selected. Pick one in the editor.',
    )
  }
  if (config.questions.length === 0) {
    throw new Error(
      'This decision agent asks no questions. Add at least one in the editor.',
    )
  }
  if (config.rules.length === 0) {
    throw new Error(
      'This decision agent has no rules, so its answers roll up to no verdict. Add at least an unconditional fallback.',
    )
  }

  const state = input.rehydrate ? await input.rehydrate(input.state) : input.state
  if (isEmptyState(state)) {
    throw new Error(
      'This decision agent has nothing to judge: its input is empty. The node feeding it produced no output — check whether that node failed.',
    )
  }
  const questions = decisionAgentQuestions(config, variables)
  const decide = getDecider(config.modelId, { keyPoolId: config.keyPoolId })

  // Chunked when the provider caps its batch size, sequentially: the chunks
  // share one rate-limit window, and firing them together spends it. Each
  // chunk is sized to the provider's input limit on its own.
  const answers: DecisionAnswer[] = []
  let answeredModelId: string | undefined
  const usage: DecisionUsage = {}
  let inputTrim: DecisionInputTrim | undefined
  for (const chunk of chunkQuestions(questions, decide.maxQuestionsPerCall)) {
    const ids = new Set(chunk.map((q) => q.id))
    const chunkConfig = {
      questions: config.questions.filter((q) => ids.has(q.id)),
    }
    const { response, trim } = await decideFitting({
      decide,
      requestFor: (maxChars) => {
        return fitDecisionRequest({
          config: chunkConfig,
          state,
          variables,
          maxChars,
        })
      },
    })
    inputTrim = mergeTrims(inputTrim, trim)
    answers.push(...response.answers)
    answeredModelId ??= response.modelId
    usage.inputTokens =
      (usage.inputTokens ?? 0) + (response.usage?.inputTokens ?? 0)
    usage.outputTokens =
      (usage.outputTokens ?? 0) + (response.usage?.outputTokens ?? 0)
  }

  // Per-question thresholds: "is this urgent" and "is this spam" have no
  // business sharing a cut, so each question's own is applied.
  const verdicts: Record<string, DecisionVerdict> = {}
  for (const question of questions) {
    Object.assign(
      verdicts,
      resolveVerdicts([question], answers, {
        threshold: config.questions.find((q) => q.id === question.id)?.threshold,
      }),
    )
  }

  const rollup = applyDecisionRules(config.rules, verdicts, config.questions)
  return {
    verdict: rollup.verdict,
    because: rollup.because,
    answers: verdicts,
    modelId: answeredModelId ?? config.modelId,
    usage,
    ...(inputTrim ? { inputTrim } : {}),
  }
}

/** One-line trace of every answer, for a run record or a playground footer. */
export function decisionAgentReasoning(result: DecisionAgentResult): string {
  return Object.values(result.answers).map(verdictReasoning).join(' · ')
}
