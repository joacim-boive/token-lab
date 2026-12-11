# Graph Report - token-lab  (2026-12-10)

## Corpus Check
- 27 files · ~87,910 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 607 nodes · 1615 edges · 29 communities (27 shown, 2 thin omitted)
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 26 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `a87774d5`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- server.mjs
- public/app.js
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
- experimentsView
- plugins
- PR/Branch Replay & Adversarial Arena Design
- render
- esc
- .oxfmtrc.json
- renderSessionRows
- Token Lab — v0.1
- copilot-instructions.md
- renderRunDrawer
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
- executeSingleRun
- renderSelectedExperiment

## God Nodes (most connected - your core abstractions)
1. `esc()` - 35 edges
2. `createApp()` - 32 edges
3. `executeSingleRun()` - 28 edges
4. `renderSelectedExperiment()` - 22 edges
5. `createExperimentRunner()` - 22 edges
6. `render()` - 21 edges
7. `projectName()` - 20 edges
8. `usd()` - 20 edges
9. `overviewView()` - 20 edges
10. `renderRunDrawer()` - 20 edges

## Surprising Connections (you probably didn't know these)
- `synthesizeBlindSpec()` --calls--> `buildSpecSynthesisPrompt()`  [EXTRACTED]
  runner.mjs → arena.mjs
- `runArena()` --calls--> `runAdversarialArena()`  [EXTRACTED]
  runner.mjs → arena.mjs
- `createLiveTracker()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js

## Import Cycles
- None detected.

## Communities (29 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.09
Nodes (50): fmtDelta(), fmtDur(), printSummary(), attributePromptCosts(), buildTimeSeries(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession() (+42 more)

### Community 1 - "server.mjs"
Cohesion: 0.12
Nodes (26): openDb(), appendRepeatRound(), buildRunSchedule(), canonicalRepoPath(), createExperimentRecord(), deleteExperiment(), getExperiment(), getExperimentRun() (+18 more)

### Community 2 - "public/app.js"
Cohesion: 0.08
Nodes (38): collectProjectOptions(), modelsForAgent(), stripTrailingSlashes(), AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), draftVariants (+30 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.21
Nodes (19): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+11 more)

### Community 6 - "experimentsView"
Cohesion: 0.27
Nodes (10): filterExperimentsByProject(), sameProjectPath(), experimentsView(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions(), renderManualCohortsSection(), statusPill() (+2 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "render"
Cohesion: 0.12
Nodes (27): alignProjectFilterToRepo(), bulkDeleteExperiments(), clearHudPrefix(), connectStream(), currentFilters(), finishExpDrag(), getStorage(), hotSwapCss() (+19 more)

### Community 10 - "esc"
Cohesion: 0.20
Nodes (28): animateKpis(), branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtTime(), hideHud() (+20 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSessionRows"
Cohesion: 0.25
Nodes (9): downsample(), modelOf(), fmtDate(), openEdit(), renderSessionRows(), rowSparkSvg(), sessionsView(), sortedFilteredSessions() (+1 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.25
Nodes (7): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1

### Community 15 - "renderRunDrawer"
Cohesion: 0.19
Nodes (14): extractFilesFromPatch(), findRunSummaryById(), loadLiveRunSnapshot(), loadRunDetail(), mergeTraceEvents(), patchOpenRunDrawerActivity(), patchOpenRunDrawerDiff(), renderChangedFilesList() (+6 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.10
Nodes (46): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+38 more)

### Community 19 - "experiments.js"
Cohesion: 0.12
Nodes (40): assessArenaEligibility(), buildVerifyScriptOptions(), loadExpRepoScripts(), setComboValue(), ARENA_AGENTS, ARENA_PARTIES, buildStandaloneReportHtml(), compact() (+32 more)

### Community 20 - "runner.mjs"
Cohesion: 0.10
Nodes (35): applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt(), capTail(), capText(), captureLiveWorktreeDiff(), clampJudgeScore(), computeHarnessIgnoreSet() (+27 more)

### Community 21 - "combo.js"
Cohesion: 0.25
Nodes (27): filterOptions(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo(), entriesFor(), esc() (+19 more)

### Community 22 - "arena.mjs"
Cohesion: 0.18
Nodes (21): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+13 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.16
Nodes (19): createExperimentRunner(), capabilities(), enqueue(), executeReferenceVerify(), getLiveRun(), judgeExperiment(), listLiveRuns(), pump() (+11 more)

### Community 24 - "parseJsonSafe"
Cohesion: 0.19
Nodes (19): clipBlock(), clipText(), close(), createLiveTracker(), extractCliErrorFromStdout(), extractFilePathsFromArgs(), extractTelemetryFromLines(), formatArgsDetail() (+11 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "executeSingleRun"
Cohesion: 0.28
Nodes (13): computeFileOverlapPct(), buildTddPrompt(), captureRtkStats(), captureWorktreeDiff(), executeSingleRun(), createIsolatedReplayRepo(), execFileAsync, formatRunError() (+5 more)

### Community 27 - "renderSelectedExperiment"
Cohesion: 0.43
Nodes (8): fmtDeltaBadge(), fmtDur(), patchLiveAgentCard(), patchLiveBanner(), patchLiveRunRow(), phaseLabel(), renderLiveAgentStrip(), renderSelectedExperiment()

## Knowledge Gaps
- **137 isolated node(s):** `1. Visual Direction & Principles`, `Translucent Surface Patterns`, `Type Scale`, `Radius Scale`, `Focus & Disabled States` (+132 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `public/app.js`, `runner.mjs`, `arena.mjs`, `createExperimentRunner`, `renderSelectedExperiment`?**
  _High betweenness centrality (0.051) - this node is a cross-community bridge._
- **Why does `createApp()` connect `server.mjs` to `analytics.js`, `collector.mjs`, `scm.mjs`, `createExperimentRunner`, `parseJsonSafe`?**
  _High betweenness centrality (0.037) - this node is a cross-community bridge._
- **Why does `createExperimentRunner()` connect `createExperimentRunner` to `parseJsonSafe`, `server.mjs`, `executeSingleRun`, `runner.mjs`?**
  _High betweenness centrality (0.022) - this node is a cross-community bridge._
- **Are the 9 inferred relationships involving `createExperimentRunner()` (e.g. with `cancel()` and `capabilities()`) actually correct?**
  _`createExperimentRunner()` has 9 INFERRED edges - model-reasoned connections that need verification._
- **What connects `1. Visual Direction & Principles`, `Translucent Surface Patterns`, `Type Scale` to the rest of the system?**
  _137 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.0936026936026936 - nodes in this community are weakly interconnected._
- **Should `server.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.11904761904761904 - nodes in this community are weakly interconnected._