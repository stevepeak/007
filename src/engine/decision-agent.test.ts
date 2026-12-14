import { describe, expect, test } from 'bun:test'

import {
  DecisionStateTooLargeError,
  type Decider,
  type DecisionAnswer,
  type DecisionRequest,
  type DecisionVerdict,
} from './decision'
import {
  applyDecisionRules,
  decisionAgentQuestions,
  inputTrimSummary,
  runDecisionAgent,
} from './decision-agent'
import {
  decisionAgentConfigIssues,
  decisionAgentConfigSchema,
  starterDecisionAgentConfig,
  type DecisionAgentConfig,
  type DecisionAgentQuestion,
} from './decision-agent-schema'

// The three things a decision agent is, tested apart: the questions it sends,
// the rollup it applies, and the one call in between.

function question(
  over: Partial<DecisionAgentQuestion> = {},
): DecisionAgentQuestion {
  return {
    id: 'is_urgent',
    type: 'boolean',
    prompt: 'Does this need a person to look at it before we act?',
    choices: [],
    ...over,
  }
}

function config(over: Partial<DecisionAgentConfig> = {}): DecisionAgentConfig {
  return decisionAgentConfigSchema.parse({
    modelId: 'venice:jev-latest',
    questions: [question({ threshold: 0.7 })],
    verdicts: ['escalate', 'auto_reply'],
    rules: [
      {
        id: 'r1',
        verdict: 'escalate',
        conditions: [{ questionId: 'is_urgent', op: 'is', yes: true }],
      },
      { id: 'r2', verdict: 'auto_reply', conditions: [] },
    ],
    ...over,
  })
}

/** A decider that answers exactly what it is handed, in order. */
function stubDecider(answers: DecisionAnswer[], modelId = 'venice:jev-1'): Decider {
  return async () => ({ modelId, answers, usage: { inputTokens: 10 } })
}

describe('decisionAgentQuestions', () => {
  test('sends the yes/no definitions as the provider contract names them', () => {
    const [q] = decisionAgentQuestions(
      config({
        questions: [
          question({ yesMeans: 'No reply in 48h', noMeans: ' Answered today ' }),
        ],
      }),
    )
    expect(q).toMatchObject({
      type: 'boolean',
      yesMeans: 'No reply in 48h',
      noMeans: 'Answered today',
    })
  })

  test('omits a definition that is blank rather than sending it empty', () => {
    const [q] = decisionAgentQuestions(
      config({ questions: [question({ yesMeans: '  ' })] }),
    )
    expect('yesMeans' in q || 'noMeans' in q).toBe(false)
  })

  test("a choice's label reaches the provider when no description is written", () => {
    // The Jev adapter sends `description ?? key`, so a label-only question
    // would otherwise describe its options to the model as `needs_review`.
    const [q] = decisionAgentQuestions(
      config({
        questions: [
          question({
            type: 'category',
            choices: [
              { key: 'billing', label: 'A billing dispute' },
              { key: 'outage', label: 'Service outage' },
            ],
          }),
        ],
      }),
    )
    expect(q.type === 'category' ? q.options : []).toEqual([
      { key: 'billing', description: 'A billing dispute' },
      { key: 'outage', description: 'Service outage' },
    ])
  })

  test('interpolates ${vars} into prompts and yes/no definitions', () => {
    const [q] = decisionAgentQuestions(
      config({
        questions: [
          question({
            prompt: 'Is this urgent for ${client}?',
            yesMeans: '${client} is on a 24h SLA and it has lapsed',
          }),
        ],
      }),
      { client: 'Acme' },
    )
    expect(q.prompt).toBe('Is this urgent for Acme?')
    expect(q.type === 'boolean' ? q.yesMeans : null).toBe(
      'Acme is on a 24h SLA and it has lapsed',
    )
  })
})

describe('provider limits', () => {
  test('a scale with more than ten levels is an issue, not a provider 400', () => {
    const levels = Array.from({ length: 11 }, (_, i) => ({ key: `l${i}` }))
    const issues = decisionAgentConfigIssues(
      config({ questions: [question({ type: 'scale', choices: levels })] }),
    )
    expect(issues.join('\n')).toContain('at most 10')
  })
})

describe('a question saved with legacy considerations', () => {
  // No provider reads named factors — a yes/no question's criteria are keyed
  // `true`/`false` — so they were accepted and ignored. Reading one now folds
  // them into the prompt, the one place every provider reads.
  const legacy = {
    modelId: 'venice:jev-latest',
    questions: [
      {
        id: 'is_billing',
        type: 'boolean',
        prompt: 'Is this a billing question?',
        considerations: { not_automated: 'Not an auto-reply', blank: ' ' },
      },
    ],
    verdicts: ['yes', 'no'],
    rules: [{ id: 'r1', verdict: 'no', conditions: [] }],
  }

  test('folds them into the prompt as a list', () => {
    const [q] = decisionAgentConfigSchema.parse(legacy).questions
    expect(q.prompt).toBe(
      'Is this a billing question?\n\nTake these into account:\n- not automated: Not an auto-reply',
    )
    expect('considerations' in q).toBe(false)
  })

  test('the upgrade is stable: reading the result again changes nothing', () => {
    const once = decisionAgentConfigSchema.parse(legacy)
    expect(decisionAgentConfigSchema.parse(once)).toEqual(once)
  })

  test('an empty map leaves the prompt alone', () => {
    const [q] = decisionAgentConfigSchema.parse({
      ...legacy,
      questions: [{ ...legacy.questions[0], considerations: {} }],
    }).questions
    expect(q.prompt).toBe('Is this a billing question?')
  })
})

describe('applyDecisionRules', () => {
  const booleanVerdict = (probability: number): DecisionVerdict => ({
    id: 'is_urgent',
    type: 'boolean',
    value: probability >= 0.7,
    probability,
    threshold: 0.7,
    confidence: 0.5,
    distribution: [
      { key: 'yes', probability },
      { key: 'no', probability: 1 - probability },
    ],
  })

  test('the first matching rule wins and says which it was', () => {
    const cfg = config()
    const rollup = applyDecisionRules(
      cfg.rules,
      { is_urgent: booleanVerdict(0.82) },
      cfg.questions,
    )
    expect(rollup.verdict).toBe('escalate')
    expect(rollup.because).toBe('rule 1 (is_urgent 0.82)')
  })

  test('the fallback names itself rather than reporting no conditions', () => {
    const cfg = config()
    const rollup = applyDecisionRules(
      cfg.rules,
      { is_urgent: booleanVerdict(0.2) },
      cfg.questions,
    )
    expect(rollup.verdict).toBe('auto_reply')
    expect(rollup.because).toContain('fallback')
  })

  test('`is` reads the QUESTION’s threshold, `gte` its own cut', () => {
    // 0.75 is yes at the question's 0.7 and below a rule's own 0.9.
    const cfg = config({
      rules: [
        {
          id: 'r1',
          verdict: 'escalate',
          conditions: [{ questionId: 'is_urgent', op: 'gte', probability: 0.9, keys: [] }],
        },
        { id: 'r2', verdict: 'auto_reply', conditions: [] },
      ],
    })
    expect(
      applyDecisionRules(cfg.rules, { is_urgent: booleanVerdict(0.75) }, cfg.questions)
        .verdict,
    ).toBe('auto_reply')
  })

  test('a scale compares through the DECLARED level order, not the label', () => {
    const cfg = config({
      questions: [
        question({
          id: 'sensitivity',
          type: 'scale',
          choices: [
            { key: 'routine', label: 'Routine' },
            // Two levels sharing a description is exactly the case that makes
            // comparing by the provider's legend wrong.
            { key: 'sensitive', label: 'Handle with care' },
            { key: 'urgent', label: 'Handle with care' },
          ],
        }),
      ],
      rules: [
        {
          id: 'r1',
          verdict: 'escalate',
          conditions: [
            { questionId: 'sensitivity', op: 'atLeast', keys: ['sensitive'] },
          ],
        },
        { id: 'r2', verdict: 'auto_reply', conditions: [] },
      ],
    })
    const scaleVerdict = (level: string): DecisionVerdict => ({
      id: 'sensitivity',
      type: 'scale',
      value: 1.2,
      level,
      confidence: 0.4,
      distribution: [],
    })
    expect(
      applyDecisionRules(cfg.rules, { sensitivity: scaleVerdict('urgent') }, cfg.questions)
        .verdict,
    ).toBe('escalate')
    expect(
      applyDecisionRules(cfg.rules, { sensitivity: scaleVerdict('routine') }, cfg.questions)
        .verdict,
    ).toBe('auto_reply')
  })

  test('every condition must hold — AND, not OR', () => {
    const cfg = config({
      questions: [
        question({ threshold: 0.7 }),
        question({
          id: 'topic',
          type: 'category',
          choices: [{ key: 'billing' }, { key: 'outage' }],
        }),
      ],
      rules: [
        {
          id: 'r1',
          verdict: 'escalate',
          conditions: [
            { questionId: 'is_urgent', op: 'is', yes: true, keys: [] },
            { questionId: 'topic', op: 'equals', keys: ['outage'] },
          ],
        },
        { id: 'r2', verdict: 'auto_reply', conditions: [] },
      ],
    })
    const topic = (value: string): DecisionVerdict => ({
      id: 'topic',
      type: 'category',
      value,
      confidence: 0.6,
      distribution: [],
    })
    expect(
      applyDecisionRules(
        cfg.rules,
        { is_urgent: booleanVerdict(0.9), topic: topic('billing') },
        cfg.questions,
      ).verdict,
    ).toBe('auto_reply')
    expect(
      applyDecisionRules(
        cfg.rules,
        { is_urgent: booleanVerdict(0.9), topic: topic('outage') },
        cfg.questions,
      ).verdict,
    ).toBe('escalate')
  })

  test('no matching rule and no fallback throws rather than returning null', () => {
    // Every consumer downstream is written against a total value, so this is
    // loud rather than a verdict of `undefined`.
    expect(() => { return applyDecisionRules(
        [
          {
            id: 'r1',
            verdict: 'escalate',
            conditions: [{ questionId: 'is_urgent', op: 'is', yes: true, keys: [] }],
          },
        ],
        { is_urgent: booleanVerdict(0.1) },
        [question({ threshold: 0.7 })],
      ) },
    ).toThrow(/fallback/)
  })
})

describe('runDecisionAgent', () => {
  test('returns the verdict, the trace and the ECHOED model id', async () => {
    const result = await runDecisionAgent({
      config: config(),
      state: 'Customer is furious about a duplicate charge.',
      getDecider: () => { return stubDecider([{ id: 'is_urgent', type: 'boolean', probability: 0.9 }]) },
    })
    expect(result.verdict).toBe('escalate')
    expect(result.answers.is_urgent.type).toBe('boolean')
    // `jev-latest` floats, so the record has to carry what ANSWERED, not what
    // was asked for — the third eval-drift axis.
    expect(result.modelId).toBe('venice:jev-1')
  })

  test("applies each question's own threshold, not one shared cut", async () => {
    const result = await runDecisionAgent({
      config: config({
        questions: [
          question({ id: 'lenient', threshold: 0.2 }),
          question({ id: 'strict', threshold: 0.95 }),
        ],
        rules: [{ id: 'r1', verdict: 'auto_reply', conditions: [] }],
        verdicts: ['auto_reply'],
      }),
      state: 'x',
      getDecider: () => { return stubDecider([
          { id: 'lenient', type: 'boolean', probability: 0.5 },
          { id: 'strict', type: 'boolean', probability: 0.5 },
        ]) },
    })
    const lenient = result.answers.lenient
    const strict = result.answers.strict
    expect(lenient.type === 'boolean' && lenient.value).toBe(true)
    expect(strict.type === 'boolean' && strict.value).toBe(false)
  })

  test('refuses to run with no questions rather than calling the provider', async () => {
    let called = false
    await expect(
      runDecisionAgent({
        config: config({ questions: [], rules: [{ id: 'r1', verdict: 'auto_reply', conditions: [] }] }),
        state: 'x',
        getDecider: () => {
          called = true
          return stubDecider([])
        },
      }),
    ).rejects.toThrow(/asks no questions/)
    expect(called).toBe(false)
  })

  // An upstream node that failed hands its successor `{}`; the provider
  // answers that with an opaque 400, so the empty input is named instead.
  test.each([[{}], [[]], [''], ['   '], [null]] as const)(
    'refuses an empty state (%p) rather than calling the provider',
    async (state) => {
      let called = false
      await expect(
        runDecisionAgent({
          config: config(),
          state,
          getDecider: () => {
            called = true
            return stubDecider([])
          },
        }),
      ).rejects.toThrow(/nothing to judge/)
      expect(called).toBe(false)
    },
  )
})

describe('runDecisionAgent input limit', () => {
  const asked = (text: string) => {
    return question({ id: text, prompt: `The client asked: \${ask}\n\n${text}?` })
  }
  const fiveQuestions = config({
    questions: ['a', 'b', 'c', 'd', 'e'].map(asked),
    rules: [{ id: 'r1', verdict: 'auto_reply', conditions: [] }],
    verdicts: ['auto_reply'],
  })
  const answersFor = (request: DecisionRequest): DecisionAnswer[] => {
    return request.questions.map((q) => ({ id: q.id, type: 'boolean', probability: 0.1 }))
  }
  const capped = (
    maxStateChars: number,
    seen: DecisionRequest[],
    refuseOver = Infinity,
  ): Decider => {
    const decide = async (request: DecisionRequest) => {
      seen.push(request)
      if (JSON.stringify(request).length > refuseOver) {
        throw new DecisionStateTooLargeError('too large')
      }
      return { modelId: 'venice:jev-1', answers: answersFor(request) }
    }
    return Object.assign(decide, { maxStateChars })
  }

  // A client who pastes a whole document into chat binds it into every
  // question that reads `${ask}` — five copies of it in one request.
  test('a long variable read by every question is cut until the request fits', async () => {
    const seen: DecisionRequest[] = []
    const result = await runDecisionAgent({
      config: fiveQuestions,
      state: 'The short reply being judged.',
      variables: { ask: 'pasted guideline text '.repeat(20_000) },
      getDecider: () => capped(20_000, seen),
    })
    expect(result.verdict).toBe('auto_reply')
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen[0]).length).toBeLessThanOrEqual(20_000)
    expect(seen[0].state).toBe('The short reply being judged.')
    for (const q of seen[0].questions) {
      expect(q.prompt).toStartWith('The client asked: pasted guideline text')
      expect(q.prompt).toContain('chars cut from the middle')
      expect(q.prompt).toEndWith(`${q.id}?`)
    }
    // Reported, never silent: which value, from what, to what, read how often.
    expect(result.inputTrim?.limitChars).toBe(20_000)
    expect(result.inputTrim?.retries).toBe(0)
    expect(result.inputTrim?.values).toEqual([
      expect.objectContaining({ field: 'ask', fromChars: 440_000, reads: 5 }),
    ])
  })

  // People type their question after a paste as often as before it.
  test('a cut keeps the end of the value, not just the start', async () => {
    const seen: DecisionRequest[] = []
    await runDecisionAgent({
      config: fiveQuestions,
      state: 'reply',
      variables: { ask: `${'pasted '.repeat(50_000)}So can I ship this?` },
      getDecider: () => capped(20_000, seen),
    })
    expect(seen[0].questions[0].prompt).toContain('So can I ship this?')
  })

  test('an oversize object state is cut to JSON text', async () => {
    const seen: DecisionRequest[] = []
    await runDecisionAgent({
      config: config(),
      state: { document: 'clause '.repeat(50_000) },
      getDecider: () => capped(10_000, seen),
    })
    expect(JSON.stringify(seen[0]).length).toBeLessThanOrEqual(10_000)
    expect(seen[0].state).toStartWith('{"document":"clause clause')
  })

  test('a request that fits is sent untouched', async () => {
    const seen: DecisionRequest[] = []
    const state = { reply: 'fine' }
    await runDecisionAgent({
      config: fiveQuestions,
      state,
      variables: { ask: 'a short question' },
      getDecider: () => capped(60_000, seen),
    })
    expect(seen[0].state).toEqual(state)
    expect(seen[0].questions[0].prompt).toBe('The client asked: a short question\n\na?')
  })

  test('a request that fits reports no trim', async () => {
    const result = await runDecisionAgent({
      config: fiveQuestions,
      state: 'reply',
      variables: { ask: 'short' },
      getDecider: () => capped(60_000, []),
    })
    expect(result.inputTrim).toBeUndefined()
  })

  test('a size refusal is retried smaller', async () => {
    const seen: DecisionRequest[] = []
    const result = await runDecisionAgent({
      config: fiveQuestions,
      state: 'reply',
      variables: { ask: 'x'.repeat(100_000) },
      // The char estimate overshoots what the provider really takes.
      getDecider: () => capped(20_000, seen, 15_000),
    })
    expect(seen).toHaveLength(2)
    expect(JSON.stringify(seen[1]).length).toBeLessThanOrEqual(15_000)
    expect(result.inputTrim?.retries).toBe(1)
    expect(result.inputTrim?.limitChars).toBeLessThan(15_000)
  })

  test('a decider with no known limit gets the request as it is', async () => {
    const seen: DecisionRequest[] = []
    const ask = 'y'.repeat(100_000)
    await runDecisionAgent({
      config: fiveQuestions,
      state: 'reply',
      variables: { ask },
      getDecider: () => {
        return async (request: DecisionRequest) => {
          seen.push(request)
          return { modelId: 'm', answers: answersFor(request) }
        }
      },
    })
    expect(seen[0].questions[0].prompt).toContain(ask)
  })
})

describe('inputTrimSummary', () => {
  test('names each cut value, its sizes and how many questions read it', () => {
    expect(
      inputTrimSummary({
        limitChars: 60_000,
        retries: 0,
        values: [
          { field: 'clientMessage', fromChars: 480_312, toChars: 9_104, reads: 5 },
          { field: 'state', fromChars: 70_000, toChars: 9_104, reads: 5 },
        ],
      }),
    ).toBe(
      'Input too long for the decision model (limit ~60,000 chars) — trimmed, keeping the start and end: ${clientMessage} 480,312 → 9,104 chars (read by 5 questions); the judged value 70,000 → 9,104 chars.',
    )
  })
})

describe('decisionAgentConfigIssues', () => {
  test('a starter config is complete except for the prompt nobody else can write', () => {
    expect(decisionAgentConfigIssues(starterDecisionAgentConfig('venice:jev'))).toEqual([
      "Question 'needs_review' has no prompt.",
    ])
  })

  test('names a rule that reads a question the agent does not ask', () => {
    const issues = decisionAgentConfigIssues({
      modelId: 'm',
      questions: [question({ prompt: 'ok' })],
      verdicts: ['escalate'],
      rules: [
        {
          id: 'r1',
          verdict: 'escalate',
          conditions: [{ questionId: 'typo', op: 'is', yes: true, keys: [] }],
        },
        { id: 'r2', verdict: 'escalate', conditions: [] },
      ],
    })
    expect(issues.join(' ')).toContain("'typo'")
  })

  test('names a rule whose verdict is not declared', () => {
    const issues = decisionAgentConfigIssues({
      modelId: 'm',
      questions: [question({ prompt: 'ok' })],
      verdicts: ['escalate'],
      rules: [{ id: 'r1', verdict: 'nope', conditions: [] }],
    })
    expect(issues.join(' ')).toContain("'nope'")
  })

  test('a rule above the fallback that always matches is reported as unreachable', () => {
    const issues = decisionAgentConfigIssues({
      modelId: 'm',
      questions: [question({ prompt: 'ok' })],
      verdicts: ['a', 'b'],
      rules: [
        { id: 'r1', verdict: 'a', conditions: [] },
        { id: 'r2', verdict: 'b', conditions: [] },
      ],
    })
    expect(issues.join(' ')).toContain('unreachable')
  })

  test('an op the question type does not support is named, not silently false', () => {
    const issues = decisionAgentConfigIssues({
      modelId: 'm',
      questions: [
        question({
          id: 'topic',
          type: 'category',
          prompt: 'What kind?',
          choices: [{ key: 'a' }, { key: 'b' }],
        }),
      ],
      verdicts: ['x'],
      rules: [
        {
          id: 'r1',
          verdict: 'x',
          conditions: [{ questionId: 'topic', op: 'gte', probability: 0.5, keys: [] }],
        },
        { id: 'r2', verdict: 'x', conditions: [] },
      ],
    })
    expect(issues.join(' ')).toContain('does not support')
  })
})

describe('decisionAgentConfigSchema', () => {
  test('accepts an incomplete draft — the editor saves on every keystroke', () => {
    // Narrower than `decisionAgentConfigIssues` on purpose: a half-written
    // matrix must still persist as a draft.
    const parsed = decisionAgentConfigSchema.parse({
      modelId: 'm',
      questions: [],
      verdicts: [],
      rules: [],
    })
    expect(parsed.questions).toEqual([])
  })

  test('rejects a rollup whose last rule can fail to match', () => {
    expect(() => { return decisionAgentConfigSchema.parse({
        modelId: 'm',
        questions: [question({ prompt: 'ok' })],
        verdicts: ['escalate'],
        rules: [
          {
            id: 'r1',
            verdict: 'escalate',
            conditions: [{ questionId: 'is_urgent', op: 'is', yes: true }],
          },
        ],
      }) },
    ).toThrow(/fallback/)
  })
})
