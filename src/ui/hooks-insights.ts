import { useQuery } from '@tanstack/react-query'

import type {
  WfInsightCreateInput,
  WfInsightListInput,
} from '../server/protocol'

import { useWfClient } from './context'
import { keys, useWfMutation } from './hooks-shared'

export function useInsights(input: WfInsightListInput) {
  const client = useWfClient()
  return useQuery({
    queryKey: keys.insights(input),
    queryFn: () => client.listInsights(input),
  })
}

export function useCreateInsight() {
  return useWfMutation(
    (client, input: WfInsightCreateInput) => client.createInsight(input),
    () => [keys.insightsAll],
  )
}

export function useSetInsightArchived() {
  return useWfMutation(
    (client, input: { id: string; archived: boolean }) => {
      return client.setInsightArchived(input)
    },
    () => [keys.insightsAll],
  )
}
