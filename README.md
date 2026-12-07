# Token Lab — v0.1

Local Codex usage tracker and manually labelled benchmark dashboard. No dependencies, accounts, API keys, or network access required. Requires Node.js 22.13+ (Node's built-in SQLite; an experimental warning may appear). Use an updated Node release.

## Start on macOS

```sh
cd token-lab
npm start
```

Open http://localhost:4317. It imports `~/.codex/sessions` automatically and polls every 15 seconds. Stop with Ctrl+C. `CODEX_HOME`, `CODEX_SESSIONS`, `TOKEN_LAB_DATA`, and `PORT` environment variables override paths/port. SQLite data persists in `~/.token-lab/usage.sqlite`. The app listens only on 127.0.0.1. No source transcripts or prompt text are stored in the database; project paths, session IDs, usage counters and optional configuration file hashes are stored locally. Imported sessions remain in the database even if the original logs are deleted. To reset, stop the app and back up/remove the database directory. Keep it private; do not commit it to Git.

## First benchmark

1. Run a small fixed coding task in a fresh Codex session with no optimisation, from a known commit. Record the model and reasoning level. Run acceptance tests and close the session.
2. In Sessions, label it `Baseline`, give it a globally unique task ID (e.g. `battlecraft-physics-v1`), and select Passed or Failed. Only select Passed when acceptance tests pass.
3. Repeat with the same starting commit, prompt, tests, model, reasoning level and fresh worktrees, varying one strategy (Brief, Caveman, Graphify, etc.). Use the same task ID even for different worktrees. Repeat several times per strategy and vary run order to reduce cache/order effects.
4. Open Experiments. It groups by task ID and observed model set and compares full-session medians, ranges, passed runs, and tokens per successful run. Failed runs count towards token costs. Unknown results are excluded, not treated as failures. Date and project filters select which sessions are included; benchmark calculations use entire selected sessions. Keep filters broad when comparing across worktrees.
5. Optionally capture the project rule fingerprint when labelling. It describes files **at capture time**, not during historical runs. It is not automatic strategy detection. Capture before changing rules and avoid modifying them while the run is active. Only hashes/relative paths are stored. No global user config or MCP credentials are read. The scan is limited to known project rule/skill paths, up to 200 files per path, 1 MiB per file.

## Token accounting

Codex cumulative `total_token_usage` is converted to nonnegative per-event deltas. Repeated snapshots do not add usage. Cache input and reasoning output are subsets of input/output respectively; total = input + output. Counter regressions and malformed lines are flagged; unsupported events without cumulative input/output are skipped. The parser assumes the first cumulative snapshot belongs to that session, and does not infer a split for previously accumulated usage if a log begins mid-session. Some provider log revisions or forked/inherited counters may require extra handling. Model is taken from the latest observed `turn_context` or metadata. Quota values are provider snapshots, not live API requests or estimates from tokens. Account identities are not inferred: multiple accounts using the same log directory can mix quota snapshots. Archived/compressed logs are not imported.

## Scope

Implemented: Codex JSONL import and incremental refresh (reparse changed files), SQLite, period/project/model filters, usage history, latest quota snapshots, manual strategy/outcome/task tags, optional on-demand project fingerprints, matched benchmark tables. No automatic A/B runner, Cursor or Antigravity adapters, cost estimation, quota forecasting, automatic historical strategy attribution, or confidence intervals yet. This MVP uses a dependency-free browser UI rather than React/shadcn so it can be run immediately offline. Provider adapter entry point: `parseCodex()` in `collector.mjs` returns normalized session metadata, usage events and quota snapshots. The server currently calls that adapter directly; extending it requires adding a provider field and additional collector sources.

## Tests

```sh
npm test
```

Synthetic fixtures check counter deltas, duplicate snapshots, model changes, malformed lines, quota-only events, and configuration fingerprints. Real logs and browser rendering on your Mac have not been verified.

Schema references: https://github.com/openai/codex/blob/main/codex-rs/app-server/tests/common/rollout.rs and https://github.com/openai/codex/discussions/56932
