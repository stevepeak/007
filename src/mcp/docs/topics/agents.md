---
title: Agents
summary: What an agent is, every config field, how data reaches it, its output shapes, versioning, and how to edit one over MCP.
order: 50
---

An **agent** is a reusable, versioned LLM configuration (a model, prompts, tools, an output contract). Workflows never embed one: an `agent` node is a pointer at an agent by id (see [[nodes/agent]]). There are two kinds, fixed at creation and never convertible:

- **generation** — a system prompt, one user turn (or a bound chat thread), an optional tool loop, and an answer. Everything on this page.
- **decision** — a question set judged by a decision provider and rolled up into one verdict. No prompt, no tools. See [[agents/decision]].

## Versions, drafts and what a run actually uses

- An agent is an entity + one **draft** + immutable published **versions** (v1, v2, …).
- An agent node's `version` is `null` by default, which **floats to the latest published version**. A number pins that exact version.
- At run start the engine resolves every agent reachable from the graph (including sub-agent targets and agents inside called workflows, transitively) into the **run manifest** and freezes it. Publishing a new version mid-run changes nothing for that run; the next run picks it up.
- The draft is never run by a workflow. It is what `run_agent_preview` and `run_eval` with `draftAgentId` measure.
- **Publishing.** `create_agent` creates v1 (so a brand-new agent is immediately runnable once a node points at it). After that, `update_agent_draft` edits the draft and `publish_agent` publishes it — a dry run first (it names every workflow that will pick the version up), then a confirmed publish. See [[authoring]]. `discard_agent_draft` throws the draft away; `update_agent_draft({ fromVersion })` restores an old version into the draft for a rollback. `list_agent_versions` shows history. See [[versioning]].

## How data reaches an agent

There is **no implicit channel**. An incoming edge is sequencing only; it never becomes the agent's message.

- `${name}` tokens in `prompt` and `userPrompt` are the agent's **input contract** (the union of both). Each workflow node maps them in its `config.inputs` to a literal or a `ref` into an upstream node's output. Non-string values are JSON-stringified; null becomes empty. An unbound `${var}` reaches the model as the literal token (the editor flags it).
- Run-level prompt variables supplied by the host are also available; a node-bound value overrides them.
- `inputKind: "task"` (default) — the model gets exactly one user turn: the rendered `userPrompt`. It must be non-empty (save-time error otherwise).
- `inputKind: "structured"` — the agent takes a typed object described by `inputSchema` (a JSON Schema object, authored in the editor as Zod). Each top-level field is one input: a workflow node maps it in `config.inputs` like a `${var}` (its **raw** value, not stringified; unbound falls back to the run-level variable of the same name), and a parent agent passes it as a typed argument of the `spawn_*` tool (see [[agents/sub-agents]]). The object is validated against the schema; a mismatch fails the node. Text values for a non-string field are parsed as JSON (`"3"` → `3`), which is how evals and the playground supply them. The single user turn is `userPrompt` with `${field}` substituted, or — when `userPrompt` is empty — the input object as JSON. At least one field is required (save-time error otherwise).
- `inputKind: "conversation"` — the node **must** bind `config.conversation` to a message list (usually the trigger's `messages`); an unbound or non-array conversation throws at run time. A non-empty `userPrompt` is appended after the thread as the current turn.
- Spilled large values (blob refs) are rehydrated before interpolation.

## Config fields

| field | default | meaning |
| ----- | ------- | ------- |
| `modelId` | required | Composite `provider:model` id from `list_models`. |
| `prompt` | required | System prompt. Put **instructions only** here: it is the provider's cache prefix, so per-call data in it defeats prompt caching. |
| `userPrompt` | `""` | The user turn. Required for `task`; optional for `conversation` and `structured`. Per-call data goes here. |
| `toolIds` | `[]` | Registry tool ids (from `get_tool_catalog`). Only `ai-tool` entries; a function-only tool cannot be given to an agent, and saving or publishing an agent that lists one is refused. `mcp:<connectorId>:*` attaches a whole connector — every tool it advertises at run time, including ones it adds later — and `<group>:*` a whole host group (e.g. `app:*`). See [[tools]]. |
| `deferredToolIds` | `[]` | Entries of `toolIds` the model does not see up front: it gets their names through a synthesized `search_tools` tool and loads a tool's schema when it needs it, then calls it by its own id. Use it for a whole connector or group with many tools. An entry listed by its own id overrides the connector covering it. |
| `disabledToolIds` | `[]` | Tools a whole connector or group would include that this agent must not call. Tools added to it later still arrive. |
| `maxTurns` | 5 (1–100) | Rounds of tool calling before the model must answer. One turn never offers tools. A forced answering turn after tool turns sends no tools and appends a user note saying tools are gone. |
| `toolTokenBudget` | `null` | Tokens (summed across turns) the agent may spend researching; reaching it denies tools on the next turn, forcing the answer. A turn that denies tools declares none to the model at all, so it cannot call one. Bounds research, not the final answer. `null` = no ceiling. |
| `answerReservePercent` | 10 (2–50) | Share of the model's context window kept free for the answer. The loop stops calling tools when one more turn (measured from real per-turn growth) would eat into it. |
| `compaction` | `{ mode: "off", atPercent: 60, agent: null }` | Thread compaction. `mode: "auto"` replaces the older messages with one summary once the conversation reaches `atPercent` (20–90) of the model's window, then the loop carries on. See [Compaction](#compaction). |
| `maxToolFailures` | 2 (1–5) | How many times ONE tool may fail (throw) in a single execution before it is switched off for the rest of that execution. Every failure is passed back to the model as the call's result, so it can fix its arguments or try another route; at the limit, further calls to that tool don't run and instead return an error telling the model the tool is unavailable and to say in its answer what it could not check. Other tools are unaffected. The disabled tools are recorded on the step as `meta.disabledTools`. |
| `requireToolFirstTurn` | false | Turn 1 must call a tool. Inert with no tools or `maxTurns: 1`. |
| `reasoning` | false | Whether the model thinks before answering (costly; worth it for judgement and multi-step analysis, not extraction). Distinct from the node's display-only `informUser.reasoning`. Ignored by models that cannot reason. |
| `webSearch` | `"off"` | Provider-side web search: `off`, `auto` (provider decides), `on` (every reply). The query leaves unscreened — use a search tool instead when that matters. |
| `webCitations` | false | Ask the provider to footnote claims with pages read. Meaningless when `webSearch` is off. |
| `keyPoolId` | unset | The API key pool (an id from `get_key_pools`) this agent's model calls use, wherever it runs. Wins over the workflow trigger's `keyPoolId`; unset defers to it, then to the default pool. See [[key-pools]]. |
| `output` | `{ kind: "text" }` | See below. |
| `inputKind` | `"task"` | `task`, `conversation` or `structured`. See above. |
| `inputSchema` | `null` | A `structured` agent's input: a JSON Schema object. Field `description`s are what a parent agent reads to know what to send. |
| `exposedDescription` | `""` | What a **parent agent** is told about this one — appended to its `spawn_*` tool description. Write it for a model choosing whether and how to delegate: what it does, what to send, what it returns, caveats. The entity's `description` (`update_description`) is internal and never reaches a model. |
| `subAgents` | empty | Delegation whitelist and guardrails. See [[agents/sub-agents]]. |
| `referenceKinds` | `[]` | Host-defined inline reference kinds this agent writes. Non-empty appends the reference grammar to the prompt and **checks every reference against what the run actually saw** (prompt, messages, every tool result including sub-agents'); an unsourced reference is stripped to its label and a warning logged. Text output only. |

## Compaction

`compaction.mode: "auto"` keeps a long conversation going instead of letting the context guard (`answerReservePercent`) make the agent answer early.

- **When.** Before each turn, if the last request's input tokens reached `atPercent` of the model's window. Turn 1 has no reading yet, so it uses an estimate (4 characters a token) of the system prompt plus messages. That is how a long incoming chat thread can be compacted before the first call. With no `contextLength` in the manifest, compaction stands down.
- **What.** Everything before the last turn is summarized. The last turn stays word for word: the newest user message, or the last tool calls together with their results. A tool result is never split from its call. The summary replaces the older messages as one user message for every later turn of that execution.
- **Who.** `agent: null` (or `"007:compactor"`) is the **built-in compactor**. It is hard-coded in 007 and runs on this agent's own model. It is not a `wf_agent` row: `get_agent("007:compactor")` returns it with `builtIn` (its prompt and code version), `list_agents` does not list it (so no picker offers it), the agents page shows it read-only, and a write to its id is refused. Any other `agent: { id, version }` is a custom compactor: a generation agent with `inputKind: "conversation"` and text output, whose system prompt is the guide for how to compact. It runs as one turn on its own model, with no tools. Publishing checks all of that, and that it is not the agent itself. It is frozen into the run manifest like a sub-agent target, and archiving it is refused while another agent's draft or latest version uses it. Like sub-agent targets, its id is stored as-is in wf-spec, not as a slug.
- **Input to the compactor.** The compacted agent's system prompt in `<agent_instructions>` and the older messages as a plain-text transcript in `<conversation>`.
- **Limits.** At most 2 compactions per execution, failed ones included. `atPercent + answerReservePercent` must stay under 100, or the guard would always win (save-time error).
- **Failure.** A failed compaction logs a warning and the turn runs uncompacted. The context guard still protects the window.
- **Trace.** Each attempt is recorded in the step's `meta.compactions[]`: `stepNumber`, `beforeTokens`, `estimated`, message counts, the compactor, `usage`, and the `summary` or `error`. Its tokens are included in `meta.totalUsage`, priced at the agent's model.
- **Scope.** Compaction lasts for one execution. The next chat turn arrives with the full thread and compacts again if it is still over the line.

## Output kinds

- `{ kind: "text" }` → node output `{ text }` (plus `references` when `referenceKinds` is set). The only kind that can stream to the end user — see [[streaming]].
- `{ kind: "boolean" }` → `{ answer, confidence, reason, feedback }`. The node **also routes** its outgoing `yes`/`no` edges like a Branch, while its whole output still flows to refs downstream.
- `{ kind: "object", schema }` → an object matching the JSON Schema. Strict-mode providers ignore unsupported constructs; prefer nullable over optional fields.

The node's output is only the answer. Tool calls, reasoning, the rendered prompt and token usage are recorded in the step's trace (`get_run_step`), **not** in the output — a downstream `ref` cannot read them.

## Model requirements

The chosen model must support what the config needs: tool calling when `toolIds` is non-empty, structured output for `boolean`/`object`, reasoning when `reasoning` is on, web search when `webSearch` is not off. `create_agent` and `update_agent_draft` check these, plus that `modelId` and every tool id exist, before writing.

## Editing over MCP

- `get_agent` first, then `update_agent_draft` with the **whole** config — it replaces the draft outright. Fields easy to lose by omission: `subAgents`, `toolTokenBudget`, `answerReservePercent`, `compaction`, `maxToolFailures`, `requireToolFirstTurn`, `webCitations`, `referenceKinds`. The reply's `removed` names anything that disappeared.
- `run_agent_preview` runs the draft once with **simulated** tools (the model invents tool results): checks prompt, format and tool choice, not correctness.
- `run_eval({ draftAgentId })` grades the draft against its eval sets. See [[evals]].
- `list_agent_calls` shows real executions (turns, tokens, cost, tool usage, early stops) — read it before tuning `maxTurns` or budgets.
- `update_agent` changes name/icon/colour only; `update_description` the description.
- `archive_agent` retires an agent. It is refused while any live workflow (draft or latest published version) still references it, and names those workflows.
