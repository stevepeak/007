import { rehydrateBlobRefs } from './blob-ref'
import {
  keyPoolForCall,
  runFlagsOf,
  type BlobRefResolver,
  type DeciderFactory,
  type ModelFactory,
  type RunContext,
  type RunFlags,
  type WfSdkConfig,
} from './config'
import type { WfRunManifestEntry } from './graph'
import type { ModelBudget } from './model-budget'
import { bindModelFactory } from './model-factory'
import { executeAgentNode } from './nodes/agent'
import { executeAggregateNode } from './nodes/aggregate'
import { executeBranchNode } from './nodes/branch'
import {
  executeDecisionAgentNode,
  isDecisionAgentNode,
} from './nodes/decision-agent'
import { executeFeatureRequestNode } from './nodes/feature-request'
import {
  executeSubgraph,
  resolveIterationList,
  runIteration,
} from './nodes/iteration'
import { executePassthroughNode } from './nodes/passthrough'
import { executeRaceNode } from './nodes/race'
import { executeSwitchNode } from './nodes/switch'
import { executeTextNode } from './nodes/text'
import { executeToolNode } from './nodes/tool'
import { executeTransformNode } from './nodes/transform'
import { executeWaitNode, type RunStatusReader } from './nodes/wait'
import { executeWorkflowNode, type ChildWorkflowRunner } from './nodes/workflow'
import type { ReferenceKind } from './references'
import type { RunRecorder } from './run-recorder'
import type { ExecuteInstruction } from './scheduler'
import { settingsOf, type WfRuntimeSettings } from './settings'
import { withoutUserProgress, type StreamSink } from './stream-sink'
import type { ToolRegistry } from './tool-registry'

// Recorder-free, scheduler-free node dispatch. This is the shared seam between
// the in-process executor and the Cloudflare `GraphWorkflow`: each backend owns
// durability (inline await vs `step.do`) and persistence (the recorder), while
// `runNode` owns node semantics. Keeping it pure means the two backends can't
// drift in what a node *does*.

export type NodeRunResult = {
  /** Fed to `scheduler.report()` → becomes downstream input. */
  schedulerOutput: unknown
  /** Persisted to the run-step row's `output`. */
  recordedOutput: unknown
  meta?: unknown
  /**
   * Routing kinds only (branch/switch) — the decision that selects the live
   * outgoing edge. A branch emits 'yes'|'no'; a switch emits a case key or
   * 'else'. Matched against `edge.condition`. A decision agent reports none: it
   * answers, and a Switch downstream routes on its `verdict`.
   */
  branchResult?: string
  branchReasoning?: string
}

export type RunNodeContext<TDeps> = RunFlags & {
  getModel: ModelFactory
  /**
   * Resolves a decision agent's `modelId` to a decider (from
   * `WfSdkConfig.getDecider`). Omitted when the host wired no decision provider
   * — an agent node pointing at a decision agent then fails with a message
   * naming the missing hook, which is a better failure than a crash inside the
   * node.
   */
  getDecider?: DeciderFactory
  toolRegistry: ToolRegistry<TDeps>
  /**
   * The host's reference-kind catalog (`WfSdkConfig.referenceKinds`, `[]` when
   * none). Required, not optional, so a backend that builds this context and
   * forgets it fails typecheck instead of silently running every agent without
   * its references.
   */
  referenceKinds: readonly ReferenceKind[]
  toolDeps: TDeps
  /** Live node-output cache (from `scheduler.getOutputs()`) for tool refs. */
  nodeOutputs: Map<string, unknown>
  promptVariables?: Record<string, string | undefined>
  /** Frozen run manifest — resolves agent nodes' `promptId` to a template. */
  manifest?: WfRunManifestEntry[]
  sink?: StreamSink
  /**
   * Host blob-ref resolver (from `WfSdkConfig.resolveBlobRef`). When present,
   * agent/tool node inputs that resolve to a {@link WfBlobRef} are rehydrated to
   * their real value before the node runs. Omitted → refs pass through as-is.
   */
  resolveBlobRef?: BlobRefResolver<TDeps>
  /**
   * Time budget for this node's model work, derived by the backend from the
   * node's durable step timeout. Bounds the whole agent loop, each model
   * round-trip, and each tool call FROM INSIDE the step, so an overrun is
   * catchable and loggable instead of the runtime killing the closure silently.
   * Omitted → unbounded (the inline executor, tests).
   */
  modelBudget?: ModelBudget
  /** The run's settings snapshot (see `./settings`); absent → code defaults. */
  settings?: WfRuntimeSettings
  /**
   * When set, an iteration node records each inner subgraph node once per item
   * (scoped by the container id + item index) through this recorder, so the run
   * viewer can drill into an individual item's trace. Omitted → iteration still
   * runs, but only its single aggregate step is persisted (by the backend).
   */
  subStepRecorder?: RunRecorder
  /**
   * The backend's ability to start a called workflow as a RUN OF ITS OWN — its
   * own `wf_run`, on the engine that workflow's own trigger declares. Supplied
   * by whichever host can actually start one.
   *
   * Omitted where nothing can be spawned: inside an inline iteration item's
   * `step.do` (nothing may nest in a step), and in the bare engine used by
   * tests and the playground. A workflow node then runs its callee's frozen
   * graph inline as a subgraph instead — see `executeWorkflowNode`.
   */
  runChildWorkflow?: ChildWorkflowRunner
  /**
   * Whether the run has been cancelled. Only a node that waits on purpose (Wait)
   * polls it; omitted → never cancelled from inside a node.
   */
  isCancelled?: () => Promise<boolean>
  /** Reads other runs' status — what a Wait node waits on. Omitted → a Wait
   * node with run ids to wait on fails, naming the missing reader. */
  getRunStatuses?: RunStatusReader
}

/**
 * The one {@link RunNodeContext} every backend hands `runNode` — the inline
 * executor, the durable `run:` step and each durable iteration item. What is
 * derived from the host config and the run context (model/decider binding,
 * registries, run flags) is built here; only what the backend owns per call
 * (deps, outputs, sink, budget, recorder, spawner) is passed in.
 *
 * `manifest` defaults to the run context's; the durable backend resolves it
 * after building its context, so it passes it separately.
 */
export function buildRunNodeContext<TDeps>(args: {
  config: WfSdkConfig<TDeps>
  runContext: RunContext
  toolDeps: TDeps
  nodeOutputs: Map<string, unknown>
  manifest?: WfRunManifestEntry[]
  sink?: StreamSink
  modelBudget?: ModelBudget
  subStepRecorder?: RunRecorder
  runChildWorkflow?: ChildWorkflowRunner
  isCancelled?: () => Promise<boolean>
  getRunStatuses?: RunStatusReader
}): RunNodeContext<TDeps> {
  const { config, runContext } = args
  const getDecider = config.getDecider
  return {
    getModel: bindModelFactory({ getModel: config.getModel, runContext }),
    // Bound the same way as `getModel`, and left undefined when the host wired
    // no decision provider — which is what makes a decision agent cleanly
    // unrunnable rather than half-present.
    getDecider: getDecider
      ? (modelId, opts) => {
          return getDecider(modelId, {
            ...runContext,
            keyPool: keyPoolForCall({
              runContext,
              agentKeyPoolId: opts?.keyPoolId,
            }),
          })
        }
      : undefined,
    toolRegistry: config.toolRegistry,
    referenceKinds: config.referenceKinds ?? [],
    toolDeps: args.toolDeps,
    nodeOutputs: args.nodeOutputs,
    promptVariables: runContext.promptVariables,
    manifest: args.manifest ?? runContext.manifest,
    sink: args.sink,
    resolveBlobRef: config.resolveBlobRef,
    ...runFlagsOf({ runContext }),
    modelBudget: args.modelBudget,
    settings: runContext.settings,
    subStepRecorder: args.subStepRecorder,
    runChildWorkflow: args.runChildWorkflow,
    isCancelled: args.isCancelled,
    getRunStatuses: args.getRunStatuses,
  }
}

export async function runNode<TDeps>(
  instruction: ExecuteInstruction,
  ctx: RunNodeContext<TDeps>,
): Promise<NodeRunResult> {
  const node = instruction.node
  const input = instruction.input

  // Bind the host blob resolver to this run's deps once — agent/tool nodes use
  // it to rehydrate any blob-ref input inside their own step. Undefined when the
  // host declares no resolver (no tool spills large values).
  const rehydrate = ctx.resolveBlobRef
    ? (value: unknown) => {
        return rehydrateBlobRefs(value, (ref) => {
          return ctx.resolveBlobRef!(ref, ctx.toolDeps)
        })
      }
    : undefined

  switch (node.kind) {
    case 'agent': {
      // A decision agent is one provider call, not a generation: the frozen
      // manifest says which kind this node points at. It answers rather than
      // forwards and routes nothing itself — a Switch downstream routes on its
      // `verdict`, so it reports no `branchResult`.
      if (isDecisionAgentNode(node, ctx.manifest ?? [])) {
        if (!ctx.getDecider) {
          throw new Error(
            `Agent node ${node.id} points at a decision agent, but this host wired no \`getDecider\`. See WfSdkConfig.getDecider, or set WfSdkConfig.decisionsViaChatModels to run decisions on the host's chat models.`,
          )
        }
        const { result, meta } = await executeDecisionAgentNode({
          node,
          input,
          nodeOutputs: ctx.nodeOutputs,
          getDecider: ctx.getDecider,
          rehydrate,
          manifest: ctx.manifest ?? [],
          sink: ctx.sink,
        })
        // `reasoning` rides in the OUTPUT so an author can bind the rationale
        // into a message instead of it being inspector-only, and `verdict` /
        // `because` are what a Switch binds to route on one named outcome rather
        // than re-deriving the agent's rules over `answers.*`.
        const output = {
          answers: result.answers,
          reasoning: result.reasoning,
          verdict: result.verdict,
          because: result.because,
        }
        return { schedulerOutput: output, recordedOutput: output, meta }
      }
      const r = await executeAgentNode({
        node,
        getModel: ctx.getModel,
        toolRegistry: ctx.toolRegistry,
        referenceKinds: ctx.referenceKinds,
        toolDeps: ctx.toolDeps,
        sink: ctx.sink,
        promptVariables: ctx.promptVariables ?? {},
        nodeOutputs: ctx.nodeOutputs,
        manifest: ctx.manifest ?? [],
        rehydrate,
        ...runFlagsOf({ runContext: ctx }),
        modelBudget: ctx.modelBudget,
        // Delegation: give the node this run's full context + its own id so it
        // can synthesize spawn/await tools that launch whitelisted sub-agents
        // inline (recording each as a child step via `ctx.subStepRecorder`).
        subAgentCtx: { ctx, primaryNodeId: node.id },
      })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
        meta: r.meta,
        // A YES/NO agent routes its outgoing yes/no edges like a Branch. Its
        // output still flows downstream unchanged (unlike branch/switch, which
        // pass their input through) — the whole decision object is the value.
        branchResult: r.decision,
        branchReasoning: r.decisionReasoning,
      }
    }
    case 'tool': {
      const r = await executeToolNode({
        node,
        nodeOutputs: ctx.nodeOutputs,
        toolRegistry: ctx.toolRegistry,
        toolDeps: ctx.toolDeps,
        rehydrate,
        simulate: ctx.simulate,
        fixtures: ctx.fixtures,
        liveReads: ctx.liveReads,
        toolModes: ctx.toolModes,
      })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
        meta: r.meta,
      }
    }
    case 'wait': {
      const r = await executeWaitNode({
        node,
        nodeOutputs: ctx.nodeOutputs,
        getRunStatuses: ctx.getRunStatuses,
        sink: ctx.sink,
        budgetMs: ctx.modelBudget?.totalMs,
        isCancelled: ctx.isCancelled,
        simulate: ctx.simulate,
        pollMs: settingsOf(ctx).waitPollMs,
      })
      return { schedulerOutput: r.output, recordedOutput: r.output }
    }
    case 'branch': {
      // A Branch does NOT forward data — its output IS its decision
      // (`{ result, reasoning }`), so a downstream ref to a Branch yields the
      // boolean it decided. Nodes that need the pre-Branch data ref the producer
      // directly (all past outputs stay globally accessible). The yes/no comes
      // from a code predicate and still routes the outgoing yes/no edges.
      const r = await executeBranchNode({
        node,
        input,
        nodeOutputs: ctx.nodeOutputs,
        rehydrate,
      })
      const decision = { result: r.result, reasoning: r.reasoning }
      return {
        schedulerOutput: decision,
        recordedOutput: decision,
        branchResult: r.result,
        branchReasoning: r.reasoning,
      }
    }
    case 'switch': {
      // Multi-way sibling of `branch`: like Branch it emits its decision
      // (`{ result, reasoning }`, where result is the winning case key or
      // 'else') rather than forwarding its input, and routes its case edges.
      const r = await executeSwitchNode({
        node,
        input,
        nodeOutputs: ctx.nodeOutputs,
        rehydrate,
      })
      const decision = { result: r.result, reasoning: r.reasoning }
      return {
        schedulerOutput: decision,
        recordedOutput: decision,
        branchResult: r.result,
        branchReasoning: r.reasoning,
      }
    }
    case 'workflow': {
      // Call another workflow inline: its frozen graph runs as a subgraph and
      // its Output value becomes this node's output. The same `ctx` threads
      // through, so the callee's nodes (including nested workflow/agent nodes)
      // resolve against the identical model factory, tools, and manifest.
      const r = await executeWorkflowNode({ node, input, ctx })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
        meta: r.meta,
      }
    }
    case 'feature-request': {
      const r = await executeFeatureRequestNode({ node, input })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
        meta: r.meta,
      }
    }
    case 'passthrough': {
      // Identity/reshape node: emits an author-controlled value (a single
      // binding, an object built from bindings, or the forwarded input) so a
      // "data already exists" branch arm can feed a Race the same shape its
      // sibling arm produces. Resolves refs against the global output cache.
      const r = await executePassthroughNode({
        node,
        input,
        nodeOutputs: ctx.nodeOutputs,
        rehydrate,
      })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
      }
    }
    case 'transform': {
      // Deterministic reshape: runs the node's JSONata expression over an
      // upstream value and emits the result. Bindings can only ADDRESS data, so
      // this is the only place in the graph where one contract's shape becomes
      // another's — e.g. database rows becoming AI-SDK messages.
      const r = await executeTransformNode({
        node,
        input,
        nodeOutputs: ctx.nodeOutputs,
        rehydrate,
      })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
      }
    }
    case 'text': {
      // Deterministic text composition: fills the node's `${variable}` tokens
      // from its bindings and emits the finished string. No LLM — this is the
      // node an author reaches for when the wording is theirs, not a model's.
      const r = await executeTextNode({
        node,
        nodeOutputs: ctx.nodeOutputs,
        rehydrate,
      })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
      }
    }
    case 'race': {
      // First-to-finish join. The Scheduler already resolved `input` to the
      // winning upstream's output (single value); the node just passes it
      // through so downstream nodes consume the winner unchanged.
      const r = await executeRaceNode({ node, input })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
      }
    }
    case 'aggregate': {
      // Wait-for-all fan-in join. The Scheduler already resolved `input` to the
      // ordered list of every producer's output (one element each); the node
      // just passes that list through so a downstream sibling can iterate it.
      const r = await executeAggregateNode({ node, input })
      return {
        schedulerOutput: r.output,
        recordedOutput: r.output,
        meta: r.meta,
      }
    }
    case 'iteration': {
      // Fan the input list out over the embedded subgraph, running each item
      // inline. `runIteration` owns concurrency, stop-on-error, and ordered
      // collection; the node's output is the array of per-item results. The
      // durable Cloudflare backend drives iteration itself (each item its own
      // top-level `step.do`) rather than through this inline path, because
      // `step.do` calls cannot nest inside another step.
      //
      // The loop narrates for its whole body: its own note and per-item ticks
      // reach the user, and every step INSIDE it is muted (see
      // `withoutUserProgress` — a flat feed has nowhere to put thirty items'
      // worth of interleaved narration). Only the user level is dropped; the
      // subgraph's dev trace still flows to the same sink.
      const itemCtx = { ...ctx, sink: withoutUserProgress(ctx.sink) }
      const r = await runIteration({
        node,
        // The list is a ref into an upstream node's output, resolved against the
        // run's global outputs — not read out of the forwarded input.
        list: resolveIterationList(node, ctx.nodeOutputs),
        sink: ctx.sink,
        promptVariables: ctx.promptVariables,
        runItem: (item, index) => {
          return executeSubgraph(
            node.config.subgraph,
            item,
            itemCtx,
            ctx.subStepRecorder
              ? {
                  recorder: ctx.subStepRecorder,
                  parentNodeId: node.id,
                  itemIndex: index,
                }
              : undefined,
          )
        },
      })
      return {
        schedulerOutput: r.results,
        recordedOutput: r.results,
        meta: r.meta,
      }
    }
    default: {
      // Every executable kind is handled above, so `node` narrows to `never`
      // here — this assignment makes adding an ExecutableNode kind without a
      // case a COMPILE error rather than a runtime one. The runtime throw still
      // guards input that is wider than the type (Trigger/Output/Note are driven
      // by the loop, not dispatched here).
      const unexpected = node as { kind: string; id: string }
      node satisfies never
      throw new Error(
        `Unhandled node kind '${unexpected.kind}' for node ${unexpected.id}.`,
      )
    }
  }
}

export { errorMessage } from './error-message'
