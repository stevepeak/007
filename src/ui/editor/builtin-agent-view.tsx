import { Lock, ScrollText } from 'lucide-react'

import type { WfAgentSummary } from '../../server/protocol'
import { AgentAvatar } from '../agent-appearance'
import { WfShell } from '../shell'

import { EditorSection } from './editor-section'

/**
 * The page for an agent that is part of 007 rather than a `wf_agent` row (see
 * `WfAgentSummary.builtIn`). Read-only by construction: there is no draft to
 * edit and nothing to publish or archive, so it shows what the agent does and
 * how to get a different behaviour instead.
 */
export function BuiltinAgentView({
  agent,
  builtIn,
  className,
}: {
  agent: WfAgentSummary
  builtIn: NonNullable<WfAgentSummary['builtIn']>
  className?: string
}) {
  return (
    <WfShell
      className={className}
      scroll
      titleIcon={<AgentAvatar agent={agent} size="md" />}
      assetLabel="Built-in agent"
      crumbs={[{ label: agent.name }]}
      description={agent.description}
    >
      <div className="mx-auto max-w-3xl space-y-4 p-6">
        <p className="flex items-start gap-2 rounded-md bg-neutral-50 p-3 text-xs text-neutral-500">
          <Lock className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Part of 007, version {builtIn.version}. It can&rsquo;t be edited. It
            runs on the model of the agent it compacts, as one turn with no
            tools. To compact differently, create an agent that takes a
            conversation and writes text, and choose it as the compactor in that
            agent&rsquo;s Context compaction setting.
          </span>
        </p>
        <EditorSection
          icon={ScrollText}
          title="System prompt"
          description="How it compacts. It also receives the compacted agent's own system prompt, then the older messages as a transcript."
        >
          <pre className="text-xs whitespace-pre-wrap text-neutral-700">
            {builtIn.prompt}
          </pre>
        </EditorSection>
      </div>
    </WfShell>
  )
}
