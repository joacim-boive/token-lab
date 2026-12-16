# Token Lab — v0.1

Local Codex usage tracker and manually labelled benchmark dashboard. No runtime dependencies, accounts, API keys, or network access required. Requires Node.js 22.13+ (Node's built-in SQLite; an experimental warning may appear). Use an updated Node release.

## Start on macOS

```sh
cd token-lab
npm start
```

The process prints a localhost URL. It binds 127.0.0.1:4317, or the next free port when that address is already in use. `npm start` runs with hot reload (`node --watch` restarts the server on backend changes and reloads open tabs on reconnect, while edits under `public/` push instant CSS swaps or page reloads over SSE; set `TOKEN_LAB_NO_WATCH=1` to disable asset watching). It imports `~/.codex/sessions`, `~/.copilot/session-state`, VS Code Copilot Chat (`workspaceStorage/*/chatSessions`), and Cursor composer state (`state.vscdb`) automatically and streams live updates over Server-Sent Events (`/api/events`), checking for changed logs every 15 seconds (every 3 seconds while **Today (live)** is open). Stop with Ctrl+C. `CODEX_HOME`, `CODEX_SESSIONS`, `COPILOT_HOME`, `COPILOT_SESSIONS`, `VSCODE_STORAGE`, `CURSOR_STATE`, and `TOKEN_LAB_DATA` override paths. `PORT` sets the first port to try. SQLite data persists in `~/.token-lab/usage.sqlite`. The app listens only on 127.0.0.1. No source transcripts or prompt text are stored in the database; project paths, session IDs, session titles/branches, usage counters and optional configuration file hashes are stored locally (Session X-Ray reads prompt snippets and touched file paths on demand directly from local log files without saving them to SQLite). Imported sessions remain in the database even if the original logs are deleted. To reset, stop the app and back up/remove the database directory. Keep it private; do not commit it to Git.

## Automated A/B Experiments (`Experiments` tab & `bench.mjs`)

During execution, a progress bar summarizes all runs. **Variant & Settings** shows running, queued and failed counts per configuration. Expand a row to compare individual runs and open X-Ray for a specific run. Run metrics line up with their summary columns, and the header stays visible until you scroll past the table.

Run the same coding prompt across multiple configurations (`copilot` CLI by default — switching models via `--model`, reasoning effort, RTK `off`/`on`/`ultra`, custom instructions, and MCP `off`/`default`, plus an **Advanced: CLI harness** option and **Harnesses (CLI)** preset to compare `copilot`/`claude`/`codex`) in isolated detached `git worktree`s pinned to one commit SHA:

- **Web UI**: Open **Experiments** → click **Replay PR / Branch** to select an existing Azure DevOps (`az`), GitHub (`gh`), or local `git` branch/PR, recreate it with 1+ models from the base commit, either pre-load the PR's failing test files (TDD mode, restored before verification) or overlay them after the run for blind acceptance testing against your configurable test command (e.g. `pnpm pw:wm`, remembered per repo), and run a blind 2-model **Adversarial Review & Battle** resolved by a Final Judge in an interactive report (with Blind Mode toggle, side-by-side diffs/logs, and standalone HTML export). Or click **+ New A/B Experiment** for custom prompts/presets (e.g. _RTK Off / On / Ultra_, _Model A vs B_, _Effort Low vs High_). Live progress streams over SSE; click any run to inspect its `git diff`, verify log, judge breakdown, and add manual `1–5` ratings.
- **CLI**: Run the exact same engine headlessly (saving into `~/.token-lab/usage.sqlite` so results appear in the UI immediately):

```sh
node bench.mjs caps
node bench.mjs run ./experiment.json
node bench.mjs list
node bench.mjs show <experimentId>
```

Global hooks (such as `~/.claude/settings.json` or `~/.copilot/` hooks) are isolated so `"off"` baselines are not contaminated by RTK or MCP servers. Harness-injected files (`RTK.md`, `.github/hooks/rtk-rewrite.json`, etc.) are stripped before diff capture and verification.

### Run experiments from any repository

From this checkout, link the CLI and [Token Lab skill](skills/token-lab/SKILL.md) once. Keep `~/.local/bin` on `PATH`. Both links follow updates to this checkout.

```sh
mkdir -p ~/.local/bin ~/.agents/skills
ln -s "$PWD/bench.mjs" ~/.local/bin/token-lab
ln -s "$PWD/skills/token-lab" ~/.agents/skills/token-lab
```

In a new agent session in the target repo, try: **"Use Token Lab to compare my local instruction edits against HEAD on the same failing unit test. Run three repeats per variant with no retries. Show the plan before running, then compare pass rates and tokens per success."**

No browser or server is required. To do the same manually:

```sh
token-lab inspect . --json
token-lab caps --json
token-lab schema                       # JSON Schema with two example specs
token-lab validate experiment.json --json
token-lab create experiment.json --json     # validate & save as draft (shows live in UI)
token-lab update <id> experiment.json --json
token-lab start <id> [--reset] --json       # run a saved draft (or reset & re-run)
token-lab run experiment.json --json
token-lab list --json
token-lab status <id> --json
token-lab debug <id|runId> [--diff --trace] --json
token-lab results <id> --json          # alias: show
token-lab cancel <id> --json
```

- Resolve relative `repo` paths from the calling directory, not the spec file. Use the `baseSha` from `inspect` as `baseRef` to pin a commit. Local config overlays are captured at run time.
- `validate` (equivalent to `run --dry-run`) checks the spec, Git ref, required binaries and selected skills/MCP servers without saving an experiment, creating worktrees or running the task. `create` runs the same checks and saves a `draft` experiment into `~/.token-lab/usage.sqlite` so it appears immediately in an open Token Lab UI (with a **Start Experiment** button) without spending credits. Review setup and verification commands before execution: they run as your user. Worktrees are not sandboxes.
- `scheduledRuns` counts variant runs. `maxAgentAttempts` includes verification retries (default **3 retries** with a verification command); set `verifyRetries: 0` for one attempt per run. Optional judge and arena calls are extra.
- `run --json` writes the experiment ID to stderr on creation and one JSON result to stdout on completion. Monitor or request cancellation from another terminal sharing the same `TOKEN_LAB_DATA`. Confirm cancellation with `status`; the owning runner must still be alive.
- Invalid input, cancellation and runner failures produce nonzero exits. Verification failures are benchmark data, not CLI failures. Check `verificationConfigured`, `passedRuns` and individual `verifyExitCode` values; `done` alone does not imply correctness.

### Recovering candidate changes

New experiments keep temporary candidate worktrees by default. Uncheck **Keep temporary worktrees on disk after runs** or set `"keepWorktrees": false` to clean them up. Existing experiments retain their saved setting. Retained worktrees consume disk space and can be removed by OS temporary-file cleanup.

`token-lab debug <runId> --full --json` returns `worktreePath` and the complete `diffPatch`. Apply the patch to the same base **after setup** (including any preloaded replay tests), not necessarily to a clean checkout of HEAD. For example, pipe the JSON through `jq -jr '.diffPatch'` to preserve the patch's final newline. Capture or storage failure marks the run failed and retains the worktree even with cleanup enabled.

Preview limits do not truncate storage. Arena (32 KiB per candidate after lockfile filtering) and individual judges (48 KiB) refuse missing, previously truncated or over-budget patches rather than scoring partial changes.

## First benchmark (manual session tagging)

1. Run a small fixed coding task in a fresh Codex session with no optimisation, from a known commit. Record the model and reasoning level. Run acceptance tests and close the session.
2. In Sessions, label it `Baseline`, give it a globally unique task ID (e.g. `battlecraft-physics-v1`), and select Passed or Failed. Only select Passed when acceptance tests pass.
3. Repeat with the same starting commit, prompt, tests, model, reasoning level and fresh worktrees, varying one strategy (Brief, Caveman, Graphify, etc.). Use the same task ID even for different worktrees. Repeat several times per strategy and vary run order to reduce cache/order effects.
4. Open Experiments. It groups by task ID and observed model set and compares full-session medians, ranges, passed runs, and tokens per successful run. Failed runs count towards token costs. Unknown results are excluded, not treated as failures. Date and project filters select which sessions are included; benchmark calculations use entire selected sessions. Keep filters broad when comparing across worktrees.
5. Optionally capture the project rule fingerprint when labelling. It describes files **at capture time**, not during historical runs. It is not automatic strategy detection. Capture before changing rules and avoid modifying them while the run is active. Only hashes/relative paths are stored. No global user config or MCP credentials are read. The scan is limited to known project rule/skill paths, up to 200 files per path, 1 MiB per file.

## Token accounting

Codex cumulative `total_token_usage` is converted to nonnegative per-event deltas. Repeated snapshots do not add usage. Cache input and reasoning output are subsets of input/output respectively; total = input + output. Counter regressions and malformed lines are flagged; unsupported events without cumulative input/output are skipped. The parser assumes the first cumulative snapshot belongs to that session, and does not infer a split for previously accumulated usage if a log begins mid-session. Some provider log revisions or forked/inherited counters may require extra handling. Model is taken from the latest observed `turn_context` or metadata. Quota values are provider snapshots, not live API requests or estimates from tokens. Account identities are not inferred: multiple accounts using the same log directory can mix quota snapshots. Archived/compressed logs are not imported. Cursor composers contribute one event each: the latest `contextTokensUsed` value in `state.vscdb`. That is the current context window, not a sum of billed turns, and it does not include output or cache tokens.

## Scope

Implemented: Codex JSONL, Copilot CLI/SDK (`events.jsonl`), VS Code Copilot Chat (`chatSessions`), and Cursor composer context snapshots (`state.vscdb`) import with incremental refresh (reparse changed files), SQLite, SSE live telemetry & burn ticker, KPI period-over-period deltas with inline sparklines & approximate API-equivalent cost/cache-savings estimates, interactive cross-filtered Top Consumers (`Models`, `Projects`, `Branches`, `Providers`, plus `Quotas` when present), dedicated `Branches` feature-cost estimator tab, floating chart HUD tooltips, local rule-based Recommendations panel with 1-click drill-downs (context bloat, startup payload, model-switch churn, cache gaps/wins, reasoning tax, telemetry caveats), 52-week calendar & Hour × Day usage rhythm heatmaps with click-to-zoom intraday drill-down, searchable/sortable Sessions table with inline sparklines and slide-over Session X-Ray drawer (per-prompt cost breakdown, branch cost totals, context growth, cumulative burn, peak prompt & mid-session model-switch markers, VS Code links & on-demand files/prompts preview), manual strategy/outcome/task tags, optional on-demand project fingerprints, and matched benchmark tables. No Antigravity adapter, quota forecasting, automatic historical strategy attribution, or confidence intervals yet. This MVP uses a dependency-free browser UI rather than React/shadcn so it can be run immediately offline. Provider adapters in `collector.mjs` (`parseCodex`, `parseCopilot`, `parseVscodeCopilot`, `parseCursorComposer`) return normalized session metadata, provider name, usage events, and quota snapshots.

## Tests & checks

```sh
pnpm test
pnpm run lint
pnpm run fmt:check
pnpm run doctor
```

Use `pnpm run lint:fix` and `pnpm run fmt` to auto-fix lint and formatting issues. Dev tooling (`oxlint`, `oxfmt`, `react-doctor`) is dev-only; runtime stays dependency-free.

Synthetic fixtures check counter deltas, duplicate snapshots, model changes, malformed lines, quota-only events, and configuration fingerprints. Real logs and browser rendering on your Mac have not been verified.

Schema references: https://github.com/openai/codex/blob/main/codex-rs/app-server/tests/common/rollout.rs and https://github.com/openai/codex/discussions/56932
