import { beforeEach, describe, expect, test } from 'bun:test'

import { makeAgentConfig } from '../../engine/agent-test-helpers'
import type { AgentCompaction, WorkflowGraph } from '../../engine/graph'
import { BUILTIN_COMPACTOR_ID } from '../../engine/graph'
import { createWfDb, type WfDb } from '../client'
import { freshD1 } from '../db-test-helpers'

import {
  archiveAgent,
  createAgent,
  listAgentsUsingCompactor,
  publishAgent,
  updateAgentDraft,
} from './authoring-agents'
import { resolveRunManifest } from './authoring-manifest'

// A custom compactor is an agent the engine calls mid-run, so the run manifest
// must freeze it like a sub-agent target, and archiving it must be refused while
// a live agent still compacts with it.

function graphFor(agentId: string): WorkflowGraph {
  return {
    version: 1,
    nodes: [
      {
        id: 'a',
        kind: 'agent',
        label: 'a',
        position: { x: 0, y: 0 },
        informUser: { mode: 'off' },
        config: { agentId, version: null, inputs: {} },
      },
    ],
    edges: [],
  }
}

describe('custom compactor references', () => {
  let db: WfDb
  let compactorId: string

  beforeEach(async () => {
    db = createWfDb(freshD1())
    ;({ agentId: compactorId } = await createAgent(db, {
      name: 'Squeezer',
      config: makeAgentConfig({
        prompt: 'Compact.',
        inputKind: 'conversation',
        userPrompt: '',
      }),
    }))
  })

  const agentCompactingWith = async (compaction: AgentCompaction) => {
    const { agentId } = await createAgent(db, {
      name: 'Researcher',
      config: makeAgentConfig({ compaction }),
    })
    return agentId
  }

  test('the run manifest freezes a custom compactor', async () => {
    const agentId = await agentCompactingWith({
      mode: 'auto',
      atPercent: 60,
      agent: { id: compactorId, version: null },
    })
    const manifest = await resolveRunManifest(db, graphFor(agentId))
    expect(manifest.map((e) => e.name).sort()).toEqual([
      'Researcher',
      'Squeezer',
    ])
  })

  test('the built-in compactor needs no manifest entry', async () => {
    const agentId = await agentCompactingWith({
      mode: 'auto',
      atPercent: 60,
      agent: { id: BUILTIN_COMPACTOR_ID, version: null },
    })
    const manifest = await resolveRunManifest(db, graphFor(agentId))
    expect(manifest.map((e) => e.name)).toEqual(['Researcher'])
  })

  test('archiving a compactor in use is refused, and names the agent', async () => {
    await agentCompactingWith({
      mode: 'auto',
      atPercent: 60,
      agent: { id: compactorId, version: null },
    })
    await expect(archiveAgent(db, { agentId: compactorId })).rejects.toThrow(
      /Researcher uses this agent as a compactor/,
    )
  })

  test('a draft that compacts with it counts too', async () => {
    const agentId = await agentCompactingWith({
      mode: 'off',
      atPercent: 60,
      agent: null,
    })
    await updateAgentDraft(db, {
      agentId,
      config: makeAgentConfig({
        compaction: {
          mode: 'auto',
          atPercent: 60,
          agent: { id: compactorId, version: null },
        },
      }),
    })
    expect(await listAgentsUsingCompactor(db, { agentId: compactorId })).toEqual([
      { id: agentId, name: 'Researcher' },
    ])
  })

  test('only the latest published version counts, and compaction must be on', async () => {
    const agentId = await agentCompactingWith({
      mode: 'auto',
      atPercent: 60,
      agent: { id: compactorId, version: null },
    })
    await publishAgent(db, {
      agentId,
      config: makeAgentConfig({
        compaction: {
          mode: 'off',
          atPercent: 60,
          agent: { id: compactorId, version: null },
        },
      }),
    })
    expect(await listAgentsUsingCompactor(db, { agentId: compactorId })).toEqual([])
    await archiveAgent(db, { agentId: compactorId })
  })
})
