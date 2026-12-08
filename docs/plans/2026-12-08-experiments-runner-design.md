# Experiments Runner & A/B Comparison Design

**Date:** 2026-12-08
**Status:** Proposed design (ready for implementation)

## Goal

Upgrade Token Lab's **Experiments** tab from manual post-hoc session tagging into a built-in, repeatable A/B benchmark runner and comparison workspace. Given a single task (repo, starting commit, prompt, and verification command), Token Lab should execute multiple configuration variants in isolated git worktrees—varying agent CLI, model, reasoning effort, RTK compression, custom instructions, and MCP servers—and compare **speed**, **token consumption / estimated cost**, and **quality** side by side.

## Current Constraints & Gaps

In the current codebase:

- [app.js](../../public/app.js) (`experimentsView`) only aggregates manually tagged sessions and groups cohorts by `[task, modelOf(session)]`, making cross-model comparisons on the same task impossible.
- Only token totals and binary `pass`/`fail` counts are shown; wall-clock speed, time-to-first-token, turns/tool calls, diff stats, and qualitative scores are missing.
- [server.mjs](../../server.mjs) has zero runtime dependencies (`node:http`, `node:sqlite`, `node:fs`) and currently does not execute agent runs.

## Chosen Architecture: Native Embedded Runner

Keep Token Lab's zero-runtime-dependency design and minimal file surface:

| File                                                                         | Role                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner.mjs` _(new)_                                                         | Core engine: preflight checks, `git worktree` lifecycle, per-variant isolation (RTK, instructions, MCP), CLI adapters (`copilot`, `claude`, `codex`), telemetry parsing, verification execution, diff capture, blind LLM judge, sequential queue & cancellation. |
| `bench.mjs` _(new)_                                                          | Thin CLI entrypoint (~80 LOC) calling `runner.mjs` against the same `~/.token-lab/usage.sqlite` so terminal/CI runs appear live in the web UI.                                                                                                                   |
| [server.mjs](../../server.mjs) _(edit)_                                      | Add `experiments` and `experiment_runs` tables (`PRAGMA user_version = 4`), REST routes under `/api/experiments*`, SSE progress broadcasts on existing `/api/events`, and clean shutdown cleanup.                                                                |
| [analytics.js](../../public/analytics.js) _(edit)_                           | Pure aggregation helpers for experiment matrices (medians, ranges, tokens/success, duration/cost deltas vs baseline, optional cross-model grouping for legacy manual cohorts).                                                                                   |
| [app.js](../../public/app.js) & [style.css](../../public/style.css) _(edit)_ | Experiments builder modal, live run banner, comparison matrix table, trade-off scatter/bar chart, slide-over run inspector drawer (diff, verify output, judge breakdown, manual 1–5 rating).                                                                     |

## Data Model (SQLite)

Added in [server.mjs](../../server.mjs) alongside `sessions` and `tags`:

```sql
CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_ref TEXT NOT NULL DEFAULT 'HEAD',
  base_sha TEXT NOT NULL,
  prompt TEXT NOT NULL,
  setup_cmd TEXT NOT NULL DEFAULT '',
  verify_cmd TEXT NOT NULL DEFAULT '',
  repeats INTEGER NOT NULL DEFAULT 1,
  timeout_sec INTEGER NOT NULL DEFAULT 600,
  keep_worktrees INTEGER NOT NULL DEFAULT 0,
  variants_json TEXT NOT NULL,
  judge_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | cancelled | error
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS experiment_runs (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL,
  variant_label TEXT NOT NULL,
  is_baseline INTEGER NOT NULL DEFAULT 0,
  repeat_index INTEGER NOT NULL,
  order_index INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed | timeout | cancelled
  started_at INTEGER,
  finished_at INTEGER,
  duration_ms INTEGER,
  first_token_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  est_cost_usd REAL,
  turns INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  rtk_stats_json TEXT,
  verify_exit_code INTEGER,
  verify_duration_ms INTEGER,
  verify_output TEXT NOT NULL DEFAULT '',
  diff_files INTEGER NOT NULL DEFAULT 0,
  diff_added INTEGER NOT NULL DEFAULT 0,
  diff_deleted INTEGER NOT NULL DEFAULT 0,
  diff_patch TEXT NOT NULL DEFAULT '',
  judge_score REAL,
  judge_json TEXT,
  human_score INTEGER,
  human_notes TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  worktree_path TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT ''
);
```

Notes:

- Cap persisted `verify_output` and `diff_patch` at 256 KiB per run (with a truncation marker) so SQLite stays responsive.
- Do not include `diff_patch` or `verify_output` in `/api/data` or list responses; fetch them on demand per run.

## Variant Settings & Leak-Proof Isolation

Each variant specifies five first-class knobs:

1. **Agent + Model**: `copilot` | `claude` | `codex` + model string.
2. **Reasoning effort**: `default` | `low` | `medium` | `high` | `xhigh` (mapped per CLI).
3. **RTK**: `off` | `on` | `ultra` (`--ultra-compact`).
4. **Instructions**: `none` | `project` (repo rules) | `custom` (inline text / preset such as Caveman or Brief).
5. **MCP**: `off` | `default` (user's configured MCP servers).

### Git Worktree Lifecycle

1. Resolve `base_ref` once via `git rev-parse <base_ref>` at experiment start so every variant starts from the identical `base_sha`.
2. Create an ephemeral detached worktree: `git worktree add --detach <tmpDir>/run-<id> <base_sha>`.
3. If `setup_cmd` is set (e.g., `pnpm install --frozen-lockfile`), execute it **before** starting the agent timer so dependency setup never skews speed or token counts.
4. Apply variant isolation (RTK, instructions, MCP) and record a manifest of harness-created/modified paths (with pre-edit content hashes) so harness files are excluded from diffs and restored/removed before `verify_cmd` and diff capture.
5. Always clean up with `git worktree remove --force <path>` in `finally` unless `keep_worktrees` is enabled.

### CLI Adapters & Anti-Leak Configuration

Global hooks (such as `~/.claude/settings.json` or `~/.copilot/` hooks) can silently activate RTK or MCP servers during `"off"` baseline runs. Each adapter isolates them explicitly:

| Setting            | Copilot CLI (`copilot`)                                                                                                                                            | Claude Code CLI (`claude`)                                                                                                                                                    | Codex CLI (`codex`)                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Base invocation    | `copilot -p <prompt> --output-format json --usage-output-file <file> --no-ask-user --no-auto-update --no-remote --allow-all-tools --deny-tool 'shell(git push:*)'` | `claude -p <prompt> --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools "Bash Edit Read Write Glob Grep" --disallowedTools "Bash(git push:*)"` | `codex exec --json --full-auto -C <worktree> <prompt>`                                 |
| Model & Effort     | `--model <m> --reasoning-effort <lvl>`                                                                                                                             | `--model <m> --effort <lvl>`                                                                                                                                                  | `-m <m> -c model_reasoning_effort=<lvl>`                                               |
| RTK `off`          | Isolated `COPILOT_HOME` (auth only, no global hooks)                                                                                                               | `--setting-sources project` (skips `~/.claude/settings.json`)                                                                                                                 | Isolated `CODEX_HOME` (auth only, no global `RTK.md`)                                  |
| RTK `on` / `ultra` | Isolated `COPILOT_HOME` + `COPILOT_ALLOW_ALL=true` (trusts worktree hooks) + `rtk init --copilot` (`--ultra-compact` for `ultra`) in worktree                      | `--setting-sources project` + `rtk init --auto-patch` (`--ultra-compact` for `ultra`) in worktree                                                                             | Isolated `CODEX_HOME` + `rtk init --codex` (`--ultra-compact` for `ultra`) in worktree |
| Instructions       | `none`: `--no-custom-instructions`; `custom`: `COPILOT_CUSTOM_INSTRUCTIONS_DIRS=<dir>`                                                                             | `none`: `--setting-sources local`; `custom`: `--append-system-prompt <text>`                                                                                                  | `none`: `-c project_doc_max_bytes=0`; `custom`: harness-marked `AGENTS.md` block       |
| MCP `off`          | `--disable-builtin-mcps` + clean `COPILOT_HOME`                                                                                                                    | `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`                                                                                                                        | `-c mcp_servers={}`                                                                    |

**Per-run RTK savings capture:** When RTK is `on` or `ultra`, run `rtk gain --project --format json` inside the unique worktree path immediately after the agent exits to capture exact commands proxied and tokens saved for that run, storing the summary in `rtk_stats_json`.

**Harness-file cleanup:** After the agent exits (and after `rtk gain`), revert any harness-added files (`RTK.md`, `.github/hooks/rtk-rewrite.json`, `.claude/settings.json`) and remove harness-injected blocks from existing files (`AGENTS.md`, `.github/copilot-instructions.md`, `CLAUDE.md`) only if unchanged or bounded by harness markers. Then capture `git diff` (using `git add -N` on new non-ignored files so newly created files appear in `diff_patch` and `--numstat`).

## Execution Lifecycle, Metrics & Quality Pipeline

### Queue, Fairness & Safety

- **Preflight**: Verify `repo` is a git repository, `base_ref` resolves, and all required binaries (`copilot`, `claude`, `codex`, `rtk`) exist on `PATH`. Fail fast before creating worktrees.
- **Sequential execution**: One run at a time to avoid CPU, disk I/O, and API rate-limit contention skewing latency.
- **Interleaved repeat order**: When `repeats > 1`, rotate variant order per round (e.g., round 1: `A, B, C`; round 2: `B, C, A`) to reduce cache and time-of-day bias.
- **Timeout & Cancellation**: Spawn each child in its own process group (`detached: true`). On timeout (`timeout_sec`, default 600 s) or cancel (`POST /api/experiments/:id/cancel`), send `SIGTERM` to `-pid`, escalate to `SIGKILL` after 5 s, remove the worktree, mark remaining queued runs `cancelled`, and retain finished runs.

### Speed & Token Telemetry

- **Speed**: `duration_ms` via `performance.now()` (agent spawn → exit only, excluding `setup_cmd` and `verify_cmd`), `first_token_ms` (first assistant stream event), `turns`, `tool_calls`, and derived `tok/s` (`output_tokens / (duration_ms / 1000)`).
- **Tokens & Cost**:
  - `copilot`: parse `--usage-output-file` JSON + stream JSONL, falling back to [parseCopilot](../../collector.mjs) on the run's isolated `session-state` log.
  - `claude`: parse final `result` event from `--output-format stream-json` (`usage.input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`, `total_cost_usd`, `num_turns`).
  - `codex`: parse `--json` events + rollout JSONL via [parseCodex](../../collector.mjs).
  - Compute `est_cost_usd` via [eventCost](../../public/analytics.js) (or use CLI-reported `total_cost_usd` when present).

### Three-Layer Quality Measurement

1. **Deterministic verification (always)**:
   - Execute `verify_cmd` inside the post-agent worktree (with timeout).
   - Capture `verify_exit_code` (`0` = pass), `verify_duration_ms`, stdout/stderr tail, and diff stats (`diff_files`, `diff_added`, `diff_deleted`, `diff_patch`).
2. **Human review & rating (UI)**:
   - Inspect full `diff_patch` and `verify_output` per run inside the slide-over drawer.
   - Assign an optional `human_score` (`1–5`) and `human_notes`.
3. **Optional Blind LLM Judge (opt-in)**:
   - Uses one fixed judge config (e.g., `copilot` or `claude` with a pinned model, `--no-custom-instructions`, and tools disabled such as `--tools ""`) so the judge is consistent and strictly read-only.
   - **Blindness**: Never pass variant labels, model names, or RTK flags to the judge—only the task prompt, truncated `diff_patch` + file list, and `verify_exit_code` / output tail.
   - **Structured rubric**: `{ correctness, completeness, cleanliness, overall }` (each `1–5`), plus `summary` and `issues[]` (enforced via `--json-schema` on Claude, strict JSON prompt + parser on Copilot/Codex).
   - Store the judge's own token/cost spend inside `judge_json.usage`, separate from the variant's tokens.

## API, SSE & UI Design

### Server Endpoints ([server.mjs](../../server.mjs))

- `GET /api/experiments/capabilities` — detects available binaries (`copilot`, `claude`, `codex`, `rtk`) and versions.
- `GET /api/experiments` — lists experiments with aggregate summaries.
- `GET /api/experiments/:id` — returns experiment spec and run summaries (excluding heavy `diff_patch`/`verify_output`).
- `GET /api/experiments/runs/:runId` — returns full run details including `diff_patch`, `verify_output`, `judge_json`, and `rtk_stats_json`.
- `POST /api/experiments` — validates spec, resolves `base_sha`, inserts rows, starts runner in background.
- `POST /api/experiments/:id/cancel` — aborts active run and cancels queued runs.
- `POST /api/experiments/:id/rerun` — adds another repeat round or clones into a new experiment.
- `POST /api/experiments/:id/judge` — runs or re-runs the blind LLM judge across completed runs.
- `POST /api/experiments/runs/:runId/rate` — saves `human_score` (1–5) and `human_notes`.

Live progress reuses `/api/events` SSE with `event: experiment` payloads (`run_started`, `run_progress`, `run_done`, `experiment_done`).

### Experiments Tab UI ([app.js](../../public/app.js))

- **Header bar**: `+ New Experiment` button, list of automated experiments (status pill, repo, pass summary, timestamp), and a collapsible **Manual Tagged Cohorts** section preserving existing tagged-session comparisons (enhanced with a **Group across models** toggle).
- **New Experiment builder**:
  - Task fields: Name, Repo path (datalist from known `sessions` projects), Base ref (`HEAD`), Prompt, Setup cmd (optional), Verify cmd, Repeats (`1–5`), Timeout (`600s`).
  - Variant rows (add/duplicate/remove, mark Baseline): Label, Agent, Model, Effort, RTK (`off`/`on`/`ultra`), Instructions (`none`/`project`/`custom`), MCP (`off`/`default`). One-click matrix presets (`RTK Off vs On vs Ultra`, `Model A vs B`, `Effort Low vs High`).
  - Optional Judge section: Enabled checkbox, Judge agent + model.
  - Missing local CLIs (e.g., `codex`) shown as unavailable using `/api/experiments/capabilities`.
- **Comparison Matrix (selected experiment)**:
  - Live progress banner with active variant, elapsed timer, latest output line, and `Stop` button.
  - Per-variant summary table (aggregated via [median](../../public/analytics.js)):
    - Variant label + setting chips
    - Pass rate (`passed/n`)
    - **Speed**: median duration + Δ% vs baseline, turns, tool calls
    - **Tokens & Cost**: median total tokens (HUD hover breakdown: fresh/cached/output/reasoning), tokens per successful run (failed runs charged to variant), est. USD, Δ% vs baseline, RTK savings badge
    - **Quality**: verify pass, diff (`+add / -del`, files), judge score (`1–5`), human score (`1–5`)
  - Inline SVG trade-off scatter plot (Tokens vs Duration, colored/shaped by pass/fail and sized or annotated by quality score, using existing floating `#hud` tooltips).
  - Clicking any run opens the existing slide-over `#drawer` with tabbed **Diff**, **Verify Log**, **Judge Rubric**, and **Manual Rating** controls.

### CLI Usage (`bench.mjs`)

```sh
node bench.mjs run ./my-experiment.json
node bench.mjs list
node bench.mjs show <experimentId>
```

Reads/writes the exact same `~/.token-lab/usage.sqlite` (respecting `TOKEN_LAB_DATA`), so CLI runs immediately populate the Experiments tab.

## Implementation Phases

1. **Phase 1 — Data model & Analytics**: Add `experiments` / `experiment_runs` tables in [server.mjs](../../server.mjs), matrix aggregation + cross-model manual cohort helper in [analytics.js](../../public/analytics.js), and unit tests in [analytics.test.mjs](../../test/analytics.test.mjs).
2. **Phase 2 — Runner Engine & CLI (`runner.mjs`, `bench.mjs`)**: Implement git worktree isolation, preflight capability check, 3 CLI adapters (`copilot`, `claude`, `codex`) with RTK/MCP/instructions isolation, telemetry extraction, verify runner, diff capture, timeout/cancel handling, and deterministic fake-CLI tests in `test/runner.test.mjs`.
3. **Phase 3 — Blind LLM Judge & API/SSE Routes**: Add read-only blind judge runner, `/api/experiments*` endpoints, and SSE streaming in [server.mjs](../../server.mjs), plus API tests.
4. **Phase 4 — Experiments Tab UI**: Build experiment list, builder dialog/form with presets, live progress banner, comparison matrix table, SVG trade-off plot, and slide-over run diff/rating drawer in [app.js](../../public/app.js) and [style.css](../../public/style.css).

## Verification Plan

- **Unit & integration tests (`pnpm test`)**:
  - `test/runner.test.mjs`: temp `git init` repo + stub Node scripts mimicking `copilot`, `claude`, `codex`, and `rtk` (zero real API calls) verifying worktree cleanup, `setup_cmd` exclusion from timer, harness-file exclusion from diff, leak-proof argv/env for RTK/MCP/instructions, `verify_cmd` exit code & output capture, timeout/cancel process-group termination, and blind judge prompt redaction + JSON parsing.
  - [analytics.test.mjs](../../test/analytics.test.mjs): experiment matrix aggregation (medians, tokens/success, deltas vs baseline, cross-model manual grouping).
  - Server route tests via `createApp()` with injected runner stubs.
- **Static checks**: `pnpm run lint`, `pnpm run fmt:check`, `pnpm run doctor`.
- **Manual smoke test**: Run a 2-variant micro-benchmark (`RTK off` vs `RTK on` or two models) on a small local repo via both UI and `bench.mjs` to verify live SSE progress, diff viewer, and accurate token/duration/RTK stats.
