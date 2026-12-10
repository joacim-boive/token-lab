# PR/Branch Replay & Adversarial Arena Design

**Date:** 2026-12-10
**Status:** Approved design (ready for implementation)

## Goal

Lower the threshold for running experiments in Token Lab so a user can pick an existing **branch or Pull Request** (starting with Azure DevOps repos like Portal, plus GitHub and local git repos), let one or more LLMs recreate the change from the base commit, verify each attempt against a configurable test command (e.g. `pnpm pw:wm`), run a **blind 2-model adversarial review & debate** with a **final Judge LLM**, and inspect all outcomes in an interactive report.

## Problem & Motivation

Token Lab already has an isolated worktree benchmark runner ([runner.mjs](../../runner.mjs)), telemetry extraction, SSE streaming, and SQLite storage. However, starting an experiment still requires manually entering a repository path, base commit SHA, task prompt, and verification command, and quality evaluation is limited to a single-pass blind judge grading runs independently.

Replaying real branches/PRs removes setup friction and anchors benchmarks in real engineering tasks with real acceptance tests.

## Architecture Overview

Stay zero-runtime-dependency (Node.js 22.13+ built-in `node:sqlite`, `node:http`, `node:child_process`) and extend the existing engine cleanly:

| File                                                                     | Role                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scm.mjs` _(new)_                                                        | Auto-detect SCM provider (`az` for Azure DevOps, `gh` for GitHub, fallback to local `git`); list branches & PRs; inspect PR/branch diff, base/target SHAs, changed test files, and `package.json` scripts.                                     |
| `arena.mjs` _(new)_                                                      | Blind adversarial review engine: randomizes contestants (`Candidate A/B/...`), runs Round 1 independent critiques (2 models, parallel), optional Round 2 rebuttal (parallel), and Phase 3 Final Judge verdict with hard test-gate enforcement. |
| [runner.mjs](../../runner.mjs) _(edit)_                                  | Additive SQLite schema migrations (`repo_prefs`, replay/arena columns), Original PR reference row creation (with historical SQLite session lookup), PR test-file overlay before `verify_cmd`, diff-overlap metrics, and arena runner hooks.    |
| [server.mjs](../../server.mjs) _(edit)_                                  | REST endpoints for SCM discovery (`/api/scm/*`), PR/branch inspection (`/api/experiments/inspect`), replay launch, and arena execution/re-runs (`/api/experiments/:id/arena`), streamed over `/api/events`.                                    |
| [analytics.js](../../public/analytics.js) _(edit)_                       | Pure helpers for diff-overlap calculation, quality-per-dollar, historical branch session cost lookup, and replay report summaries.                                                                                                             |
| `public/experiments.js` _(new)_ & [app.js](../../public/app.js) _(edit)_ | Extract experiment UI from `app.js`; add **Replay PR / Branch** 3-click wizard and **Interactive Arena Report** (verdict banner, scorecard, debate transcript, side-by-side diff & test logs, HTML export).                                    |

## Section 1: Discovery, PR/Branch Picker & Setup (`scm.mjs`)

1. **Repo selector**: Populated from local git directories already present in `sessions.project` (filtered to existing git repos) plus a free-text path input.
2. **Provider auto-detection** via `git remote get-url origin`:
   - `dev.azure.com` / `visualstudio.com` → Azure DevOps (`az repos pr list`, `az repos pr show`, parsing org/project/repo from remote URL).
   - `github.com` → GitHub (`gh pr list`, `gh pr view`).
   - Otherwise (or when `az`/`gh` is missing or unauthenticated) → graceful fallback to local `git` branches with a non-blocking status hint.
3. **Inspection (`POST /api/experiments/inspect`)**:
   - Resolves `base_sha` (`git merge-base <target> <source>`) and `target_sha` (fetches remote PR ref if needed).
   - Extracts Original diff (`git diff base_sha..target_sha`), file list, and auto-detected test files (`*.test.*`, `*.spec.*`, `e2e/`, `tests/`, `playwright/`).
   - Pre-fills an editable **Task Prompt** from PR title + description (or branch commit messages), with an optional **"Synthesize blind spec"** button (read-only LLM call that distills behavioral requirements while stripping file paths and implementation details).
   - Reads `package.json` scripts as 1-click chips and pre-fills saved per-repo `setup_cmd` and `verify_cmd` from `repo_prefs` (e.g. `pnpm pw:wm` for Portal).
   - Looks up historical tokens, cost, and duration for `(repo, source_branch)` from local `sessions` if previously tracked.

## Section 2: Execution, PR Test Overlay & Metrics ([runner.mjs](../../runner.mjs))

### Data Model Extensions (SQLite)

Additive migrations keep existing `ab` experiments fully compatible:

- `experiments`:
  - `mode TEXT NOT NULL DEFAULT 'ab'` (`'ab'` | `'replay'`)
  - `source_json TEXT NOT NULL DEFAULT '{}'` (`provider`, `prId`, `prUrl`, `sourceBranch`, `targetBranch`, `targetSha`, `prTestFiles`, `overlayPrTests`, `includeOriginal`, `verifyOriginal`)
  - `arena_config_json TEXT NOT NULL DEFAULT '{}'` (`enabled`, `mode`: `'battle'` | `'quick'`, `reviewer1`, `reviewer2`, `judge`)
  - `arena_result_json TEXT` (blinding map, Round 1 critiques, Round 2 rebuttals, Judge verdict, overhead usage)
- `experiment_runs`:
  - `is_reference INTEGER NOT NULL DEFAULT 0` (`1` for the Original PR/branch row)
  - `diff_overlap_pct REAL` (file-level Jaccard/overlap vs Original)
  - `test_overlay_applied INTEGER NOT NULL DEFAULT 0`
- `repo_prefs`:
  - `repo TEXT PRIMARY KEY, setup_cmd TEXT NOT NULL DEFAULT '', verify_cmd TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL`

### Contestant Flow

- **Original PR / Branch (`is_reference = 1`)**: Never re-runs an agent. Populated directly with `git diff base_sha..target_sha`, diff stats, and optional historical session metrics from SQLite. Optionally runs `verify_cmd` once in a temporary detached worktree at `target_sha` to verify baseline test parity.
- **Recreated Models (1..N)**: Each selected variant runs in a detached `git worktree` at `base_sha` using the existing isolated CLI homes, hooks, and telemetry pipeline.
  - 1 selected model → blind 1v1 against Original diff.
  - 2+ selected models → multi-way battle (with `includeOriginal` toggle to include Original as a contestant or use it purely as spec + test oracle).
- **PR Test Overlay & Verification**:
  1. Strip harness files and capture the agent's pure diff (`git diff HEAD`).
  2. If `overlayPrTests` is enabled and the PR modified/added test files, check out only those test files from `target_sha` (`git checkout <target_sha> -- <testFiles>`) into the worktree.
  3. Run `verify_cmd` (e.g. `pnpm pw:wm`) and capture exit code, duration, and output tail.
  4. `passed = verify_cmd ? verify_exit_code === 0 : agent_exit_code === 0`. Failed runs are explicitly marked as failed (not eligible to win) **and still enter the adversarial debate** with their failure status and log visible to reviewers and judge.

### Metrics Collected

- **Speed**: wall duration, time-to-first-token (TTFT), verification duration.
- **Tokens & Cost**: fresh input, cached input (cache hit %), output, reasoning, total tokens, estimated USD (or native CLI cost), quality-per-dollar.
- **Behavior & Footprint**: turns, tool calls, RTK saved tokens (when enabled), files changed, `+LOC / -LOC`, LOC ratio vs Original, file overlap % with Original.
- **Arena Overhead**: Reviewer 1, Reviewer 2, and Judge tokens, cost, and duration tracked separately in `arena_result_json.overhead`.

## Section 3: Blind Adversarial Battle & Final Judge (`arena.mjs`)

1. **Strict Blinding**:
   - Assign randomized labels (`Candidate A`, `Candidate B`, …) via `crypto.randomInt` shuffle; persist mapping in `arena_result_json.blindingMap`.
   - Strip model, agent, branch, and variant names from every reviewer and judge prompt.
   - Give each candidate an equal diff byte budget (e.g. 32 KB, prioritizing source files over lockfiles) plus verification status, exit code, and output tail.
2. **3-Phase Read-Only Protocol** (using existing isolated read-only `copilot`/`claude`/`codex` invocations):
   - **Round 1 — Independent Critiques (parallel)**: Reviewer 1 and Reviewer 2 independently review all candidates against the task prompt and return structured JSON (per-candidate strengths, concrete bugs/risks with file/hunk references, tentative winner, rationale).
   - **Round 2 — Adversarial Rebuttal (parallel; skipped in `quick` mode)**: Each reviewer receives the other's Round 1 JSON, challenges weak or unsubstantiated claims, concedes valid catches, and defends or updates its ranking. Bounded to 1 rebuttal round.
   - **Phase 3 — Final Judge Verdict**: Judge receives task prompt, blinded candidate bundles, Round 1 critiques, and Round 2 rebuttals, returning structured JSON:
     - Per-candidate `1–5` scores (`correctness`, `completeness`, `cleanliness`, `overall`), strengths, and issues.
     - `winner`, `executiveSummary`, and `keyDisagreements` (each clash between Reviewer 1 & Reviewer 2 plus who the Judge sided with).
     - **Hard test gate** (enforced in both prompt and post-processing code): any candidate that failed `verify_cmd` is flagged `disqualified: true` and cannot be crowned a passing winner (if none pass, verdict reports `no_passing_candidate`).
3. **Re-runnable**: `POST /api/experiments/:id/arena` allows re-running the debate with different reviewers or judge without re-executing coding worktrees.

## Section 4: Interactive Report UX, Error Handling & Verification

### Web UI (`public/experiments.js`)

- **Replay PR / Branch Wizard**: 3-step/single-screen flow (Repo → PR/Branch → Models, Test Cmd, Reviewers & Judge → Run), live SSE phase progress (`setup` → `agent` → `verify` → `arena:round1` → `arena:round2` → `arena:judge`).
- **Interactive Arena Report**:
  - **Verdict Banner**: Winner badge, Judge executive summary, test-gate badge, **Blind Mode toggle** (read debate before revealing model identities), **Re-run Arena**, and **Export HTML** buttons.
  - **Scorecard Table & Scatter Chart**: All metrics side by side for Original + recreated models, hover token breakdowns, quality-per-dollar, manual `1–5` human rating, and separate Arena overhead pill.
  - **Adversarial Debate View**: Key Disagreements summary cards + side-by-side Round 1 Critiques, Round 2 Rebuttals, and Final Judge reasoning.
  - **Diff & Test Logs View**: Compare any two candidates side by side (default: Original vs top recreated run) with full `verify_cmd` output.

### Error Handling & Security

- Preflight checks verify `git` and required agent CLIs before creating worktrees; missing/unauthenticated `az`/`gh` degrades smoothly to local git branches.
- All `git`, `gh`, and `az` invocations use `execFile` with argument arrays and `--` separators—never shell interpolation of branch names or PR metadata.
- `spawnManaged` process-group SIGTERM → SIGKILL guarantees hung test suites or browsers are cleaned up on timeout/cancel; worktrees are always removed in `finally` unless `keepWorktrees` is enabled.
- Reviewer parse/timeout resilience: retry once on invalid JSON; if a reviewer still fails, surface the error clearly and allow Judge synthesis on surviving evidence or 1-click Arena re-run.

### Automated Tests (`node --test`)

All verification runs offline using synthetic git repos and fake CLI shims (no real API spend, no Playwright execution):

- `test/scm.test.mjs`: Azure DevOps & GitHub remote URL parsing, local branch listing, PR/branch inspection, test-file detection, `package.json` script extraction.
- `test/arena.test.mjs`: blinding randomization and metadata stripping, Battle vs Quick phases, hard disqualification override on failed `verify_cmd`, malformed-JSON retry/fallback, separate overhead token accounting.
- `test/runner.test.mjs` & `test/server.test.mjs`: replay mode end-to-end with fake CLIs, PR test-file overlay before verification, historical branch session cost lookup, `repo_prefs` persistence, and new `/api/scm/*` + `/api/experiments/:id/arena` routes.
