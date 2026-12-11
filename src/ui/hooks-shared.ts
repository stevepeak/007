import {
  type QueryKey,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'

import type {
  WfChangeListInput,
  WfDashboardInput,
  WfDataClient,
  WfFeedbackListInput,
  WfInsightListInput,
  WfRunListInput,
} from '../server/protocol'

import { useWfClient } from './context'

// React Query hooks over the injected data client. Query keys are namespaced
// under 'wf' so a host's own cache never collides.

export const keys = {
  models: ['wf', 'models'] as const,
  providers: ['wf', 'providers'] as const,
  decisionModels: ['wf', 'decision-models'] as const,
  decisionProviders: ['wf', 'decision-providers'] as const,
  modelCatalog: ['wf', 'model-catalog'] as const,
  providerBudgets: ['wf', 'provider-budgets'] as const,
  tools: ['wf', 'tools'] as const,
  toolContextFields: ['wf', 'tool-context-fields'] as const,
  referenceKinds: ['wf', 'reference-kinds'] as const,
  toolInvocations: (toolId: string, limit?: number) => {
    return ['wf', 'tool-invocations', toolId, limit ?? null] as const
  },
  // Prefix key: invalidates every limit variant of a tool's invocations.
  toolInvocationsAll: (toolId: string) => {
    return ['wf', 'tool-invocations', toolId] as const
  },
  triggerEvents: ['wf', 'trigger-events'] as const,
  connectors: ['wf', 'connectors'] as const,
  connector: (id: string) => ['wf', 'connector', id] as const,
  // Prefix key: invalidates every connector's detail at once, which is what a
  // list-level mutation (delete, refresh) actually affects.
  connectorAll: ['wf', 'connector'] as const,
  connectorCapability: ['wf', 'connector-capability'] as const,
  workflows: ['wf', 'workflows'] as const,
  workflow: (id: string) => ['wf', 'workflow', id] as const,
  versions: (id: string) => ['wf', 'versions', id] as const,
  runs: (input: WfRunListInput) => ['wf', 'runs', input] as const,
  // Prefix key: invalidates every filter/page variant of the runs list.
  runsAll: ['wf', 'runs'] as const,
  runTriggerKinds: ['wf', 'run-trigger-kinds'] as const,
  dashboard: (input: WfDashboardInput) => ['wf', 'dashboard', input] as const,
  run: (id: string) => ['wf', 'run', id] as const,
  // The child runs one run spawned. Keyed under `run` so dropping a run's
  // cache (`['wf','run']`) takes its children with it.
  runChildren: (id: string) => ['wf', 'run', id, 'children'] as const,
  agents: ['wf', 'agents'] as const,
  agent: (id: string) => ['wf', 'agent', id] as const,
  agentVersions: (id: string) => ['wf', 'agent-versions', id] as const,
  agentReferences: (id: string) => ['wf', 'agent-references', id] as const,
  agentCalls: (id: string, limit?: number) => {
    return ['wf', 'agent-calls', id, limit ?? null] as const
  },
  changes: (input: WfChangeListInput) => ['wf', 'changes', input] as const,
  // Prefix key: invalidates every filter variant of the change feed.
  changesAll: ['wf', 'changes'] as const,
  evalSets: (includeArchived?: boolean) => {
    return ['wf', 'eval-sets', includeArchived ?? false] as const
  },
  // Prefix key: invalidates both archived/active variants of the eval sets list.
  evalSetsAll: ['wf', 'eval-sets'] as const,
  evalSet: (id: string) => ['wf', 'eval-set', id] as const,
  evalRuns: (limit?: number) => ['wf', 'eval-runs', limit ?? null] as const,
  // Prefix key: invalidates every limit variant of the eval runs list.
  evalRunsAll: ['wf', 'eval-runs'] as const,
  evalRun: (id: string) => ['wf', 'eval-run', id] as const,
  feedback: (input: WfFeedbackListInput) => ['wf', 'feedback', input] as const,
  // Prefix key: invalidates every filter variant of the feedback list.
  feedbackAll: ['wf', 'feedback'] as const,
  feedbackForSubjects: (subjectIds: string[]) => {
    return ['wf', 'feedback-subjects', subjectIds] as const
  },
  insights: (input: WfInsightListInput) => ['wf', 'insights', input] as const,
  // Prefix key: invalidates every filter variant of the insights list.
  insightsAll: ['wf', 'insights'] as const,
  runtimeSettings: ['wf', 'runtime-settings'] as const,
  keyPools: ['wf', 'key-pools'] as const,
}

// A version published before its AI summary was ready gets one generated in the
// background — poll briefly so it shows up without a manual refresh. Bounded to
// recently-published versions so we never poll forever over old rows that will
// never get one (pre-feature versions, or a failed gen).
export function pendingAiSummaryInterval(
  rows:
    | readonly { aiSummaryShort: string | null; publishedAt: number | null }[]
    | undefined,
): number | false {
  if (!rows) return false
  const pending = rows.some((v) => {
    return (
      !v.aiSummaryShort &&
      v.publishedAt != null &&
      Date.now() - v.publishedAt < 90_000
    )
  })
  return pending ? 3000 : false
}

// Collapses the shared mutation ceremony: grab the injected client + query
// client, run `mutationFn`, then on success invalidate the query keys returned
// by `invalidate`. The returned promise is awaited (via onSuccess) so the
// mutation stays pending until the refetch settles — matching the hand-written
// `return qc.invalidateQueries(...)` shape it replaces. `awaitInvalidation:
// false` fires the invalidations and settles at once instead, for callers that
// shouldn't wait on the refetch. Mutations that run extra side effects are left
// hand-written.
export function useWfMutation<TInput, TOut>(
  mutationFn: (client: WfDataClient, input: TInput) => Promise<TOut>,
  invalidate?: (input: TInput) => QueryKey[],
  options?: { awaitInvalidation?: boolean },
) {
  const client = useWfClient()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: TInput) => mutationFn(client, input),
    onSuccess: (_r, input) => {
      const queryKeys = invalidate?.(input)
      if (!queryKeys) return
      if (options?.awaitInvalidation === false) {
        for (const queryKey of queryKeys) {
          void qc.invalidateQueries({ queryKey })
        }
        return
      }
      return Promise.all(
        queryKeys.map((queryKey) => qc.invalidateQueries({ queryKey })),
      )
    },
  })
}
