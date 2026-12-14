---
title: Limits and defaults
summary: Every hard number an author can hit — turns, budgets, timeouts, retries, iteration widths, size caps, and how much an MCP result shows.
order: 95
---

Numbers are this build's defaults. A host can raise a few of them (noted), and per-node `execution` settings override the timeout and retry defaults (see [[execution]]). The timeouts, budgets and retry counts marked ⚙ are **workspace settings**: read them with `get_settings`, change them with `update_settings` or the console's Settings page.

## Workspace settings

A run **snapshots** the settings when it starts, and every child run inherits that snapshot. A save never changes a run already in flight; a run started before settings existed uses the defaults below. Per node the order is: its own `execution` policy, then these settings, then the code default. An eval run's override still only tightens.

| key | default | allowed | suggested | what it bounds |
| --- | ------- | ------- | --------- | -------------- |
| `aiNodeTimeoutMs` | 20 min | 2–60 min | 10–30 min | Agent, workflow, wait and iteration-item nodes. |
| `nodeTimeoutMs` | 60 s | 5 s–15 min | 30 s–3 min | Every other node. |
| `aiNodeRetries` | 3 | 0–10 | 1–3 | Durable-engine step retries for AI kinds. |
| `nodeRetries` | 2 | 0–10 | 1–3 | Durable-engine step retries for other kinds. |
| `stepSlackMs` | 3 min | 10 s–10 min | 1–3 min | Kept back from the node timeout so an overrun is recorded; never more than ¼ of it. |
| `modelRoundTripMs` | 8 min | 30 s–30 min | 3–10 min | One model request. Must fit inside the AI node budget. |
| `toolCallMs` | 90 s | 5 s–15 min | 30 s–3 min | One tool call inside an agent. |
| `modelMaxRetries` | 1 | 0–3 | 0–1 | Provider retries inside one model call. |
| `providerRequestTimeoutEvalMs` | 90 s | 10 s–20 min | 90 s–5 min | One provider request in an eval run or a judge — for a non-streaming call, the whole answer. |
| `providerRequestTimeoutMs` | off | off, 30 s–30 min | 8–15 min | The same for production runs. Must be under the AI node budget. |
| `waitPollMs` | 5 s | 1–60 s | 3–15 s | How often a Wait node re-reads the runs it waits on. |
| `inlineHeartbeatMs` | 30 s | 5 s–5 min | 15–60 s | Inline engine liveness check; also the worst-case resume delay. |
| `inlineMaxResumes` | 2 | 0–5 | 1–3 | Inline restarts survived before the run is failed. |
| `mcpCallTimeoutMs` | 30 s | 2 s–5 min | 15–60 s | One call to a connected MCP server during a run. |
| `evalWaitMs` | 15 min | 1–60 min | 10–20 min | How long a sweep waits on one cell. |
| `evalNodeTimeoutMs` | 12 min | 1–60 min | 8–15 min | Node timeout inside eval runs (tightens only). Must be ≤ `evalWaitMs`. |
| `runAgentTimeoutMs` | 10 s | 1 s–5 min | 5–30 s | A direct agent call from host code that sets no timeout of its own. |

A value outside its allowed range, or a combination that breaks a rule, is rejected; outside the suggested range saves with a warning. Every save is recorded in the change history (entity kind `setting`).

## Agents

| setting | range | default | notes |
| ------- | ----- | ------- | ----- |
| `maxTurns` | 1–100 | 5 | Rounds of tool calling before a final answer is forced. One turn never offers tools. The editor warns above 20. |
| `toolTokenBudget` | ≥ 1000, or null | null (no cap) | Tokens spent *researching* before the answer is forced. The answer itself is not capped. |
| `answerReservePercent` | 2–50 | 10 | Share of the model's context window kept free for the answer. Tool calling stops before it would be eaten. |
| `maxToolFailures` | 1–5 | 2 | Failures one tool may have in one agent execution before it is switched off for the rest of it. Other tools keep working. |
| structured-output re-issue | — | 2 attempts | A malformed structured answer is re-requested once inside the node. |
| provider retries per model call | — | 1 ⚙ | On top of the first attempt. |
| one model round trip | — | 8 min ⚙ | Catches a stalled connection. |
| one tool call inside an agent | — | 90 s ⚙ | |
| in-process budget | — | node timeout − slack, min 30 s | Slack is ¼ of the timeout, capped at 3 min: a 20 min node gets about 17 min of work, a 3 min node about 2¼ min. Hitting it aborts the node and is **not retried**. |

Sub-agent delegation (see [[agents/sub-agents]]):

| setting | range | default |
| ------- | ----- | ------- |
| `maxConcurrent` | 1–20 | 4 |
| `maxSpawns` | 1–50 | 10 |

## Nodes and runs

| limit | value | notes |
| ----- | ----- | ----- |
| Node timeout: `agent`, `workflow`, `iteration` (per item), `wait` | 20 min ⚙ | Override with `execution.timeoutMs`. A Wait node's own `config.timeoutMs` (max 15 min) ends it first. |
| Node timeout: everything else | 60 s ⚙ | |
| Durable-engine step retries: AI kinds | 3 ⚙, exponential from 5 s | Default when `execution.retries` is unset. |
| Durable-engine step retries: other kinds | 2 ⚙, exponential from 3 s | |
| `execution.retries.limit` | 0–10 | Retries after the first attempt. The inline engine has no step retries. |
| Inline engine restarts survived | 2 ⚙ | After that the run is failed. |
| Node executions per graph walk | 256 | Exceeding it fails the run. The host can raise it. |
| Nested workflow-call depth | 16 | Reference cycles are rejected outright. |
| Transform expression | 2 s, stack depth 200 | Per evaluation. |
| Text body / prompts | no schema limit | The whole graph or config is stored as one JSON value per version, so the database's row size is the practical bound. |
| Large step values | > 128 KB strings are spilled | On the durable engine, oversized strings become blob refs (if the host wired storage), because a step's result is capped near 1 MiB. Readers rehydrate them transparently. |
| Stored error detail | 16,000 chars | Raw model text inside it: 2,000 chars. |
| Run note | 8,000 chars | |
| Run retention | none automatic | Runs are kept until `prune_runs` deletes them: a dry run, then a confirmed call per page (500 by default, 1,000 at most). Its cutoff must be at least 1 day old. Eval runs, unsettled runs and runs with an unsettled parent or child are kept. |

## Iteration

| setting | inline items | durable items |
| ------- | ------------ | ------------- |
| `maxItems` ceiling (lint) | 500 | 1000 |
| `maxItems` default on a new node | 100 | 500 |
| bound applied to a legacy node with none | 1000 | 1000 |
| `concurrency` | 1–20, default 4 | same |
| item title | 80 chars | same |

A list longer than `maxItems` fails the node with a too-many-items error, which is never retried. See [[nodes/iteration]].

## Evals

| limit | value |
| ----- | ----- |
| Cells one MCP-launched sweep may request (`run_eval`) | 100 |
| Concurrency choices | 1, 2, 4, 8 (default 2) |
| Circuit breaker | stops after 3 consecutive cell errors |
| Eval node timeout | 12 min per node, about 9 min of agent work (tightens only) ⚙ |
| How long a cell is waited on | 15 min ⚙ |
| Judge attempts | 2 |
| Fixture size when drafting a sample from a run (`draft_sample_from_run`) | 20,000 chars per fixture |
| Result rows returned in detail by `get_eval_run` | 60 (roll-ups always cover everything) |

## What MCP results show

Results are clipped so a trace fits in context. A clipped value says so. Open the narrower tool for the full value.

| tool | budget |
| ---- | ------ |
| any single value, default | 4,000 chars |
| `get_run` | last 60 steps, last 80 log entries, 1,000 chars per field |
| `get_run_step` | 60,000 chars per field |
| `validate_workflow_graph` | 40 issues listed |
| `list_agent_calls`, `list_tool_invocations` | default 10, max 50 |
| `list_models` | default 40, max 200 |
| `get_dashboard` | window up to 90 days, 8 series, 10 recent failures |
| run log feed (per read) | 500 entries |
| feedback list | 300 rows |
