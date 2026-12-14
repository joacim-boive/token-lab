# Parallel Agent Execution & Live Agent X-Ray Design

**Date:** 2026-12-10
**Status:** Approved design

## Goal

Run experiment/replay agents **in parallel** (up to a configurable concurrency cap) so multi-variant benchmarks finish much faster, while letting the user **X-Ray into any running or finished agent** to inspect its live tool calls, commands, files changed, and unified diff in real time.

## Problem & Motivation

Token Lab's experiment runner ([runner.mjs](../../runner.mjs)) already isolates every run in its own detached `git worktree` and temporary CLI home (`COPILOT_HOME` / `CODEX_HOME`), and all three supported CLIs (`copilot`, `claude`, `codex`) already emit structured NDJSON events on stdout. However:

1. `runExperiment` loops over `queuedRuns` sequentially (`concurrency = 1`), leaving multi-model comparisons unnecessarily slow.
2. During execution, only a single throttled raw-JSON tail line (`run_progress`) is emitted to a single-run banner, and `git diff` is only captured _after_ the agent exits — making it impossible to see what each running agent is calling, changing, or producing while it works.

## Architecture Overview

Stay zero-runtime-dependency (Node.js 22.13+ built-in `node:sqlite`, `node:http`, `node:child_process`) using an **in-process async worker pool** (variants are already separate OS child processes) paired with **hybrid SSE activity streaming + on-demand live worktree diff snapshots**.

| File                                                                                      | Role                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [runner.mjs](../../runner.mjs)                                                            | Additive SQLite migrations (`experiments.concurrency`, `experiment_runs.trace_json`), bounded worker pool, per-repo worktree mutex, per-experiment verify mutex, unified NDJSON stream parser (`parseAgentStreamLine`), in-memory `liveRuns` registry, non-destructive live worktree diff capture (`captureLiveWorktreeDiff`), and `trace_json` persistence. |
| [server.mjs](../../server.mjs)                                                            | Add `GET /api/experiments/runs/:id/live` returning live run trace, counters, changed files, and live unified diff; include active live summaries on `GET /api/experiments` and `trace` on `GET /api/experiments/runs/:id`.                                                                                                                                   |
| [public/app.js](../../public/app.js)                                                      | Replace single-run `ui.expLiveProgress` banner with multi-agent `ui.expLiveRuns` live cards strip; upgrade `renderRunDrawer()` into full **Agent X-Ray Drawer** with run switcher pills, **Activity** timeline, live **Files & Diff** view, **Verify log**, and **Blind Judge** tabs; add `Concurrency` field to A/B modal.                                  |
| [public/experiments.js](../../public/experiments.js)                                      | Add `Concurrency` field to Replay PR/Branch modal and include `concurrency` in submitted payload.                                                                                                                                                                                                                                                            |
| [public/index.html](../../public/index.html) & [public/style.css](../../public/style.css) | Add `Concurrency` inputs to both modals and styles for live agent cards strip, X-Ray agent switcher, activity timeline, and changed-files list.                                                                                                                                                                                                              |
| [test/runner.test.mjs](../../test/runner.test.mjs)                                        | Unit tests for `parseAgentStreamLine` (Copilot/Claude/Codex), parallel execution + serialized `verify_cmd` integration test, live X-Ray endpoint test (excluding harness files), and persisted `trace_json` test.                                                                                                                                            |

## Section 1: Parallel Execution Engine & Synchronization

### Concurrency Model

- `experiments.concurrency` (`INTEGER NOT NULL DEFAULT 3`, clamped `1..8`). Configurable in both **New A/B Experiment** and **Replay PR / Branch** modals.
- Replace the sequential `for (const runRow of queuedRuns)` loop in `runExperiment` with a bounded worker pool (`runPool(queuedRuns, concurrency, worker)`).
- Keep one active experiment at a time in the top-level queue so separate experiments do not contend for CPU/disk, while runs _inside_ the active experiment execute concurrently.

### Synchronization Mutexes

1. **`withWorktreeLock(repo, fn)`**: Serializes `git worktree add` and `git worktree remove` per repository to avoid `.git/index.lock` / worktree metadata lock collisions.
2. **`withVerifyLock(fn)`**: Serializes `verify_cmd` execution across runs within an experiment (including `executeReferenceVerify`). Prevents port/database collisions when tests spin up local servers. When an agent finishes coding while another run holds the verify lock, it transitions to phase `verify_queued` ("Waiting for verify slot…") and proceeds FIFO while other agents continue coding in parallel.

### Cancellation, Timeouts & Schema

- Shared per-experiment `AbortController` terminates all in-flight child process trees on Stop.
- Per-run `timeout_sec` applies independently to each worker.
- Additive SQLite migrations (bump `PRAGMA user_version` to `5`):
  - `ALTER TABLE experiments ADD COLUMN concurrency INTEGER NOT NULL DEFAULT 3`
  - `ALTER TABLE experiment_runs ADD COLUMN trace_json TEXT`

## Section 2: Live Stream Parser, Activity Trace & On-Demand Worktree Diff

### Unified NDJSON Stream Parser (`parseAgentStreamLine(agent, line)`)

Parses stdout NDJSON lines incrementally as they stream from each CLI into normalized activity entries plus incremental counter updates:

- **Copilot**: `tool.execution_start` / `tool.execution_complete` (tool name, args/command/path, status, duration, output snippet), `assistant.message` (text preview), `assistant.turn_end`, `session.usage_record` (live tokens).
- **Claude (`stream-json`)**: `assistant` blocks (`tool_use` with `id`, `name`, `input`; `text` snippets), `user` blocks (`tool_result` correlated via `tool_use_id`, `is_error`, output preview), `result` (final usage).
- **Codex (`exec --json`)**: `item.started` / `item.completed` (`command_execution`, `file_change`, `agent_message`, `mcp_tool_call`), `turn.completed` (live tokens).
- **Fallback**: Non-JSON lines during `setup`/`verify` phases are captured as phase log entries.

Normalized trace item shape:

```json
{
  "seq": 12,
  "ts": 1733830000000,
  "elapsedMs": 14200,
  "kind": "tool_call",
  "tool": "bash",
  "callId": "call_1",
  "summary": "pnpm test test/auth.test.mjs",
  "detail": "...",
  "status": "running",
  "durationMs": null,
  "filePaths": ["src/auth.ts"]
}
```

Bounded in memory and SQLite (max 400 entries, detail strings truncated, total serialized `trace_json` capped at 256 KB by trimming oldest detail bodies first).

### In-Memory Live Registry & SSE

- `liveRuns = new Map()` inside `createExperimentRunner` tracks each active run's `{ runId, experimentId, variantLabel, repeatIndex, agent, model, phase, startedAt, wtDir, setupUntracked, harnessFiles, counters, filesChanged, diffStats, events }`.
- Batched/throttled (~300ms per run) SSE `experiment` events with `kind: 'run_activity'` carry incremental trace entries, current `phase`, live `counters` (`turns`, `toolCalls`, `input`, `cached`, `output`, `total`, `estCostUsd`), `diffStats` (`files`, `added`, `deleted`), and `latestSummary`.
- A debounced (~2s) lightweight `git status --porcelain` + `git diff --numstat HEAD` scan updates `diffStats` and `filesChanged` when file-mutating tools finish, keeping live agent cards current without running full diffs continuously.
- On `run_done`, the trace is persisted into `experiment_runs.trace_json` and the live entry is removed after worktree cleanup.

### Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`)

- While a run is active in `liveRuns`, captures live changed files and unified diff directly from `wtDir` **without mutating or restoring harness files** in place:
  - Filters out `setupUntracked` and paths injected by `applyVariantHarness` (e.g. `RTK.md`, `.github/hooks/rtk-rewrite.json`, harness-only `AGENTS.md` edits if hash still matches `postSetupHash`).
  - Returns `{ live: true, runId, experimentId, variantLabel, phase, elapsedMs, counters, events, files: [{ path, status, added, deleted }], diff: { files, added, deleted, patch } }`.
- If the run is no longer active (finished or worktree cleaned up), falls back seamlessly to the persisted DB row (`{ live: false, run }`).

## Section 3: Live Multi-Agent UI, Agent X-Ray Drawer & Verification

### Live Multi-Agent Strip

- Replaces the single-run `exp-live-banner` with a grid of live agent cards whenever an experiment has active runs:
  - Variant label + phase pill (`setup`, `agent`, `verify_queued`, `verify`, `judge`) + pulsing dot.
  - Client-side 1s elapsed timer + live counters (turns, tool calls, tokens if reported, changed files `+add/-del`).
  - Latest human-readable tool/activity summary.
  - Clicking any card opens the **Agent X-Ray Drawer** directly on that run.

### Upgraded Agent X-Ray Drawer

- **Quick-Switcher Bar**: Compact pills at the top of the drawer listing every run in the experiment (with live pulse dot for running agents and status badge for finished ones) to switch agents in 1 click without closing the drawer.
- **4 Tabs** (defaults to **Activity** for running agents, **Files & Diff** for finished agents):
  1. **Activity (`N`)**: Chronological timeline of tool calls, commands, file edits, and assistant updates, with filter pills (`All`, `Tools`, `Files`, `Errors`), duration/status badges, expandable args/output details, and sticky auto-scroll.
  2. **Files & Diff (`N`)**: Summary list of modified/added/deleted files with per-file `+add/-del` counts (clicking a file scrolls to its diff hunk) + syntax-colored unified diff. Auto-refreshes (debounced ~2s) while running when file-mutating tool events arrive, plus a manual **Refresh diff** button.
  3. **Verify log**: Verification command output (and `Waiting for verify slot…` state when queued).
  4. **Blind Judge**: Rubric scores, summary, and issues.
- **Incremental DOM Patching**: Incoming `run_activity` SSE events patch live card stats and append/update activity rows in place so scroll position and expanded `<details>` blocks are preserved.

### Error Handling & Testing

- Worktree removal race during `/live` diff fetch falls back cleanly to persisted DB data without 500s.
- All automated tests use Node's built-in `node:test` runner (no Playwright):
  1. `parseAgentStreamLine` unit tests covering Copilot, Claude, Codex tool calls/results, file changes, usage deltas, and invalid JSON.
  2. Parallel runner integration test using fake CLI scripts verifying overlapping agent execution (`concurrency = 2`) and strictly non-overlapping `verify_cmd` execution.
  3. Live X-Ray HTTP test (`GET /api/experiments/runs/:id/live`) verifying real-time tool trace, live modified/untracked file diff, exclusion of harness files, and persisted `trace_json` after completion.
