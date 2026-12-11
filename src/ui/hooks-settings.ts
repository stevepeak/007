import { useQuery } from '@tanstack/react-query'

import type {
  WfKeyPoolsUpdateInput,
  WfRuntimeSettingsUpdateInput,
} from '../server/protocol'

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

/** The workspace's API key pools and the host credentials they can use. */
export function useKeyPools() {
  const client = useWfClient()
  return useQuery({
    queryKey: keys.keyPools,
    queryFn: () => client.getKeyPools(),
  })
}

export function useUpdateKeyPools() {
  return useWfMutation(
    (client, input: WfKeyPoolsUpdateInput) => {
      return client.updateKeyPools(input)
    },
    () => [keys.keyPools],
  )
}
