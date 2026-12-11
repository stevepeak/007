import type { UIMessage } from 'ai'

import {
  loadConnectorCatalog,
  withConnectorTools,
} from '../connectors/registry'
import {
  keyPoolForCall,
  type RunContext,
  type WfKeyPools,
  type WfSdkConfig,
} from '../engine/config'
import type { AgentConfig, AgentNode } from '../engine/graph'
import { bindModelFactory } from '../engine/model-factory'
import { executeAgentNode } from '../engine/nodes/agent'
import { createMemorySink } from '../engine/stream-sink'
import type { WfDb } from '../storage/client'

import type { AgentPreviewMessage, AgentPreviewResult } from './protocol'
import { buildPlaygroundRegistry } from './simulated-tools'

// Playground seam — runs a *single* agent in isolation against a scratch input,
// with no graph, no persistence, and no run record. It reuses the exact node
// executor a real workflow run uses (`executeAgentNode`), so what the author
// sees here matches production behavior.
//
// The agent config comes from the caller (the live editor draft, not a
// published version), so an author can test unsaved edits. It's passed to the
// executor through a synthetic one-entry manifest under a fixed preview id —
// the same mechanism a real run uses to freeze an agent's resolved config.
//
// Tools are simulated by default (see `buildPlaygroundRegistry`): a playground
// runs on scratch data with no real client context, and several tools mutate the
// vector store / DB or bill external calls. The model still sees the real tool
// schemas and decides which to call — only execution is mocked.
//
// `liveToolIds` opts individual tools out of that: those execute for real,
// against the host's real per-run deps, exactly as they would in a workflow run.
// The UI defaults read-only tools to live and side-effecting ones to simulated,
// and warns before a write tool is switched on. `buildRunDeps` (and the clients
// it builds) is skipped entirely when nothing is live, so an all-simulated run
// still cannot touch real data by construction.
//
// Like `summarizeChanges`, this is invoked from a host-injected handler so the
// host can supply live bindings (`env`) via the RunContext; the SDK stays
// env/auth-free.

const PREVIEW_AGENT_ID = '__playground__'

/**
 * Turn the playground's authored turns into the AI-SDK messages the node binds
 * as its conversation. Plain text parts only — a scratch history is what the
 * agent is *given*, not a replay of a past run's tool traffic.
 */
function toUiMessages(messages: readonly AgentPreviewMessage[]): UIMessage[] {
  return messages.map((m): UIMessage => ({
    id: crypto.randomUUID(),
    role: m.role,
    parts: [{ type: 'text', text: m.text }],
  }))
}

export async function executeAgentPreview<TDeps>(opts: {
  /** The agent config to run — typically the editor's live draft. */
  config: AgentConfig
  /**
   * The current user turn, for a CONVERSATION agent — appended after `messages`
   * exactly as a live chat run appends it. Ignored by a task agent, whose only
   * turn is its own `userPrompt` template; the playground fills that agent's
   * `${variables}` instead, which is what a real node's bindings do.
   */
  input: string
  /**
   * Prior turns for an agent that works on a conversation — the history that
   * precedes `input`. Bound as the node's `conversation`, the same explicit
   * source a real chat run uses, with `input` appended as the current user turn.
   * Empty/omitted → the agent runs on `input` alone, with no prior context.
   */
  messages?: readonly AgentPreviewMessage[]
  /**
   * Registry ids of the tools to run FOR REAL rather than simulate. Everything
   * else in the registry is mocked. Empty/omitted → the whole run is simulated
   * and no deps are built.
   */
  liveToolIds?: readonly string[]
  /** The host's full SDK config (model provider, tools, deps builder). */
  wfConfig: WfSdkConfig<TDeps>
  /**
   * Per-run context carrying `env` and tenant scope. Its `promptVariables` are
   * the values for the prompt's `${…}` variables.
   */
  runContext: RunContext
  /** The workspace key pools; see `RunContext.keyPools`. */
  keyPools?: WfKeyPools
  /** The pool the author picked for this run; beats the agent's own. */
  keyPoolOverride?: string
  /**
   * Optional: also resolve MCP connector tools, so an agent under test sees the
   * same tool set it will see in a real run. Omit and connector tools simply
   * aren't offered here — which would make the playground quietly lie about
   * what the agent can do.
   */
  connectors?: { db: WfDb; secret: string }
}): Promise<AgentPreviewResult> {
  const { config } = opts
  const wfConfig = opts.connectors
    ? withConnectorTools<TDeps, WfSdkConfig<TDeps>>(
        opts.wfConfig,
        await loadConnectorCatalog(opts.connectors.db),
        {
          resolveDb: () => opts.connectors!.db,
          resolveSecret: () => opts.connectors!.secret,
          owner: opts.wfConfig.resolveConnectionOwner?.(opts.runContext),
        },
      )
    : opts.wfConfig
  // The playground reproduces the agent AS CONFIGURED, including whether it
  // reasons. It used to force `reasoning: true` so the author could always
  // inspect the model's thinking in the trace — reasonable when the setting
  // didn't exist, and wrong now that it does: the whole point of testing an
  // agent with reasoning off is to see what it actually costs and returns.
  // Forcing it on would make the playground the one place the setting has no
  // effect. This stays as the FALLBACK (see `getModel` below) for anything that
  // passes no intent of its own; the agent's own value takes precedence.
  const runContext: RunContext = {
    ...opts.runContext,
    reasoning: true,
    keyPools: opts.keyPools ?? opts.runContext.keyPools,
    keyPoolOverride: opts.keyPoolOverride ?? opts.runContext.keyPoolOverride,
  }
  const sink = createMemorySink()
  // Simulated tools are stood in for by the agent's own model.
  const simulator = wfConfig.getModel(config.modelId, {
    ...runContext,
    keyPool: keyPoolForCall({ runContext, agentKeyPoolId: config.keyPoolId }),
  })
  // Unknown ids are dropped so a stale toggle can't fail the run. Real deps are
  // built ONLY when something is actually going to run live — an all-simulated
  // playground never constructs a DB/vector client at all.
  const liveToolIds = (opts.liveToolIds ?? []).filter((id) => {
    return wfConfig.toolRegistry.has(id)
  })
  const toolDeps =
    liveToolIds.length > 0 ? await wfConfig.buildRunDeps(runContext) : undefined
  const toolRegistry = buildPlaygroundRegistry({
    registry: wfConfig.toolRegistry,
    model: simulator,
    liveToolIds,
    deps: toolDeps,
  })

  const promptVariables = runContext.promptVariables ?? {}
  // The playground now runs the agent's REAL message contract. It used to
  // synthesize a `name: value` turn out of the prompt variables, because a live
  // node's turn came from an upstream edge the playground had no way to stand
  // in for — so what an author tested here was never what production sent. A
  // task agent's turn is its own `userPrompt`, rendered by the engine from the
  // variables below, and there is nothing left to fake.
  //
  // A scratch conversation is bound where a real chat run binds it: the node's
  // `conversation`. `input` is the current turn, appended here rather than on
  // the client so an author can preview a reply with no prior history.
  const history = opts.messages ?? []
  const currentTurn = opts.input.trim()
  const conversation =
    config.inputKind === 'conversation'
      ? [
          ...toUiMessages(history),
          ...(currentTurn
            ? toUiMessages([{ role: 'user', text: currentTurn }])
            : []),
        ]
      : undefined

  const node: AgentNode = {
    id: 'playground',
    kind: 'agent',
    label: 'Playground',
    position: { x: 0, y: 0 },
    // No user-facing stream (not a real placement). Reasoning is forced on at the
    // model layer below (getModel) so the trace still shows the thinking.
    informUser: { mode: 'off' },
    config: {
      agentId: PREVIEW_AGENT_ID,
      version: null,
      inputs: {},
      ...(conversation
        ? { conversation: { kind: 'literal' as const, value: conversation } }
        : {}),
    },
  }

  const result = await executeAgentNode<unknown>({
    node,
    // The same binder a real run uses, so a preview resolves reasoning and web
    // search identically — the only way the playground can be trusted to
    // predict production.
    getModel: bindModelFactory({ getModel: wfConfig.getModel, runContext }),
    toolRegistry,
    referenceKinds: wfConfig.referenceKinds ?? [],
    // Every entry closes over what it needs (the simulator model, or the real
    // deps bound above), so the node itself has nothing to thread through.
    toolDeps: {},
    sink,
    promptVariables,
    nodeOutputs: new Map(),
    manifest: [
      {
        kind: 'agent',
        id: PREVIEW_AGENT_ID,
        pinnedVersion: null,
        versionId: 'preview',
        versionNumber: 0,
        name: 'Playground',
        config,
      },
    ],
  })

  return result
}
