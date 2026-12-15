import { Shrink } from 'lucide-react'
import { useMemo } from 'react'

import {
  BUILTIN_COMPACTOR_ID,
  DEFAULT_COMPACT_AT_PERCENT,
  type AgentConfig,
} from '../../engine'
import { builtinCompactorSummary } from '../../server/builtin-agents'
import { AgentSelect } from '../agent-select'
import { useWfComponents } from '../context'
import { useAgents } from '../hooks'

import { EditorSection } from './editor-section'
import { fmt, humanTokens } from './format-tokens'

// The agent editor's "Context compaction" section. Its own section rather than
// part of the tool budget: a one-turn chat agent has no tool loop, yet a long
// thread is exactly what fills its window.

export function AgentCompactionSection({
  agentId,
  config,
  patch,
  contextLength,
  modelLabel,
}: {
  agentId: string
  config: AgentConfig
  patch: (next: Partial<AgentConfig>) => void
  contextLength?: number
  modelLabel?: string
}) {
  const { Checkbox, Input, Label } = useWfComponents()
  const { compaction } = config
  const on = compaction.mode === 'auto'
  const set = (next: Partial<AgentConfig['compaction']>) => {
    patch({ compaction: { ...compaction, ...next } })
  }

  // The built-in first, then every agent that can do the job: a generation
  // agent that takes a conversation and writes text, other than this one.
  const agents = useAgents()
  const options = useMemo(() => {
    return [
      builtinCompactorSummary(),
      ...(agents.data ?? []).filter((a) => {
        return (
          a.id !== agentId &&
          a.kind === 'generation' &&
          a.inputKind === 'conversation' &&
          a.output?.kind === 'text'
        )
      }),
    ]
  }, [agents.data, agentId])

  const maxPercent = Math.min(90, 99 - config.answerReservePercent)
  const thresholdTokens =
    contextLength != null
      ? Math.floor((contextLength * compaction.atPercent) / 100)
      : null

  return (
    <EditorSection
      icon={Shrink}
      title="Context compaction"
      collapsible
      defaultCollapsed={!on}
      badge={on ? undefined : 'Off'}
      description="Summarize the older part of a long conversation so the agent can keep going."
    >
      <label className="flex cursor-pointer items-start gap-2.5">
        <span className="min-w-0 flex-1">
          <span className="text-foreground block text-sm font-medium">
            Compact automatically
          </span>
          <span className="mt-0.5 block text-xs text-neutral-400">
            When the conversation fills the share of the context window set
            below, everything before the latest turn is replaced by one summary
            written by the compactor. Without it, the agent stops researching
            and answers once the window is nearly full.
          </span>
        </span>
        <Checkbox
          className="mt-0.5"
          checked={on}
          onChange={(e) => {
            return set({
              mode: e.target.checked ? 'auto' : 'off',
              atPercent: Math.min(compaction.atPercent, maxPercent),
            })
          }}
        />
      </label>

      {on ? (
        <>
          <div className="space-y-2 border-t border-neutral-200 pt-4">
            <Label>Compact at</Label>
            <div className="flex items-center gap-1">
              <Input
                type="number"
                min={20}
                max={maxPercent}
                className="max-w-[5rem]"
                value={compaction.atPercent}
                onChange={(e) => {
                  return set({
                    atPercent: Math.min(
                      maxPercent,
                      Math.max(
                        20,
                        Number.parseInt(e.target.value, 10) ||
                          DEFAULT_COMPACT_AT_PERCENT,
                      ),
                    ),
                  })
                }}
              />
              <span className="text-sm text-neutral-400">
                % of the context window
              </span>
            </div>
            <p className="text-xs text-neutral-400">
              {thresholdTokens != null ? (
                <>
                  Compacts at{' '}
                  <strong className="text-neutral-600">
                    {fmt(thresholdTokens)} tokens
                  </strong>{' '}
                  of {modelLabel ?? 'this model'}&rsquo;s{' '}
                  {humanTokens(contextLength as number)} window.{' '}
                </>
              ) : null}
              At most {maxPercent}%, so it runs before the room kept for the
              answer ({config.answerReservePercent}%) stops the agent. Each
              run compacts at most twice. Defaults to{' '}
              {DEFAULT_COMPACT_AT_PERCENT}%.
            </p>
            {contextLength == null ? (
              <p className="text-xs text-amber-600">
                {modelLabel ?? 'This model'} reports no context window, so
                compaction never triggers.
              </p>
            ) : null}
          </div>

          <div
            className="space-y-2 border-t border-neutral-200 pt-4"
          >
            <Label>Compactor</Label>
            <AgentSelect
              agents={options}
              value={{
                agentId: compaction.agent?.id ?? BUILTIN_COMPACTOR_ID,
                version: compaction.agent?.version ?? null,
              }}
              onChange={(v) => {
                return set({
                  agent:
                    v.agentId === BUILTIN_COMPACTOR_ID
                      ? null
                      : { id: v.agentId, version: v.version },
                })
              }}
            />
            <p className="text-xs text-neutral-400">
              The built-in compactor runs on this agent&rsquo;s model. Any
              agent that takes a conversation and writes text can compact
              instead: its system prompt is the guide for what a summary
              keeps. It runs as one turn with no tools.
            </p>
          </div>
        </>
      ) : null}
    </EditorSection>
  )
}
