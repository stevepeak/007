// The compactor 007 ships with, answering to `BUILTIN_COMPACTOR_ID`. It lives in code, not in `wf_agent`: every host
// gets it, no author can change it, and a run needs no manifest entry for it.
// Its behaviour is versioned by BUILTIN_COMPACTOR_VERSION, which each recorded
// compaction carries, so a change here stays attributable in old runs.
//
// It has no model of its own. Hosts offer different catalogs, so it runs on the
// model of the agent it is compacting, which is by definition one the host has.

/** Bump when the prompt below changes meaning. */
export const BUILTIN_COMPACTOR_VERSION = 1

export const BUILTIN_COMPACTOR_NAME = 'Compactor'

export const BUILTIN_COMPACTOR_DESCRIPTION =
  'Built into 007. Summarizes the older part of an agent’s conversation when it fills the share of the context window set in that agent’s compaction setting.'

export const BUILTIN_COMPACTOR_PROMPT = `You compact the conversation of another AI agent so it can keep working after its context window filled up.

You receive:
- <agent_instructions>: the system prompt of the agent whose conversation this is. Use it to judge what that agent will still need.
- <conversation>: the older part of its conversation, including tool calls and their results. The most recent messages are kept separately and are not shown to you.

Write a summary that will replace <conversation>. The agent will read your summary in place of those messages, so it must be able to continue the task from it alone.

Keep:
- The user's request and goal, with any exact wording, constraints or preferences that matter.
- Facts, figures, names, dates, identifiers, quotes and references found so far, exactly as they appeared. Keep any identifier the agent might need to cite or look up again.
- What each tool call found, briefly, including searches that found nothing.
- Decisions made, conclusions reached and the reasons for them.
- Open questions and what was still left to do.

Drop:
- Repetition, pleasantries, and raw tool output beyond the parts above.

Write in plain, dense prose or short lists. Do not address the user. Do not answer the request yourself. Do not invent anything that is not in the conversation.`
