# Graph Report - token-lab  (2026-12-11)

## Corpus Check
- 27 files · ~105,018 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 633 nodes · 1731 edges · 23 communities (21 shown, 2 thin omitted)
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 27 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `22fcce92`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- server.mjs
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
- plugins
- PR/Branch Replay & Adversarial Arena Design
- public/app.js
- .oxfmtrc.json
- Token Lab — v0.1
- copilot-instructions.md
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- experiments.js
- runner.mjs
- combo.js
- arena.mjs
- createExperimentRunner
- parseJsonSafe
- Token Lab Design System
- runner.test.mjs

## God Nodes (most connected - your core abstractions)
1. `esc()` - 36 edges
2. `createApp()` - 32 edges
3. `executeSingleRun()` - 30 edges
4. `renderSelectedExperiment()` - 25 edges
5. `renderRunDrawer()` - 23 edges
6. `projectName()` - 22 edges
7. `render()` - 22 edges
8. `createExperimentRunner()` - 22 edges
9. `usd()` - 21 edges
10. `overviewView()` - 20 edges

## Surprising Connections (you probably didn't know these)
- `synthesizeBlindSpec()` --calls--> `extractNdjsonAssistantCandidate()`  [EXTRACTED]
  runner.mjs → arena.mjs
- `synthesizeBlindSpec()` --calls--> `buildSpecSynthesisPrompt()`  [EXTRACTED]
  runner.mjs → arena.mjs
- `runArena()` --calls--> `runAdversarialArena()`  [EXTRACTED]
  runner.mjs → arena.mjs
- `createLiveTracker()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js

## Import Cycles
- None detected.

## Communities (23 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.08
Nodes (63): attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), collectExperimentModels(), collectProjectOptions(), compareNullable(), COMPLETED_RUN_STATUSES, computeBranchCosts() (+55 more)

### Community 1 - "server.mjs"
Cohesion: 0.11
Nodes (30): fmtDelta(), fmtDur(), openDb(), printSummary(), appendRepeatRound(), buildRunSchedule(), canonicalRepoPath(), clampVerifyRetries() (+22 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.21
Nodes (19): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+11 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "public/app.js"
Cohesion: 0.05
Nodes (123): calcTokPerSec(), downsample(), modelOf(), AGENT_OPTIONS, alignProjectFilterToRepo(), animateKpis(), branchesView(), bulkDeleteExperiments() (+115 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.25
Nodes (7): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.09
Nodes (55): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+47 more)

### Community 19 - "experiments.js"
Cohesion: 0.15
Nodes (33): assessArenaEligibility(), ARENA_AGENTS, ARENA_PARTIES, buildStandaloneReportHtml(), compact(), createReplayWizardController(), bindEvents(), loadRepoTargets() (+25 more)

### Community 20 - "runner.mjs"
Cohesion: 0.11
Nodes (37): extractNdjsonAssistantCandidate(), computeFileOverlapPct(), applyVariantHarness(), buildBlindJudgePrompt(), buildTddPrompt(), buildVerifyRetryPrompt(), capTail(), capText() (+29 more)

### Community 21 - "combo.js"
Cohesion: 0.14
Nodes (41): filterOptions(), agentOptions(), buildPresetVariants(), defaultAgent(), knownModelList(), loadExpRepoScripts(), makeEl(), makeSelect() (+33 more)

### Community 22 - "arena.mjs"
Cohesion: 0.17
Nodes (23): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+15 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.14
Nodes (21): createExperimentRunner(), capabilities(), close(), enqueue(), executeReferenceVerify(), getLiveRun(), judgeExperiment(), listLiveRuns() (+13 more)

### Community 24 - "parseJsonSafe"
Cohesion: 0.25
Nodes (16): captureRtkStats(), clipBlock(), clipText(), createLiveTracker(), extractCliErrorFromStdout(), extractFilePathsFromArgs(), extractTelemetryFromLines(), formatArgsDetail() (+8 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "runner.test.mjs"
Cohesion: 0.16
Nodes (14): buildAgentInvocation(), copyDirIfExists(), copyIfExists(), discoverClaudeMcpServerNames(), normalizeModelForAgent(), parseCopilotConfigModels(), parseJsoncSafe(), prepareIsolatedCodexHome() (+6 more)

## Knowledge Gaps
- **137 isolated node(s):** `LABELS`, `NO_CACHE_PROVIDERS`, `RATE_RULES`, `DEFAULT_RATE`, `VALID_PERIODS` (+132 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `public/app.js`, `runner.mjs`, `arena.mjs`, `createExperimentRunner`?**
  _High betweenness centrality (0.047) - this node is a cross-community bridge._
- **Why does `createApp()` connect `server.mjs` to `analytics.js`, `collector.mjs`, `scm.mjs`, `createExperimentRunner`, `parseJsonSafe`, `runner.test.mjs`?**
  _High betweenness centrality (0.039) - this node is a cross-community bridge._
- **Why does `createExperimentRunner()` connect `createExperimentRunner` to `parseJsonSafe`, `server.mjs`, `runner.test.mjs`, `runner.mjs`?**
  _High betweenness centrality (0.022) - this node is a cross-community bridge._
- **What connects `LABELS`, `NO_CACHE_PROVIDERS`, `RATE_RULES` to the rest of the system?**
  _137 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.07945566286215978 - nodes in this community are weakly interconnected._
- **Should `server.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.1066066066066066 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.08695652173913043 - nodes in this community are weakly interconnected._