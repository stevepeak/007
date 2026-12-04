import { jsonSchema, type FlexibleSchema } from 'ai'
import { z } from 'zod'

import type { AgentConfig } from '../agent-config-schema'
import { substitutePromptVariables } from '../prompt-variables'
import { toText } from '../text'

// A `structured` agent's input: a typed object checked against its
// `inputSchema`. The same object arrives two ways — mapped field by field on a
// workflow node, or as the arguments of a parent's `spawn_*` tool — and both
// render the agent's one user turn through `renderStructuredTurn`, so the agent
// sees the same thing whichever way it was called.

type StructuredConfig = Pick<AgentConfig, 'inputSchema' | 'userPrompt'>

const validators = new WeakMap<object, z.ZodType>()

function validatorFor(schema: Record<string, unknown>): z.ZodType {
  let v = validators.get(schema)
  if (!v) {
    v = z.fromJSONSchema(schema)
    validators.set(schema, v)
  }
  return v
}

/** Checks `input` against the agent's input schema. */
export function parseStructuredInput(args: {
  schema: Record<string, unknown>
  input: unknown
}): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const result = validatorFor(args.schema).safeParse(args.input)
  if (result.success) {
    return { ok: true, value: result.data as Record<string, unknown> }
  }
  return { ok: false, error: z.prettifyError(result.error) }
}

/**
 * The `spawn_*` tool's input schema for a structured target: the agent's own
 * schema, field descriptions included, validated before the spawn so a parent
 * sending the wrong shape gets the error back as a tool result and can retry.
 */
export function structuredSpawnSchema(
  schema: Record<string, unknown>,
): FlexibleSchema<Record<string, unknown>> {
  return jsonSchema<Record<string, unknown>>(schema, {
    validate: (value) => {
      const parsed = parseStructuredInput({ schema, input: value })
      return parsed.ok
        ? { success: true, value: parsed.value }
        : { success: false, error: new Error(parsed.error) }
    },
  })
}

/**
 * The user turn for a structured input: `userPrompt` with each field (and any
 * run-level variable) substituted, or — when the author wrote none — the input
 * object itself as JSON.
 */
export function renderStructuredTurn(args: {
  config: StructuredConfig
  input: Record<string, unknown>
  vars: Record<string, string | undefined>
}): string {
  if (args.config.userPrompt.trim().length === 0) {
    return JSON.stringify(args.input, null, 2)
  }
  const fields = Object.fromEntries(
    Object.entries(args.input).map(([k, v]) => [k, v == null ? '' : toText(v)]),
  )
  return substitutePromptVariables(args.config.userPrompt, {
    ...args.vars,
    ...fields,
  })
}

/**
 * Validates a structured input and renders its turn, throwing a readable error
 * when it doesn't match the schema — the input is the caller's contract.
 */
export function structuredTurn(args: {
  config: StructuredConfig
  input: Record<string, unknown>
  vars: Record<string, string | undefined>
  /** Names the agent in the error. */
  label: string
}): string {
  const schema = args.config.inputSchema
  if (!schema) {
    throw new Error(`${args.label} takes structured input but has no input schema.`)
  }
  const parsed = parseStructuredInput({
    schema,
    input: coerceTextFields({ schema, input: args.input }),
  })
  if (!parsed.ok) {
    throw new Error(
      `${args.label}: input does not match its input schema.\n${parsed.error}`,
    )
  }
  return renderStructuredTurn({
    config: args.config,
    input: parsed.value,
    vars: args.vars,
  })
}

/**
 * Playground, eval and run-level values are always text. A field whose schema
 * isn't a plain string takes that text as JSON (`"[\"a\"]"` → `["a"]`, `"3"` →
 * `3`); text that isn't JSON is left alone for the schema to reject.
 */
function coerceTextFields(args: {
  schema: Record<string, unknown>
  input: Record<string, unknown>
}): Record<string, unknown> {
  const props = (args.schema.properties ?? {}) as Record<
    string,
    { type?: unknown } | undefined
  >
  const out: Record<string, unknown> = { ...args.input }
  for (const [key, value] of Object.entries(out)) {
    if (typeof value !== 'string' || props[key]?.type === 'string') continue
    try {
      out[key] = JSON.parse(value)
    } catch {
      // Not JSON — keep the text.
    }
  }
  return out
}
