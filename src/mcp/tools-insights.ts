import { z } from 'zod'

import { boundedLimit, optString, reqString, type WfMcpTool } from './tools'

// Insights: questions someone wants an agent to investigate. They are only
// RECORDED today — nothing executes them — so the useful reads are the request
// log itself and the patterns across it.

export function insightReadTools(): WfMcpTool[] {
  return [
    {
      name: 'list_insights',
      title: 'List insights',
      description:
        'Recorded insights — questions people want an agent to investigate and write up — newest first, each with its optional "useful answer" shape and who asked. Nothing runs these yet: the log exists to show what kinds of investigation are wanted (which data they need, one-off report vs. recurring watch, whether they need experiments), so read it for patterns.',
      inputSchema: {
        archived: z
          .boolean()
          .nullish()
          .describe('true lists archived insights instead of active ones.'),
        mine: z
          .boolean()
          .nullish()
          .describe('true keeps only insights you recorded.'),
        search: z.string().nullish().describe('Free-text match over the text.'),
        limit: z
          .number()
          .nullish()
          .describe('How many rows (default 50, max 200).'),
      },
      readOnly: true,
      run: async (client, args) => {
        const rows = await client.listInsights({
          archived: args.archived === true,
          mine: args.mine === true,
          search: optString(args.search),
        })
        const limit = boundedLimit(args.limit, 50, 200)
        return { total: rows.length, rows: rows.slice(0, limit) }
      },
    },
  ]
}

export function insightWriteTools(): WfMcpTool[] {
  return [
    {
      name: 'create_insight',
      title: 'Record an insight',
      description:
        'Record a question someone wants an agent to investigate and write up. It is saved as a request only — nothing runs — and attributed to the person who authorized this session. Write the goal in plain words as the asker would; put the shape of a useful answer (a ranked table, a yes/no with evidence) in `expectedOutput`.',
      inputSchema: {
        prompt: z
          .string()
          .describe('The goal, in plain words. The first sentence reads as its title.'),
        expectedOutput: z
          .string()
          .nullish()
          .describe('Optional: what a useful answer would look like.'),
      },
      readOnly: false,
      run: async (client, args) => {
        const prompt = reqString(args.prompt, 'prompt')
        const row = await client.createInsight({
          prompt,
          expectedOutput: optString(args.expectedOutput) ?? null,
        })
        return { ok: true, insight: row }
      },
    },
  ]
}
