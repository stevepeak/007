import { useQuery } from '@tanstack/react-query'

import type { WfRuntimeSettingsUpdateInput } from '../server/protocol'

import { useWfClient } from './context'
import { keys, useWfMutation } from './hooks-shared'

export function useRuntimeSettings() {
  const client = useWfClient()
  return useQuery({
    queryKey: keys.runtimeSettings,
    queryFn: () => client.getRuntimeSettings(),
  })
}

export function useUpdateRuntimeSettings() {
  return useWfMutation(
    (client, input: WfRuntimeSettingsUpdateInput) => {
      return client.updateRuntimeSettings(input)
    },
    () => [keys.runtimeSettings],
  )
}
