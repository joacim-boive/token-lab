# Graph Report - token-lab  (2026-12-11)

## Corpus Check
- 27 files · ~92,456 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 618 nodes · 1662 edges · 29 communities (27 shown, 2 thin omitted)
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 26 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `8c7429a0`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- bench.mjs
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
- renderSelectedExperiment
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- experiments.js
- runner.mjs
- combo.js
- arena.mjs
- createExperimentRunner
- createLiveTracker
- Token Lab Design System
- runner.test.mjs
- loadLiveRunSnapshot

## God Nodes (most connected - your core abstractions)
1. `esc()` - 36 edges
2. `createApp()` - 32 edges
3. `executeSingleRun()` - 28 edges
4. `projectName()` - 22 edges
5. `renderSelectedExperiment()` - 22 edges
6. `render()` - 22 edges
7. `createExperimentRunner()` - 22 edges
8. `usd()` - 21 edges
9. `overviewView()` - 20 edges
10. `renderRunDrawer()` - 20 edges

## Surprising Connections (you probably didn't know these)
- `createLiveTracker()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `lookupBranchHistory()` --calls--> `sumEvents()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `sumEvents()`  [EXTRACTED]
  runner.mjs → public/analytics.js

## Import Cycles
- None detected.

## Communities (29 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.08
Nodes (62): attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), collectExperimentModels(), collectProjectOptions(), compareNullable(), COMPLETED_RUN_STATUSES, computeBranchCosts() (+54 more)

### Community 1 - "bench.mjs"
Cohesion: 0.15
Nodes (19): fmtDelta(), fmtDur(), openDb(), printSummary(), appendRepeatRound(), buildRunSchedule(), canonicalRepoPath(), createExperimentRecord() (+11 more)

### Community 2 - "public/app.js"
Cohesion: 0.08
Nodes (35): modelsForAgent(), AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), draftVariants, expDrag, expState (+27 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.21
Nodes (20): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+12 more)

### Community 6 - "experimentsView"
Cohesion: 0.38
Nodes (7): experimentsView(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions(), renderManualCohortsSection(), syncExpDragDom(), visibleExperiments()

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "render"
Cohesion: 0.10
Nodes (30): alignProjectFilterToRepo(), animateKpis(), bulkDeleteExperiments(), clearHudPrefix(), connectStream(), currentFilters(), finishExpDrag(), getStorage() (+22 more)

### Community 10 - "esc"
Cohesion: 0.21
Nodes (28): branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtTime(), highscoresView(), kpiCard() (+20 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSessionRows"
Cohesion: 0.29
Nodes (8): downsample(), modelOf(), fmtDate(), renderSessionRows(), rowSparkSvg(), sessionsView(), sortedFilteredSessions(), sparklineSvg()

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.25
Nodes (7): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1

### Community 15 - "renderSelectedExperiment"
Cohesion: 0.21
Nodes (17): extractFilesFromPatch(), findRunSummaryById(), fmtDeltaBadge(), fmtDur(), patchLiveAgentCard(), patchLiveRunRow(), patchOpenRunDrawerActivity(), phaseLabel() (+9 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.07
Nodes (55): deleteExperiment(), getExperimentRun(), rateExperimentRun(), buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch() (+47 more)

### Community 19 - "experiments.js"
Cohesion: 0.13
Nodes (35): assessArenaEligibility(), ARENA_AGENTS, ARENA_PARTIES, buildStandaloneReportHtml(), compact(), createReplayWizardController(), bindEvents(), loadRepoTargets() (+27 more)

### Community 20 - "runner.mjs"
Cohesion: 0.11
Nodes (40): computeFileOverlapPct(), applyVariantHarness(), buildBlindJudgePrompt(), buildTddPrompt(), capTail(), capText(), captureLiveWorktreeDiff(), captureRtkStats() (+32 more)

### Community 21 - "combo.js"
Cohesion: 0.22
Nodes (30): filterOptions(), loadExpRepoScripts(), openEdit(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo() (+22 more)

### Community 22 - "arena.mjs"
Cohesion: 0.18
Nodes (21): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+13 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.15
Nodes (20): createExperimentRunner(), capabilities(), enqueue(), executeReferenceVerify(), getLiveRun(), judgeExperiment(), listLiveRuns(), pump() (+12 more)

### Community 24 - "createLiveTracker"
Cohesion: 0.43
Nodes (8): clipBlock(), clipText(), close(), createLiveTracker(), extractFilePathsFromArgs(), formatArgsDetail(), parseAgentStreamLine(), summarizeToolArgs()

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "runner.test.mjs"
Cohesion: 0.16
Nodes (18): buildAgentInvocation(), clampJudgeScore(), copyDirIfExists(), copyIfExists(), discoverClaudeMcpServerNames(), extractCliErrorFromStdout(), extractTelemetryFromLines(), normalizeModelForAgent() (+10 more)

### Community 27 - "loadLiveRunSnapshot"
Cohesion: 0.29
Nodes (7): loadLiveRunSnapshot(), loadRunDetail(), mergeTraceEvents(), patchOpenRunDrawerDiff(), renderChangedFilesList(), renderDiffHtml(), scheduleLiveDiffRefresh()

## Knowledge Gaps
- **137 isolated node(s):** `NO_CACHE_PROVIDERS`, `RATE_RULES`, `DEFAULT_RATE`, `VALID_PERIODS`, `SEVERITY_RANK` (+132 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `public/app.js`, `renderSelectedExperiment`, `runner.mjs`, `arena.mjs`, `createExperimentRunner`?**
  _High betweenness centrality (0.049) - this node is a cross-community bridge._
- **Why does `createApp()` connect `scm.mjs` to `analytics.js`, `bench.mjs`, `collector.mjs`, `runner.mjs`, `createExperimentRunner`, `runner.test.mjs`?**
  _High betweenness centrality (0.037) - this node is a cross-community bridge._
- **Why does `createExperimentRunner()` connect `createExperimentRunner` to `bench.mjs`, `scm.mjs`, `runner.mjs`, `createLiveTracker`, `runner.test.mjs`?**
  _High betweenness centrality (0.022) - this node is a cross-community bridge._
- **What connects `NO_CACHE_PROVIDERS`, `RATE_RULES`, `DEFAULT_RATE` to the rest of the system?**
  _137 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08095884215287201 - nodes in this community are weakly interconnected._
- **Should `bench.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.14736842105263157 - nodes in this community are weakly interconnected._
- **Should `public/app.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08095238095238096 - nodes in this community are weakly interconnected._