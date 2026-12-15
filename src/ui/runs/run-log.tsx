import {
  Bot,
  Brain,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  Cog,
  FileText,
  Gauge,
  GitBranch,
  Repeat,
  Scissors,
  Shrink,
  User,
  Wrench,
} from 'lucide-react'
import type { ReactNode } from 'react'

import {
  agentToolCalls,
  asAgentMeta,
  countAgentToolCalls,
} from '../../engine/cost'
import { firstLine, previewLine } from '../../engine/text'
import type { AgentNodeMeta, WfRunStepDTO } from '../../server/protocol'
import { cn } from '../cn'
import { formatDurationMs, formatTokens, formatUsd } from '../cost'
import { DataView } from '../data-view'
import {
  DecisionInputTrimNotice,
  readInputTrim,
} from '../decision-input-trim-notice'
import { NoteMarkdown } from '../editor/note-markdown'
import { useTools } from '../hooks'
import { useModels } from '../hooks-models'
import { BrandMark, inferModelBrand } from '../model-brand'
import { formatContext } from '../models-list-shared'
import { ToolCallChip } from '../tool-call-chip'
import { Tooltip } from '../tooltip'

import { AgentWaterfall } from './agent-waterfall'
import { type IterationMeta, readIterationMeta } from './run-activity-tree'
import { runLogSections } from './run-log-sections'
import { toolCallDurationLabel, turnDurationLabel } from './run-log-timing'
import { RUN_STATUS_STYLE } from './run-status'

// The Logs view renders a step's execution as an AI-style vertical timeline:
//   Input → thinking → tool call → … → Output.
// For an agent step the head of that timeline is what the model was SENT (its
// system prompt and messages, from `meta`), never the node's incoming input —
// an edge is sequencing and a source for bindings, not content, so captioning
// it as the user's message would be a lie about what the model read.
// Only agent (AI) steps get the "thinking" (Brain) nodes. Tool calls and other
// node kinds share the SAME timeline without thinking — just Input, whatever the
// node did, and Output. Every row is a one-line entry you expand to inspect, and
// a tool call expands into its OWN Input → logs → Output sub-timeline (step-into
// depth). The rows are strung down a connector rail so the flow reads top-down.

type Tone =
  | 'input'
  | 'system'
  | 'user'
  | 'thinking'
  | 'tool'
  | 'output'
  | 'response'
  | 'branch'
  | 'iteration'
  | 'turn'
  | 'warn'
  | 'error'

const toneRing: Record<Tone, string> = {
  input: 'border-neutral-300 bg-white text-neutral-500',
  system: 'border-neutral-300 bg-neutral-50 text-neutral-500',
  user: 'border-neutral-300 bg-neutral-100 text-neutral-600',
  thinking: 'border-violet-200 bg-violet-50 text-violet-600',
  tool: 'border-sky-200 bg-sky-50 text-sky-600',
  output: 'border-green-200 bg-green-50 text-green-600',
  response: 'border-green-200 bg-green-50 text-green-600',
  branch: 'border-amber-200 bg-amber-50 text-amber-600',
  iteration: 'border-neutral-300 bg-neutral-50 text-neutral-600',
  turn: 'border-neutral-200 bg-white text-neutral-400',
  warn: 'border-amber-300 bg-amber-50 text-amber-600',
  error: 'border-red-300 bg-red-50 text-red-600',
}

// A node in the timeline. `body` is the expandable detail — a DataView, markdown,
// or a NESTED <Timeline/> for step-into depth. Rows without a body aren't
// expandable.
type LogStep = {
  tone: Tone
  icon: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  /** Right-aligned trailing content on the header line (a stat chip). */
  aside?: ReactNode
  body?: ReactNode
}

function TimelineRow({ step, last }: { step: LogStep; last: boolean }) {
  const header = (
    <>
      <span className="truncate font-medium text-neutral-700">
        {step.title}
      </span>
      {step.subtitle ? (
        <span className="shrink-0 text-[11px] text-neutral-400">
          {step.subtitle}
        </span>
      ) : null}
      {step.aside ? (
        <span className="ml-auto shrink-0 pl-2">{step.aside}</span>
      ) : null}
    </>
  )
  return (
    <div className="relative flex gap-3 pb-3 last:pb-0">
      {/* Connector rail down to the next node's icon. */}
      {!last ? (
        <span className="absolute top-6 bottom-0 left-[11px] w-px bg-neutral-200" />
      ) : null}
      <span
        className={cn(
          'z-10 flex size-6 shrink-0 items-center justify-center rounded-full border',
          toneRing[step.tone],
        )}
      >
        {step.icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 py-0.5 text-xs">{header}</div>
        {step.body ? <div className="mt-1.5">{step.body}</div> : null}
      </div>
    </div>
  )
}

function Timeline({ steps }: { steps: LogStep[] }) {
  return (
    <div>
      {steps.map((s, i) => (
        <TimelineRow key={i} step={s} last={i === steps.length - 1} />
      ))}
    </div>
  )
}

// ── Node builders ─────────────────────────────────────────────────────────────

function inputStep(value: unknown): LogStep {
  return {
    tone: 'input',
    icon: <CircleDot className="size-3.5" />,
    title: 'Input',
    body: <DataView value={value} />,
  }
}

// A live step's output doesn't exist yet. Saying so beats rendering the `{}`
// column default as if the node had finished with an empty result.
function pendingStep(nodeKind: string): LogStep {
  return {
    tone: 'turn',
    icon: <CircleDashed className="size-3.5 animate-spin text-blue-500" />,
    title: nodeKind === 'agent' ? 'Agent is working…' : 'Running…',
    subtitle: 'output appears when this step finishes',
  }
}

function noOutputStep(): LogStep {
  return {
    tone: 'output',
    icon: <CircleCheck className="size-3.5" />,
    title: 'No output',
  }
}

function outputStep(value: unknown): LogStep {
  return {
    tone: 'output',
    icon: <CircleCheck className="size-3.5" />,
    title: 'Output',
    body: <DataView value={value} />,
  }
}

// A failed tool call's error — the same text the model received as the result.
function errorStep(message: string): LogStep {
  return {
    tone: 'error',
    icon: <CircleX className="size-3.5" />,
    title: 'Error',
    body: (
      <pre className="text-[11px] whitespace-pre-wrap text-red-700">
        {message}
      </pre>
    ),
  }
}

// The agent's effective system prompt — `${…}` variables already substituted
// from the run's promptVariables. Most agents are system-only (their user turn
// is empty), so this is where the real input lives; surfacing it explains what
// the agent actually received.
function systemStep(prompt: string): LogStep {
  return {
    tone: 'system',
    icon: <Cog className="size-3.5" />,
    title: 'System prompt',
    body: (
      <div className="text-sm text-neutral-700">
        <NoteMarkdown text={prompt} />
      </div>
    ),
  }
}

// One message the model was actually sent. This used to render the step's INPUT
// — the incoming edge's payload — which was only ever the message because the
// engine implicitly stringified it into one. It doesn't any more, so showing the
// edge here would caption data the model never saw as "the user's message".
// Now it renders `meta.messages`, recorded at the point of the call.
function messageStep(m: { role: string; text: string }): LogStep {
  const assistant = m.role === 'assistant'
  return {
    tone: assistant ? 'response' : 'user',
    icon: assistant ? (
      <Bot className="size-3.5" />
    ) : (
      <User className="size-3.5" />
    ),
    title: firstLine(m.text) || (assistant ? 'Assistant' : 'Message'),
    subtitle: m.role,
    body: (
      <div className="text-sm whitespace-pre-wrap text-neutral-700">
        {m.text}
      </div>
    ),
  }
}

// Fallback for steps recorded before `meta.messages` existed, where the input
// genuinely WAS the user turn.
function legacyUserStep(value: unknown): LogStep {
  return {
    tone: 'user',
    icon: <User className="size-3.5" />,
    title: previewLine(value) || 'Message',
    subtitle: 'from the incoming edge (legacy run)',
    body: <DataView value={value} />,
  }
}

function responseStep(value: unknown): LogStep {
  return {
    tone: 'response',
    icon: <Bot className="size-3.5" />,
    title: previewLine(value) || 'Response',
    body: <DataView value={value} />,
  }
}

// A tool call is itself a mini run: Input → (any logs) → Output. Nesting a
// Timeline in the body gives the "step-into depth" — expand the call, then
// expand its input or output.
function toolStep(
  tc: AgentNodeMeta['steps'][number]['toolCalls'][number],
): LogStep {
  const duration = toolCallDurationLabel(tc)
  if (tc.error != null) {
    return {
      tone: 'error',
      icon: <Wrench className="size-3.5" />,
      title: tc.toolName,
      subtitle: duration ? `tool call failed · ${duration}` : 'tool call failed',
      body: <Timeline steps={[inputStep(tc.input), errorStep(tc.error)]} />,
    }
  }
  return {
    tone: 'tool',
    icon: <Wrench className="size-3.5" />,
    title: tc.toolName,
    subtitle: duration ? `tool call · ${duration}` : 'tool call',
    body: <Timeline steps={[inputStep(tc.input), outputStep(tc.output)]} />,
  }
}

function thinkingStep(text: string): LogStep {
  return {
    tone: 'thinking',
    icon: <Brain className="size-3.5" />,
    title: firstLine(text) || 'Thinking',
    body: (
      <div className="text-sm text-neutral-700">
        <NoteMarkdown text={text} />
      </div>
    ),
  }
}

// One model round-trip in the agent loop. Marks where each turn starts in the
// timeline and carries the context reading for it — how much the model was sent
// on THIS turn (`usage.inputTokens`: prompt, messages and every tool result so
// far) against the window. That is the number the engine's context guard steers
// by, so a reader can see the window filling turn by turn, and why a loop
// stopped gathering when it did.
function turnStep(args: {
  index: number
  count: number
  inputTokens: number | undefined
  contextLength: number | undefined
  /** Where the turn's time went; null on a step recorded before timing. */
  duration: string | null
}): LogStep {
  return {
    tone: 'turn',
    icon: <span className="text-[10px] font-semibold">{args.index + 1}</span>,
    title: <span className="text-neutral-400">Turn {args.index + 1}</span>,
    subtitle: args.duration
      ? `of ${args.count} · ${args.duration}`
      : `of ${args.count}`,
    aside: (
      <ContextChip
        inputTokens={args.inputTokens}
        contextLength={args.contextLength}
      />
    ),
  }
}

// `15k · 21%` — the context window reading. Tints as the window fills so a
// turn that nearly overflowed stands out without reading the numbers.
function ContextChip({
  inputTokens,
  contextLength,
}: {
  inputTokens: number | undefined
  contextLength: number | undefined
}) {
  if (inputTokens == null) return null
  const pct = contextLength
    ? Math.round((inputTokens / contextLength) * 100)
    : null
  const tone =
    pct == null
      ? 'bg-neutral-100 text-neutral-500'
      : pct >= 90
        ? 'bg-red-50 text-red-600'
        : pct >= 70
          ? 'bg-amber-50 text-amber-600'
          : 'bg-neutral-100 text-neutral-500'
  const content =
    pct == null
      ? `Context window · ${inputTokens.toLocaleString()} tokens were in the model's context for this turn (system prompt, messages and every tool result so far). This model reports no window size, so there is no percentage.`
      : `Context window · ${inputTokens.toLocaleString()} tokens were in the model's context for this turn (system prompt, messages and every tool result so far) — ${pct}% of the model's ${formatContext(contextLength!)} window.`
  return (
    <Tooltip content={content}>
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium tabular-nums',
          tone,
        )}
      >
        <Gauge className="size-3 shrink-0" />
        {formatTokens(inputTokens)}
        {pct != null ? (
          <>
            <span className="opacity-50">·</span>
            {pct}%
          </>
        ) : null}
        <span className="font-normal opacity-60">
          {pct != null ? `of ${formatContext(contextLength!)}` : 'tokens'}
        </span>
      </span>
    </Tooltip>
  )
}

// ── Agent stat cards ──────────────────────────────────────────────────────────
// The header on an agent step: model, tokens, speed, cost, and the tools it
// called as compact cards. Cost comes from the server (token usage × catalog
// price); speed is derived from the step's recorded start/finish window; the
// tool tally is rolled up from the step's own trace.

function StatCard({
  label,
  value,
  sub,
  icon,
  className,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  icon?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5',
        className,
      )}
    >
      {icon ? <span className="shrink-0">{icon}</span> : null}
      <div className="min-w-0">
        <div className="text-[10px] font-medium tracking-wide text-neutral-400 uppercase">
          {label}
        </div>
        <div className="truncate text-xs font-semibold text-neutral-800">
          {value}
        </div>
        {sub ? (
          <div className="truncate text-[10px] text-neutral-400">{sub}</div>
        ) : null}
      </div>
    </div>
  )
}

// The tools this step called, each as an icon + name chip with its call count.
// The recorded `toolName` IS the tool's registry id, so each resolves straight
// against the tool catalog for the icon and the human-readable name.
function ToolCallsCard({ meta }: { meta: AgentNodeMeta }) {
  const { data: tools } = useTools()
  const calls = countAgentToolCalls({ meta })
  if (calls.length === 0) return null
  return (
    <div className="flex min-w-0 flex-col justify-center gap-1 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5">
      <div className="text-[10px] font-medium tracking-wide text-neutral-400 uppercase">
        Tools
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {calls.map((call) => (
          <ToolCallChip key={call.toolId} call={call} tools={tools} showLabel />
        ))}
      </div>
    </div>
  )
}

function AgentMetaBar({
  meta,
  step,
  contextLength,
}: {
  meta: AgentNodeMeta
  step: WfRunStepDTO
  contextLength: number | undefined
}) {
  const inTok = meta.totalUsage.inputTokens
  const outTok = meta.totalUsage.outputTokens
  const total = inTok + outTok
  const durationMs =
    step.startedAt != null &&
    step.finishedAt != null &&
    step.finishedAt >= step.startedAt
      ? step.finishedAt - step.startedAt
      : null
  const tps =
    durationMs && durationMs > 0
      ? Math.round(total / (durationMs / 1000))
      : null
  // One "turn" is one model round-trip in the agent loop; the tool-call total
  // across those turns is what drove the extra ones.
  const turns = meta.steps?.length ?? 0
  const toolCalls = agentToolCalls({ meta }).length
  // The fullest the window got: the largest single turn's input, not the
  // cumulative spend — a 5-turn loop re-sends its whole conversation every
  // turn, so the sum says nothing about how close it came to overflowing.
  const peakInput = (meta.steps ?? []).reduce<number | null>((peak, s) => {
    return s.usage?.inputTokens != null
      ? Math.max(peak ?? 0, s.usage.inputTokens)
      : peak
  }, null)
  const peakPct =
    peakInput != null && contextLength
      ? Math.round((peakInput / contextLength) * 100)
      : null
  return (
    <div className="mb-3 flex flex-wrap items-stretch gap-2">
      <StatCard
        label="Model"
        value={meta.model}
        icon={
          <BrandMark
            brand={inferModelBrand(meta.model)}
            fallback={meta.model}
          />
        }
        className="max-w-[15rem]"
      />
      <StatCard
        label="Tokens"
        value={formatTokens(total)}
        sub={`${formatTokens(inTok)} in · ${formatTokens(outTok)} out`}
      />
      <StatCard
        label="Speed"
        value={formatDurationMs(durationMs)}
        sub={tps != null ? `${tps.toLocaleString()} tok/s` : undefined}
      />
      <StatCard
        label="Turns"
        value={turns.toLocaleString()}
        sub={
          toolCalls > 0
            ? `${toolCalls.toLocaleString()} tool ${toolCalls === 1 ? 'call' : 'calls'}`
            : undefined
        }
      />
      <StatCard label="Cost" value={formatUsd(step.costUsd)} />
      <Tooltip
        content={
          peakInput == null
            ? 'Context window · this step recorded no per-turn usage.'
            : contextLength
              ? `Context window · the fullest turn sent ${peakInput.toLocaleString()} tokens (system prompt, messages and tool results so far), ${peakPct}% of the model's ${formatContext(contextLength)} window. Each turn in the timeline below shows its own reading.`
              : `Context window · the fullest turn sent ${peakInput.toLocaleString()} tokens. This model reports no window size, so there is no percentage.`
        }
      >
        <StatCard
          label="Context"
          icon={<Gauge className="size-3.5 text-neutral-400" />}
          value={
            peakInput == null
              ? '—'
              : peakPct == null
                ? formatTokens(peakInput)
                : `${formatTokens(peakInput)} · ${peakPct}%`
          }
          sub={
            contextLength
              ? `of ${formatContext(contextLength)} window`
              : 'window unknown'
          }
          className={cn(
            peakPct != null && peakPct >= 90
              ? 'border-red-200 bg-red-50'
              : peakPct != null && peakPct >= 70
                ? 'border-amber-200 bg-amber-50'
                : null,
          )}
        />
      </Tooltip>
      <ToolCallsCard meta={meta} />
    </div>
  )
}

type CompactionRecord = NonNullable<AgentNodeMeta['compactions']>[number]

/** One thread compaction: what was summarized, by which compactor, into what. */
function compactionStep(c: CompactionRecord): LogStep {
  const by = `${c.compactorName}${c.compactorVersion != null ? ` v${c.compactorVersion}` : ''}`
  const before = `${c.estimated ? '~' : ''}${formatTokens(c.beforeTokens)} tokens`
  return c.error
    ? {
        tone: 'warn',
        icon: <Shrink className="size-3.5" />,
        title: 'Compaction failed — continued uncompacted',
        subtitle: `${before} · ${by}`,
        body: <div className="text-xs text-neutral-600">{c.error}</div>,
      }
    : {
        tone: 'system',
        icon: <Shrink className="size-3.5" />,
        title: `Compacted ${c.compactedMessages} earlier messages`,
        subtitle: `at ${before} · ${by}`,
        aside: formatDurationMs(c.durationMs),
        body: (
          <div className="text-xs whitespace-pre-wrap text-neutral-600">
            {c.summary}
          </div>
        ),
      }
}

export function RunLog({ step }: { step: WfRunStepDTO }) {
  const agentMeta = asAgentMeta(step.meta)
  const iterMeta = readIterationMeta(step.meta)
  // The window the run froze wins; a step recorded before it was stamped falls
  // back to the catalog's CURRENT figure for the model, which is right unless
  // the provider has since changed it.
  const { data: models } = useModels()
  const contextLength =
    agentMeta?.contextLength ??
    models?.find((m) => m.id === agentMeta?.model)?.contextLength
  const branch = step.branchResult as {
    result?: string
    reasoning?: string
  } | null

  // Agent steps read as a chat: system prompt → user message → thinking/tool
  // calls → response. Everything else keeps the neutral Input → … → Output
  // framing.
  const steps: LogStep[] = agentMeta
    ? [
        ...(agentMeta.systemPrompt ? [systemStep(agentMeta.systemPrompt)] : []),
        ...(agentMeta.messages
          ? agentMeta.messages.map(messageStep)
          : [legacyUserStep(step.input)]),
      ]
    : [inputStep(step.input)]

  // AI steps only: the model's thinking + tool calls between the message and
  // the response. Two things read as "thinking": the model's real reasoning
  // (`reasoning`), and any assistant `text` that ISN'T the final answer — i.e.
  // the model narrating its plan before a tool call. The final step's text is
  // the response we render at the end, so we skip it here to avoid showing the
  // same text as both a Brain row and the Bot row.
  if (agentMeta) {
    const responseText =
      step.output && typeof step.output === 'object'
        ? (step.output as { text?: unknown }).text
        : step.output
    const turnCount = agentMeta.steps.length
    for (const [i, s] of agentMeta.steps.entries()) {
      // A compaction ran before this turn, on the conversation it was sent.
      for (const c of agentMeta.compactions ?? []) {
        if (c.stepNumber === s.stepNumber) steps.push(compactionStep(c))
      }
      steps.push(
        turnStep({
          index: i,
          count: turnCount,
          inputTokens: s.usage?.inputTokens,
          contextLength,
          duration: turnDurationLabel(s),
        }),
      )
      if (s.reasoning) steps.push(thinkingStep(s.reasoning))
      if (s.text && s.text !== responseText) steps.push(thinkingStep(s.text))
      for (const tc of s.toolCalls) steps.push(toolStep(tc))
    }
  }

  // Branch decision.
  if (branch?.result) {
    steps.push({
      tone: 'branch',
      icon: <GitBranch className="size-3.5" />,
      title: `Decision: ${branch.result}`,
      body: branch.reasoning ? (
        <div className="text-xs text-neutral-600">{branch.reasoning}</div>
      ) : undefined,
    })
  }

  // A decision whose input was cut to fit its model. Its own row, not a key
  // buried in Details: the answers below were given on less than the run held.
  const inputTrim = readInputTrim(step.meta)
  if (inputTrim) {
    steps.push({
      tone: 'warn',
      icon: <Scissors className="size-3.5" />,
      title: 'Input trimmed to fit the decision model',
      subtitle: inputTrim.values
        .map((v) => (v.field === 'state' ? 'judged value' : `\${${v.field}}`))
        .join(', '),
      body: <DecisionInputTrimNotice trim={inputTrim} />,
    })
  }

  // Iteration summary with its per-item grid.
  if (iterMeta) {
    steps.push({
      tone: 'iteration',
      icon: <Repeat className="size-3.5" />,
      title: `Iteration · ${iterMeta.total} items`,
      body: <IterationTrace meta={iterMeta} />,
    })
  }

  const sections = runLogSections({
    step,
    hasBespokeMeta: Boolean(agentMeta || iterMeta),
  })

  // Any other captured meta we don't have a bespoke view for.
  if (sections.details) {
    steps.push({
      tone: 'tool',
      icon: <FileText className="size-3.5" />,
      title: 'Details',
      body: <DataView value={step.meta} />,
    })
  }

  steps.push(
    sections.tail === 'pending'
      ? pendingStep(step.nodeKind)
      : sections.tail === 'empty'
        ? noOutputStep()
        : agentMeta
          ? responseStep(step.output)
          : outputStep(step.output),
  )

  return (
    <div>
      {agentMeta ? (
        <AgentMetaBar
          meta={agentMeta}
          step={step}
          contextLength={contextLength}
        />
      ) : null}
      {agentMeta ? <AgentWaterfall meta={agentMeta} /> : null}
      {iterMeta ? (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-500">
          <span className="inline-flex items-center gap-1 rounded bg-neutral-100 px-1.5 py-0.5 font-medium text-neutral-600">
            <Repeat className="size-3" />
            concurrency {iterMeta.concurrency}
          </span>
          <span>
            · {iterMeta.total} items
            {iterMeta.limit === undefined ? '' : ` of max ${iterMeta.limit}`}
          </span>
          {iterMeta.stopOnError ? <span>· stop on error</span> : null}
        </div>
      ) : null}
      {step.error ? (
        <div className="mb-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700">
          {step.error}
        </div>
      ) : null}
      <Timeline steps={steps} />
    </div>
  )
}

// ── Iteration ─────────────────────────────────────────────────────────────────

function IterationTrace({ meta }: { meta: IterationMeta }) {
  const failed = meta.items.filter((i) => i.status === 'failed')
  return (
    <div className="space-y-2">
      <div className="text-[11px] text-neutral-500">
        {meta.total} items · concurrency {meta.concurrency}
        {failed.length > 0 ? ` · ${failed.length} failed` : ''}
      </div>
      <div className="flex flex-wrap gap-1">
        {meta.items.map((i) => (
          <span
            key={i.index}
            title={i.error ? `#${i.index}: ${i.error}` : `#${i.index}`}
            className={cn(
              'inline-flex size-5 items-center justify-center rounded text-[10px] font-medium',
              RUN_STATUS_STYLE[i.status]?.chip ??
                'bg-neutral-100 text-neutral-500',
            )}
          >
            {i.index}
          </span>
        ))}
      </div>
    </div>
  )
}
