import { beforeEach, describe, expect, test } from 'bun:test'

import { makeAgentConfig } from '../../engine/agent-test-helpers'
import { BUILTIN_COMPACTOR_ID, type AgentCompaction } from '../../engine/graph'
import type { WfDb } from '../../storage/client'
import { createAgent } from '../../storage/data'
import { freshDb } from '../../storage/db-test-helpers'

import { buildAgentHandlers } from './agents'
import { testHandlerCtx, testHandlerOptions } from './handler-test-helpers'

// Publishing checks a custom compactor can actually do the job — a conversation
// agent that writes text, and not the agent itself — and the built-in compactor,
// which lives in code, refuses every write.

const handlers = buildAgentHandlers(
  testHandlerOptions({
    config: { listModels: async () => [{ id: 'test-model', label: 'Test' }] },
  }),
)

function withCompactor(id: string): AgentCompaction {
  return { mode: 'auto', atPercent: 60, agent: { id, version: null } }
}

describe('compactor checks on publish', () => {
  let db: WfDb
  let agentId: string

  beforeEach(async () => {
    db = freshDb()
    ;({ agentId } = await createAgent(db, {
      name: 'Researcher',
      config: makeAgentConfig(),
    }))
  })

  const publish = (compaction: AgentCompaction) => { return handlers.publishAgent(
      testHandlerCtx(db, { agentId, config: makeAgentConfig({ compaction }) }),
    ) }

  test('a conversation agent that writes text is accepted', async () => {
    const { agentId: squeezer } = await createAgent(db, {
      name: 'Squeezer',
      config: makeAgentConfig({ inputKind: 'conversation', userPrompt: '' }),
    })
    await publish(withCompactor(squeezer))
  })

  test('the built-in compactor is accepted', async () => {
    await publish(withCompactor(BUILTIN_COMPACTOR_ID))
  })

  test('a task agent is refused', async () => {
    const { agentId: task } = await createAgent(db, {
      name: 'Tasker',
      config: makeAgentConfig(),
    })
    await expect(publish(withCompactor(task))).rejects.toThrow(
      /Tasker must take a conversation/,
    )
  })

  test('an agent cannot compact itself', async () => {
    await expect(publish(withCompactor(agentId))).rejects.toThrow(
      /its own compactor/,
    )
  })

  test('a missing compactor is refused', async () => {
    await expect(publish(withCompactor('gone'))).rejects.toThrow(
      /no longer exists/,
    )
  })
})

describe('the built-in compactor', () => {
  test('refuses writes to its id', async () => {
    const db = freshDb()
    await expect(
      handlers.updateAgentDraft(
        testHandlerCtx(db, {
          agentId: BUILTIN_COMPACTOR_ID,
          config: makeAgentConfig(),
        }),
      ),
    ).rejects.toThrow(/part of 007/)
    await expect(
      handlers.archiveAgent(testHandlerCtx(db, { agentId: BUILTIN_COMPACTOR_ID })),
    ).rejects.toThrow(/part of 007/)
  })
})
