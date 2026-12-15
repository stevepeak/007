import {
  BUILTIN_COMPACTOR_DESCRIPTION,
  BUILTIN_COMPACTOR_ID,
  BUILTIN_COMPACTOR_NAME,
  BUILTIN_COMPACTOR_PROMPT,
  BUILTIN_COMPACTOR_VERSION,
} from '../engine'

import type { WfAgentSummary } from './protocol'

/**
 * The built-in compactor as an agent summary, for the surfaces that show it:
 * `getAgent`, the agents page and the compactor picker. It has no model of its
 * own (it runs on the compacted agent's), so `modelId` is null.
 */
export function builtinCompactorSummary(): WfAgentSummary {
  return {
    id: BUILTIN_COMPACTOR_ID,
    name: BUILTIN_COMPACTOR_NAME,
    kind: 'generation',
    description: BUILTIN_COMPACTOR_DESCRIPTION,
    icon: 'Shrink',
    color: 'slate',
    createdAt: 0,
    inputVariables: [],
    output: { kind: 'text' },
    modelId: null,
    toolIds: [],
    disabledToolIds: [],
    modelRequirements: null,
    inputKind: 'conversation',
    inputSchema: null,
    exposedDescription: '',
    latestVersionNumber: null,
    workflows: [],
    decision: null,
    builtIn: {
      prompt: BUILTIN_COMPACTOR_PROMPT,
      version: BUILTIN_COMPACTOR_VERSION,
    },
  }
}
