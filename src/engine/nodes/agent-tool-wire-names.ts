import {
  type LanguageModel,
  type LanguageModelMiddleware,
  wrapLanguageModel,
} from 'ai'

// Tool ids are the engine's namespace (`mcp:<connector>:<tool>`), but model
// APIs only accept function names matching `^[a-zA-Z0-9_-]{1,64}$` — OpenAI,
// Anthropic and OpenAI-compatible gateways alike, some of them rejecting the
// whole request with a 400. So the ids are renamed at the provider boundary
// only: every name leaving for the model is made wire-safe, every name coming
// back is mapped to its id. Above this layer — logs, timing, references, the
// tool set — a tool keeps its real id.

const WIRE_SAFE = /^[\w-]{1,64}$/
const MAX_WIRE_NAME = 64

/** FNV-1a, 8 hex chars: enough to keep two long, similar ids apart. */
function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.codePointAt(i) ?? 0
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** The deterministic wire name for a tool id. Wire-safe ids pass unchanged. */
export function toWireToolName(id: string): string {
  if (WIRE_SAFE.test(id)) return id
  const safe = id.replaceAll(':', '__').replaceAll(/[^\w-]/g, '_')
  if (safe.length <= MAX_WIRE_NAME) return safe
  return `${safe.slice(0, MAX_WIRE_NAME - 9)}_${shortHash(id)}`
}

function renameToolName<T>(part: T, rename: (name: string) => string): T {
  if (part && typeof part === 'object' && 'toolName' in part) {
    const { toolName } = part as { toolName: unknown }
    if (typeof toolName === 'string') {
      return { ...part, toolName: rename(toolName) }
    }
  }
  return part
}

function toolNameMiddleware(): LanguageModelMiddleware {
  // Wire name → id. Names are a pure function of ids, so one map can serve
  // every call through this model, concurrent ones included.
  const ids = new Map<string, string>()
  const toId = (name: string) => ids.get(name) ?? name
  const toWire = (id: string) => {
    const wire = toWireToolName(id)
    if (wire !== id) ids.set(wire, id)
    return wire
  }
  return {
    specificationVersion: 'v4',
    transformParams: ({ params }) => {
      return Promise.resolve({
        ...params,
        tools: params.tools?.map((t) => {
          return t.type === 'function' ? { ...t, name: toWire(t.name) } : t
        }),
        toolChoice:
          params.toolChoice?.type === 'tool'
            ? { ...params.toolChoice, toolName: toWire(params.toolChoice.toolName) }
            : params.toolChoice,
        // Earlier turns' tool calls and results name the tool too, and must
        // match the declared names or the provider rejects the transcript.
        prompt: params.prompt.map((message) => {
          if (!Array.isArray(message.content)) return message
          return {
            ...message,
            content: (message.content as unknown[]).map((part) => {
              return renameToolName(part, toWire)
            }),
          } as typeof message
        }),
      })
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      return {
        ...result,
        content: result.content.map((part) => {
          return renameToolName(part, toId)
        }),
      }
    },
    wrapStream: async ({ doStream }) => {
      const result = await doStream()
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform: (part, controller) => {
              controller.enqueue(renameToolName(part, toId))
            },
          }),
        ),
      }
    },
  }
}

/**
 * The model, with tool names made wire-safe on the way out and mapped back on
 * the way in. A model given by id can't be wrapped and is returned unchanged.
 */
export function withWireToolNames(model: LanguageModel): LanguageModel {
  if (typeof model === 'string') return model
  return wrapLanguageModel({ model, middleware: toolNameMiddleware() })
}
