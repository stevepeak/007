export {
  agentConfigSchema,
  agentCompactionSchema,
  BUILTIN_COMPACTOR_ID,
  COMPACTION_MODES,
  customCompactorRef,
  DEFAULT_COMPACT_AT_PERCENT,
  type AgentCompaction,
  type CompactionMode,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_TOOL_FAILURES,
  MAX_TOOL_FAILURES_CEILING,
  agentInputVariables,
  AGENT_INPUT_KINDS,
  structuredInputFields,
  agentModelRequirements,
  agentFromManifest,
  workflowFromManifest,
  agentOutputSchema,
  argBindingSchema,
  buildIterationSubgraph,
  buildStarterGraph,
  inferPromptVariables,
  isPromptVariableName,
  PROMPT_TOKEN_RE,
  PROMPT_VARIABLE_RE,
  promptVariableName,
  unescapePromptVariables,
  subAgentsConfigSchema,
  subAgentTargetSchema,
  type SubAgentsConfig,
  type SubAgentTarget,
  WF_NODE_KINDS,
  workflowEdgeSchema,
  workflowGraphSchema,
  workflowGraphShapeSchema,
  workflowNodeSchema,
  DEFAULT_WF_ENGINE,
  resolveGraphEngine,
  resolveGraphKeyPoolId,
  resolveGraphTriggerKind,
  WF_ENGINES,
  wfEngineSchema,
  type WfEngine,
  ITERATION_ITEM_EXECUTIONS,
  iterationItemExecutionSchema,
  type IterationItemExecution,
  ITERATION_MAX_ITEMS_CEILING,
  ITERATION_MAX_ITEMS_DEFAULT,
  ITERATION_MAX_ITEMS_FALLBACK,
  backfillIterationLimits,
  type ArgBinding,
  type RefBinding,
  type AgentConfig,
  type AgentNode,
  type AgentOutput,
  type AgentInputKind,
  type NewWorkflowTrigger,
  type BranchNode,
  type BranchOperator,
  BRANCH_ARMS,
  BRANCH_OPERATORS,
  VALUELESS_BRANCH_OPERATORS,
  branchOperatorTakesValue,
  DECISION_NODE_KINDS,
  // The decision-provider domain (`decision.ts`) — the second kind of provider,
  // and the decision agents that judge with it.
  DECISION_QUESTION_TYPES,
  DEFAULT_DECISION_THRESHOLD,
  DecisionStateTooLargeError,
  buildProviderQuestion,
  chunkQuestions,
  distributionConfidence,
  questionChoices,
  resolveVerdict,
  resolveVerdicts,
  supportsQuestionType,
  unsupportedQuestionTypes,
  verdictReasoning,
  type BooleanQuestion,
  type CategoryQuestion,
  type Decider,
  type DecisionAnswer,
  type DecisionDistributionEntry,
  type DecisionModelOption,
  type DecisionOption,
  type DecisionProvider,
  type DecisionProviderKind,
  type DecisionQuestion,
  type DecisionQuestionType,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionUsage,
  type DecisionVerdict,
  type ScaleQuestion,
  BOOKEND_NODE_KINDS,
  type InformUser,
  isBookendKind,
  isDecisionKind,
  isWfNodeKind,
  SWITCH_DEFAULT_CASE,
  nextSwitchCaseKey,
  switchArmName,
  type SwitchNode,
  type FeatureRequestNode,
  type PassthroughNode,
  type TextNode,
  type TransformNode,
  TRANSFORM_OUTPUT_SHAPES,
  type TransformOutputShape,
  type AggregateNode,
  type IterationNode,
  nodeExecutionSchema,
  type NodeExecution,
  type NoteNode,
  type OutputNode,
  type RaceNode,
  type ToolNode,
  type WaitNode,
  WAIT_MAX_TIMEOUT_MS,
  type TriggerNode,
  type WfAgentManifestEntry,
  type WfWorkflowManifestEntry,
  type WfNodeKind,
  type WfRunManifestEntry,
  type WfRunManifestRef,
  type WorkflowCallNode,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
  WEB_SEARCH_MODES,
  type WebSearchMode,
} from './graph'
export {
  agentOutputJsonSchema,
  BOOLEAN_OUTPUT_SCHEMA,
  BOOLEAN_OUTPUT_SOURCE,
  compileZodSource,
  formatZodSource,
  TEXT_OUTPUT_SCHEMA,
  zodSourceFromJsonSchema,
  type CompileResult,
  type JsonSchema,
} from './agent-output'
export {
  describeNode,
  NodeOutputs,
  resolveBinding,
  resolvePath,
} from './binding'
export {
  isBlobRef,
  makeBlobRef,
  rehydrateBlobRefs,
  WF_BLOB_REF_TAG,
  type BlobRehydrate,
  type WfBlobRef,
} from './blob-ref'
// Which capabilities a model is KNOWN to lack of the ones an agent needs
// (`agentModelRequirements`, above) — the gate behind every model picker, and
// behind `create_agent`'s refusal to store an agent its model cannot run.
export {
  mergeModelRequirements,
  REQUIREMENT_REASON,
  unmetRequirements,
  unmetRequirementsReason,
} from './model-capabilities'
export { answerCriticalIds } from './graph-answer-cone'
export { fastTrackIds } from './graph-fast-track'
export { ancestorIds, predecessorIds } from './graph-traverse'
export {
  nodeRefs,
  stripGraphRefsTo,
  stripNodeRefsTo,
  type NodeRef,
} from './graph-bindings'
export {
  AI_NODE_TIMEOUT_MS,
  DEFAULT_NODE_TIMEOUT_MS,
  defaultNodeTimeoutMs,
  resolveNodeTimeoutMs,
} from './node-timeout'
export {
  DEFAULT_RUNTIME_SETTINGS,
  providerRequestTimeoutFor,
  resolveRuntimeSettings,
  runtimeSettingDef,
  settingsOf,
  validateRuntimeSettings,
  WF_RUNTIME_SETTING_DEFS,
  WF_RUNTIME_SETTING_GROUP_INFO,
  WF_RUNTIME_SETTING_GROUPS,
  type WfRuntimeSettingDef,
  type WfRuntimeSettingGroup,
  type WfRuntimeSettingIssue,
  type WfRuntimeSettingKey,
  type WfRuntimeSettings,
  type WfRuntimeSettingsPatch,
} from './settings'
export {
  EMPTY_KEY_POOLS,
  KEY_POOL_ID_PATTERN,
  keyPoolIdSchema,
  resolveKeyPool,
  resolveKeyPools,
  wfKeyPoolSchema,
  wfKeyPoolsSchema,
  type ResolvedKeyPool,
  type WfCredential,
  type WfKeyPool,
  type WfKeyPools,
} from './key-pools'
export { nodeSpanLabel } from './node-label'
// The node-kind registry — one descriptor per kind (label, icon name, timeout
// class, palette copy) plus the matching seed table. Adding a kind is an entry
// in each; every consumer that must react fails to compile until then.
export {
  NODE_KIND_REGISTRY,
  NODE_KIND_CATEGORY_ORDER,
  nodeKindDescriptor,
  nodeKindLabel,
  type NodeKindCategory,
  type NodeKindDescriptor,
  type NodeKindIconName,
  type NodeKindPalette,
} from './graph-kinds'
export {
  NODE_KIND_SEEDS,
  type NodeSeedDefaults,
  type WorkflowNodeSeed,
} from './node-kind-seeds'
export { nodeProgressMessage } from './node-progress'
export {
  ITEM_TITLE_MAX_LENGTH,
  ITEM_TITLE_TOKEN_RE,
  iterationItemLabel,
  iterationItemListLabel,
  iterationItemTitle,
  itemTitleTokens,
} from './item-title'
export {
  collectGraphIssues,
  type GraphIssue,
  type GraphIssueSeverity,
} from './graph-issues'
export { collectToolArgIssues, type ToolInputSchemas } from './graph-tool-args'
export {
  collectAgentRefIssues,
  type AgentRefEntry,
  type AgentRefIndex,
} from './graph-agent-refs'
export {
  collectDecisionWiringIssues,
  decisionWiringEntry,
  type DecisionWiringEntry,
  type DecisionWiringIndex,
} from './graph-decision-wiring'
export {
  DEFAULT_NODE_BUDGET,
  Scheduler,
  WorkflowBudgetError,
  WorkflowStalledError,
  type BatchItem,
  type ExecutableNode,
  type ExecuteInstruction,
  type OutputInstruction,
  type ReportResult,
  type SchedulerInstruction,
  type StallInstruction,
} from './scheduler'
export {
  executeWorkflow,
  type ExecuteWorkflowDeps,
  type ExecuteWorkflowResult,
} from './executor'
export {
  errorMessage,
  runNode,
  type NodeRunResult,
  type RunNodeContext,
} from './run-node'
export {
  createMemoryRunRecorder,
  type RecordStepArgs,
  type RunRecorder,
  type WfRunStepStatus,
} from './run-recorder'
export {
  buildAgentToolSet,
  simulatedToolOutput,
  type SimulateContext,
  type ToolMeta,
  type ToolOrigin,
  type ToolRegistry,
  type ToolRegistryEntry,
  type ToolSideEffect,
} from './tool-registry'
export {
  strictifyJsonSchema,
  strictifySchema,
  strictifyToolSet,
  strictSchema,
  stripDialectNulls,
  toStrictJsonSchema,
} from './strict-schema'
export {
  ANY_FAILURE_ROUTE,
  classifyFailure,
  FAILURE_HANDLER_ROUTE_LABELS,
  FAILURE_HANDLER_ROUTES,
  FAILURE_ROUTE_LABELS,
  FAILURE_ROUTES,
  isFailureHandlerRoute,
  isFailureRoute,
  RunCancelledError,
  tagFailure,
  type CancelledBy,
  type FailureHandlerRoute,
  type FailureRoute,
  type RunFailurePayload,
} from './failure-route'
export {
  failureHandlerGraphOf,
  failureHandlerNodeIds,
  failureHandlerOf,
  failureHandlerProblems,
  failureHandlerRoutes,
} from './graph-failure-handler'
export {
  describeTriggerEvents,
  ITERATION_ITEM_TRIGGER_KIND,
  RUN_FAILURE_TRIGGER_KIND,
  MANUAL_TRIGGER_KIND,
  PERIODIC_TRIGGER_KIND,
  resolveTriggerInput,
  triggerModeOf,
  type RunIdentity,
  type TriggerEntry,
  type TriggerEventField,
  type TriggerEventOption,
  type TriggerMode,
  type TriggerRegistry,
} from './trigger-registry'
export {
  createMemorySink,
  withoutUserProgress,
  type RunAnswerChunk,
  type RunLogEntry,
  type RunLogLevel,
  type StreamSink,
} from './stream-sink'
export type { StartGraphRunInput, StartGraphRunResult } from './run-input'
export {
  WORKSPACE_CONNECTION_OWNER,
  type WfConnectionOwner,
} from './connection-owner'
export {
  deriveRunProgress,
  type ProgressStep,
  type WfRunProgress,
} from './run-progress'
export {
  consoleWfLogger,
  defineWfConfig,
  keyPoolForCall,
  resolveWfLogger,
  type AgentUsageRef,
  type BlobRefResolver,
  type ModelCapabilities,
  type ModelCatalog,
  type ModelCatalogEntry,
  type ModelKind,
  type ModelFactory,
  type ModelListContext,
  type ModelOption,
  type ModelProvider,
  type ModelProviderKind,
  type ModelProviderStatus,
  type ProviderBudget,
  type RunCompletion,
  type RunContext,
  type RunFailure,
  type WfLogger,
  type WfRunLimits,
  type WfSdkConfig,
} from './config'
// Per-kind node executors — exported for hosts that compose custom backends.
export {
  executeAgentNode,
  stepAgentVersion,
  type AgentNodeMeta,
  type AgentNodeResult,
} from './nodes/agent'
export {
  executeBranchNode,
  looseEquals,
  type BranchNodeResult,
} from './nodes/branch'
export { executeSwitchNode, type SwitchNodeResult } from './nodes/switch'
export {
  executeToolNode,
  type ToolNodeMeta,
  type ToolNodeResult,
} from './nodes/tool'
export {
  executeWaitNode,
  WAIT_POLL_INTERVAL_MS,
  type RunStatusReader,
  type WaitNodeOutput,
} from './nodes/wait'
export {
  executeFeatureRequestNode,
  type FeatureRequestNodeResult,
} from './nodes/feature-request'
export {
  executePassthroughNode,
  type PassthroughNodeResult,
} from './nodes/passthrough'
export {
  executeTransformNode,
  type TransformNodeResult,
} from './nodes/transform'
export { executeTextNode, type TextNodeResult } from './nodes/text'
export { executeRaceNode, type RaceNodeResult } from './nodes/race'
export {
  executeAggregateNode,
  type AggregateNodeResult,
} from './nodes/aggregate'
export {
  executeSubgraph,
  iterationItemLimit,
  IterationTooManyItemsError,
  runIteration,
  type IterationErrorPlaceholder,
  type IterationItemStatus,
  type IterationResult,
} from './nodes/iteration'
export {
  buildCalleeTriggerInput,
  executeWorkflowNode,
  type ChildWorkflowRunner,
  type WorkflowNodeMeta,
  type WorkflowNodeResult,
} from './nodes/workflow'
export {
  previewSpawnTools,
  synthesizeTargets,
  type SynthesizedTarget,
  type TargetDisplay,
} from './nodes/sub-agent-tools'
export { CONFIG_FIELDS, changedFields } from './config-fields'
export {
  changedEntityMetaFields,
  changedEvalRowFields,
  changedEvalSetFields,
} from './change-fields'

// A `Decider` over any chat model, via structured output. The `decisionsViaChatModels`
// flag wires this for you; it is exported for a host assembling a hybrid catalog
// (a native decider for some models, emulation for the rest).
export { createChatDecider, type ChatDeciderOptions } from './decision-chat'

// ── Decision agents (ART-238) ───────────────────────────────────────────────
// A second kind of `wf_agent`: a question set judged by a decider and rolled up
// into one verdict. `agent-kind.ts` holds the discriminator (also read by the
// storage schema), `decision-agent-schema.ts` the authored shape, and
// `decision-agent.ts` the direct invoke path the playground, the eval runner
// and MCP all call — no graph, no manifest, one provider call.
export {
  EVAL_WRAPPER_NAME_PREFIX,
  evalWrapperName,
} from './eval-wrapper-name'
export {
  DEFAULT_AGENT_KIND,
  WF_AGENT_KINDS,
  toAgentKind,
  type WfAgentKind,
} from './agent-kind'
export {
  DECISION_CONDITION_OPS,
  DECISION_CONDITION_OPS_BY_TYPE,
  decisionAgentChoiceSchema,
  decisionAgentConfigIssues,
  decisionAgentConfigSchema,
  decisionAgentInputVariables,
  decisionAgentProviderChoices,
  decisionAgentQuestionSchema,
  decisionRuleConditionSchema,
  decisionRuleSchema,
  starterDecisionAgentConfig,
  type AnyAgentConfig,
  type DecisionAgentChoice,
  type DecisionAgentConfig,
  type DecisionAgentQuestion,
  type DecisionConditionOp,
  type DecisionRule,
  type DecisionRuleCondition,
} from './decision-agent-schema'
export {
  applyDecisionRules,
  decisionAgentQuestions,
  decisionAgentReasoning,
  inputTrimSummary,
  runDecisionAgent,
  type DecisionAgentResult,
  type DecisionInputTrim,
  type DecisionInputTrimmedValue,
  type DecisionRollup,
  type RunDecisionAgentInput,
} from './decision-agent'
export {
  BUILTIN_COMPACTOR_DESCRIPTION,
  BUILTIN_COMPACTOR_NAME,
  BUILTIN_COMPACTOR_PROMPT,
  BUILTIN_COMPACTOR_VERSION,
} from './builtin-compactor'
