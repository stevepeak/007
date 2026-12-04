import { AlertTriangle } from 'lucide-react'
import { useMemo, useState } from 'react'

import {
  compileZodSource,
  formatZodSource,
  structuredInputFields,
  zodSourceFromJsonSchema,
  type AgentConfig,
} from '../../engine'
import { cn } from '../cn'
import { Hint } from '../hint'

import {
  PROMPT_EDITOR_COMPACT_HEIGHT,
  PromptBodyEditor,
} from './prompt-body-editor'
import { ZodCodeEditor } from './zod-code-editor'

// Editor for an agent's INPUT contract — the counterpart to `AgentOutputEditor`,
// and deliberately the same two-card shape, because the two questions are peers:
// what does this agent receive, and what must it return.
//
//   • Task         — one user message the author writes here. Its `${variables}`
//                    are mapped per placement in the workflow editor.
//   • Conversation — a chat thread, bound on every node to the message source.
//   • Structured   — a typed object, written as a Zod schema. Each field is an
//                    input; `.describe()` text tells a parent agent what to send.
//
// Below the kind sits the description PARENT agents read — the `spawn_*` tool's
// description when another agent may delegate to this one.
//
// There is no third, implicit option. An agent used to receive whatever its
// incoming edge produced, JSON-stringified into a turn nobody wrote; that is
// gone, so this control is now the ONLY way data reaches an agent.

type Kind = AgentConfig['inputKind']

export type AgentInputEditorProps = {
  inputKind: Kind
  /**
   * The live template — drives the variable chips and the empty-turn error.
   * Distinct from `initialUserPrompt` because the editor below is a TipTap
   * document seeded once, exactly like the system prompt (see `initialBody`).
   */
  userPrompt: string
  initialUserPrompt: string
  /** A structured agent's compiled input schema. */
  inputSchema: AgentConfig['inputSchema']
  exposedDescription: string
  onChange: (
    patch: Partial<
      Pick<
        AgentConfig,
        'inputKind' | 'userPrompt' | 'inputSchema' | 'exposedDescription'
      >
    >,
  ) => void
  /** Imperative setter for the template body, for a version restore. */
  registerSetUserPrompt?: (setBody: (body: string) => void) => void
}

const OPTIONS: { kind: Kind; label: string; hint: string }[] = [
  { kind: 'task', label: 'Task', hint: 'Runs on one message you write' },
  { kind: 'conversation', label: 'Conversation', hint: 'Answers a chat thread' },
  { kind: 'structured', label: 'Structured', hint: 'Takes typed fields' },
]

// Ghost text only — never seeded into state, or it becomes the stored schema.
const STRUCTURED_PLACEHOLDER = `z.object({
  query: z.string().describe("What to look for, in the user's words"),
  limit: z.number().int().optional().describe("At most this many results"),
})`

const EMPTY_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

export function AgentInputEditor({
  inputKind,
  userPrompt,
  initialUserPrompt,
  inputSchema,
  exposedDescription,
  onChange,
  registerSetUserPrompt,
}: AgentInputEditorProps) {
  const missingTurn = inputKind === 'task' && userPrompt.trim().length === 0
  const structured = inputKind === 'structured'

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {OPTIONS.map((o) => {
          const active = inputKind === o.kind
          return (
            <button
              key={o.kind}
              type="button"
              onClick={() => onChange({ inputKind: o.kind })}
              className={cn(
                'rounded-md border px-3 py-2 text-left text-sm transition',
                active
                  ? 'border-neutral-800 bg-neutral-900 text-white'
                  : 'border-neutral-300 text-neutral-700 hover:border-neutral-400',
              )}
            >
              <div className="font-medium">{o.label}</div>
              <div
                className={cn(
                  'mt-0.5 text-xs',
                  active ? 'text-neutral-300' : 'text-neutral-400',
                )}
              >
                {o.hint}
              </div>
            </button>
          )
        })}
      </div>

      {inputKind === 'conversation' ? (
        <p className="text-xs text-neutral-500">
          Every workflow node using this agent must bind its{' '}
          <code className="rounded bg-neutral-100 px-1">conversation</code> input
          to the message source — usually the chat trigger's{' '}
          <code className="rounded bg-neutral-100 px-1">messages</code>. A run
          with it unbound fails rather than answering with no context. Anything
          you write below is appended after the thread as the current turn.
        </p>
      ) : null}

      {structured ? (
        <StructuredInputSchema
          inputSchema={inputSchema}
          onChange={(schema) => onChange({ inputSchema: schema })}
        />
      ) : null}

      <div className="space-y-1.5">
        <span className="text-foreground block text-sm font-medium">
          {inputKind === 'task' ? 'Input' : 'User message'}
          {inputKind !== 'task' ? (
            <span className="ml-1.5 text-xs font-normal text-neutral-400">
              optional
            </span>
          ) : null}
        </span>
        {/* The same TipTap editor as the system prompt, so both templates author
        identically: Markdown formatting round-trips, and `${variables}` render
        as chips — which matters more here, since these tokens are the agent's
        entire input contract. */}
        <PromptBodyEditor
          initialBody={initialUserPrompt}
          onChange={(body) => onChange({ userPrompt: body })}
          registerSetBody={registerSetUserPrompt}
          minHeightClass={PROMPT_EDITOR_COMPACT_HEIGHT}
          hint="formatting"
          placeholder={
            structured
              ? 'Optional — e.g. “Find documents about ${query}”. Left empty, the agent receives its fields as JSON.'
              : 'The message this agent runs on — e.g. “Price this recipe: ${recipe}”'
          }
          className={cn(missingTurn && 'border-red-300 focus-within:border-red-400')}
        />
        {missingTurn ? (
          <p className="flex items-start gap-1.5 text-xs text-red-600">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              A task agent needs an input message — it's the only way data
              reaches it. Reference the data with{' '}
              <code className="rounded bg-red-50 px-1">{'${variables}'}</code>{' '}
              you map on each workflow node.
            </span>
          </p>
        ) : (
          <Hint summary="Put the per-call data here, not in the system prompt">
            The system prompt is the provider&apos;s cache prefix: keeping it
            identical across calls is what makes prompt caching pay off when a
            workflow runs this agent once per item. Anything that changes per
            run belongs in this message, as a{' '}
            <code className="rounded bg-neutral-100 px-1">{'${variable}'}</code>{' '}
            each node maps.
          </Hint>
        )}
      </div>

      <ExposedDescription
        value={exposedDescription}
        onChange={(next) => onChange({ exposedDescription: next })}
      />
    </div>
  )
}

/**
 * The structured input's Zod source. Like the output editor, only the compiled
 * JSON Schema is stored; the source is local state seeded by decompiling it,
 * and a source that doesn't compile holds the schema at its last-good value.
 */
// TODO: lift the source into the editor's undo stack, as the output schema's is.
function StructuredInputSchema({
  inputSchema,
  onChange,
}: {
  inputSchema: AgentConfig['inputSchema']
  onChange: (schema: Record<string, unknown>) => void
}) {
  const [source, setSource] = useState(() => {
    return inputSchema ? zodSourceFromJsonSchema(inputSchema) : ''
  })
  const compiled = useMemo(() => {
    return source.trim() ? compileZodSource(source) : null
  }, [source])
  const fields = structuredInputFields({ inputKind: 'structured', inputSchema })

  function onSourceChange(next: string) {
    setSource(next)
    const c = compileZodSource(next)
    onChange(c.ok ? c.schema : (inputSchema ?? EMPTY_SCHEMA))
  }

  function formatSource() {
    if (!source.trim() || !compileZodSource(source).ok) return
    setSource(formatZodSource(source))
  }

  return (
    <div className="space-y-1.5">
      <span className="text-foreground block text-sm font-medium">
        Input schema
      </span>
      <ZodCodeEditor
        value={source}
        onChange={onSourceChange}
        onBlur={formatSource}
        placeholder={STRUCTURED_PLACEHOLDER}
        invalid={!!compiled && !compiled.ok}
      />
      {compiled && !compiled.ok ? (
        <p className="flex items-start gap-1.5 text-xs text-amber-700">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{compiled.error}</span>
        </p>
      ) : fields.length === 0 ? (
        <p className="flex items-start gap-1.5 text-xs text-red-600">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            A structured agent needs at least one field — it is the only way
            data reaches it.
          </span>
        </p>
      ) : (
        <Hint summary="Each field is an input">
          A workflow node maps each field like a{' '}
          <code className="rounded bg-neutral-100 px-1">{'${variable}'}</code>
          , and a parent agent passes them as typed arguments, reading each
          field&apos;s{' '}
          <code className="rounded bg-neutral-100 px-1">.describe()</code> to
          know what to send. Use them in the message below as{' '}
          <code className="rounded bg-neutral-100 px-1">{'${field}'}</code>.
        </Hint>
      )}
    </div>
  )
}

/** What a parent agent is told about this one: its `spawn_*` tool description. */
function ExposedDescription({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  return (
    <div className="space-y-1.5">
      <span className="text-foreground block text-sm font-medium">
        Description for calling agents
        <span className="ml-1.5 text-xs font-normal text-neutral-400">
          optional
        </span>
      </span>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={4}
        placeholder="What a parent agent is told when it may delegate to this one: what it does, what to send, what it returns and its caveats."
        className="w-full rounded-md border border-neutral-300 px-3 py-2 text-sm focus:border-neutral-400 focus:outline-none"
      />
      <Hint summary="Seen by agents, not people">
        Becomes the description of the tool a parent agent calls to delegate
        here. The agent&apos;s own description stays internal — cards and
        pickers only.
      </Hint>
    </div>
  )
}
