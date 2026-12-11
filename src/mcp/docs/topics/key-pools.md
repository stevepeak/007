---
title: API key pools
summary: Which provider API keys serve a model call — pools of host credentials, how a call picks its pool, and how a pool with several keys spreads load.
order: 92
---

The host holds the provider API keys and names each one with a **credential label**; the keys never reach 007. A **key pool** is a named list of those labels. Pools are a workspace setting: read them with `get_key_pools`, change them with `update_key_pools` or the console's Settings page. `get_key_pools` returns `credentials: null` when the host lists no credentials, which means pools are off and every call uses the host's own key.

## Which pool a model call uses

First match wins, per call:

1. An explicit pick for the run: `run_eval`'s `keyPoolId`, or `run_agent_preview` / `run_decision_preview`'s `keyPoolId` (the playground).
2. The calling agent's `keyPoolId` (agent config, generation or decision). Sub-agents use their own.
3. The workflow's `keyPoolId` (its trigger node config). A called workflow uses its own trigger's pool if it names one, and inherits the caller's otherwise.
4. The pool marked `defaultPoolId`.

An id that names no pool (deleted since) is skipped, so the call falls through to the next choice rather than failing. With no pool at all, the host uses its own default key. Eval **judges** always use the default pool, so the measuring instrument doesn't change with the pool under test.

Pools are snapshotted when a run starts, like the runtime settings: saving pools never changes a run in flight. `keyPoolId` on an agent or trigger is part of the versioned config, so a change takes effect when it is published.

## Several keys in one pool

A provider's rate limit is per key, so a pool with two keys has twice the budget. The host picks a key **per request**, rotating through the pool's keys. Giving a bulk workload its own pool keeps its rate limiting off the keys interactive traffic uses. When a pool's keys are being rate-limited, the host says so in its logs: add a key to that pool, or lower the workload's concurrency.

## Authoring

- To move a workflow's traffic onto a pool: set `keyPoolId` on its trigger node with `patch_workflow_draft`, then publish.
- To pin one agent everywhere it runs: set `keyPoolId` in its config with `update_agent_draft`, then publish it.
- `update_key_pools` replaces the whole document. Read `get_key_pools`, change it, and send it all back; a pool left out is deleted.
