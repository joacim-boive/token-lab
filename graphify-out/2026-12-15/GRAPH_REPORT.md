# Graph Report - token-lab  (2026-12-15)

## Corpus Check
- 33 files · ~127,706 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 787 nodes · 2107 edges · 33 communities (31 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 28 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `7ae57158`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- server.mjs
- Config A/B Testing for Instructions, Skills & MCP
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
- connectStream
- plugins
- PR/Branch Replay & Adversarial Arena Design
- esc
- config-context.mjs
- .oxfmtrc.json
- renderRunDrawer
- Token Lab — v0.1
- copilot-instructions.md
- createLiveTracker
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- experiments.js
- runner.mjs
- public/app.js
- arena.mjs
- createExperimentRunner
- executeSingleRun
- Token Lab Design System
- renderSessionRows
- bench.mjs
- syncOpenRunDrawerAfterExperimentsUpdate
- experimentsView
- render
- [0.1.0] - 2026-12-07 to 2026-12-14

## God Nodes (most connected - your core abstractions)
1. `esc()` - 40 edges
2. `createApp()` - 35 edges
3. `executeSingleRun()` - 32 edges
4. `renderRunDrawer()` - 28 edges
5. `renderSelectedExperiment()` - 26 edges
6. `render()` - 24 edges
7. `createExperimentRunner()` - 24 edges
8. `main()` - 23 edges
9. `projectName()` - 22 edges
10. `usd()` - 21 edges

## Surprising Connections (you probably didn't know these)
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `loadValidatedSpec()` --calls--> `normalizeExperimentSpec()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `loadValidatedSpec()` --calls--> `inspectTarget()`  [EXTRACTED]
  bench.mjs → scm.mjs
- `executeExperiment()` --calls--> `createExperimentRunner()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `executeExperiment()` --calls--> `getExperiment()`  [EXTRACTED]
  bench.mjs → runner.mjs

## Import Cycles
- None detected.

## Communities (33 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.07
Nodes (70): analyzeRunTrace(), attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), categorizeTool(), collectExperimentModels(), collectProjectOptions(), compareNullable() (+62 more)

### Community 1 - "server.mjs"
Cohesion: 0.12
Nodes (24): appendRepeatRound(), buildRunSchedule(), canonicalRepoPath(), clampVerifyRetries(), createExperimentRecord(), deleteExperiment(), getExperiment(), getExperimentRun() (+16 more)

### Community 2 - "Config A/B Testing for Instructions, Skills & MCP"
Cohesion: 0.06
Nodes (31): 01. Architecture & Module Map, 02. Discovery API & Backward-Compatible Variant Schema, 03. Execution Isolation & Rollback, 04. Activation Check, Tool Analytics & Upgraded Blind Judge, 05. UI Specification (A/B Modal, Comparison Table & Run X-Ray), 06. Verification & Test Matrix, A/B Setup Modal, Additive Database Columns (+23 more)

### Community 3 - "scripts"
Cohesion: 0.08
Nodes (24): oxfmt, oxlint, bin, token-lab, devDependencies, oxfmt, oxlint, react-doctor (+16 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.12
Nodes (39): addTouched(), asText(), cleanText(), collect(), cursorBranch(), cursorProject(), EDIT_TOOLS, escapeRegex() (+31 more)

### Community 6 - "connectStream"
Cohesion: 0.14
Nodes (18): connectStream(), hotSwapCss(), isLivePeriod(), isLiveView(), load(), loadLiveRunSnapshot(), loadRunDetail(), mergeTraceEvents() (+10 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "esc"
Cohesion: 0.17
Nodes (33): animateKpis(), branchesView(), clearHudPrefix(), compact(), deltaBadge(), esc(), fmt(), fmtTime() (+25 more)

### Community 10 - "config-context.mjs"
Cohesion: 0.21
Nodes (17): classifyConfigPath(), discoverMcpServers(), execFileAsync, extractMcpMap(), getPersonalSkillRoots(), getRepoSkillRoots(), inferMcpType(), inspectConfigContext() (+9 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderRunDrawer"
Cohesion: 0.19
Nodes (23): calcTokPerSec(), captureDetailsPreScrolls(), detailsOpenAttr(), extractFilesFromPatch(), fmtDeltaBadge(), fmtDur(), fmtSpeed(), liveAgentElapsedMs() (+15 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.12
Nodes (15): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Run experiments from any repository, Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1 (+7 more)

### Community 15 - "createLiveTracker"
Cohesion: 0.24
Nodes (14): buildBlindJudgePrompt(), capText(), cleanStringList(), clipBlock(), clipText(), close(), createLiveTracker(), extractFilePathsFromArgs() (+6 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.09
Nodes (54): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+46 more)

### Community 19 - "experiments.js"
Cohesion: 0.10
Nodes (62): assessArenaEligibility(), filterOptions(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo(), entriesFor() (+54 more)

### Community 20 - "runner.mjs"
Cohesion: 0.08
Nodes (41): agent, boolean, experimentSchema, string, strings, variant, captureLiveWorktreeDiff(), captureRtkStats() (+33 more)

### Community 21 - "public/app.js"
Cohesion: 0.08
Nodes (39): AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), defaultSkillsObj(), draftVariants, expDrag, expState (+31 more)

### Community 22 - "arena.mjs"
Cohesion: 0.17
Nodes (23): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+15 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.22
Nodes (15): createExperimentRunner(), cancel(), enqueue(), executeReferenceVerify(), finishCancelled(), getLiveRun(), listLiveRuns(), pump() (+7 more)

### Community 24 - "executeSingleRun"
Cohesion: 0.12
Nodes (31): extractNdjsonAssistantCandidate(), computeFileOverlapPct(), applyVariantHarness(), buildAgentInvocation(), buildTddPrompt(), buildVerifyRetryPrompt(), capTail(), clampJudgeScore() (+23 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "renderSessionRows"
Cohesion: 0.25
Nodes (9): downsample(), modelOf(), fmtDate(), openEdit(), renderSessionRows(), rowSparkSvg(), sessionsView(), sortedFilteredSessions() (+1 more)

### Community 27 - "bench.mjs"
Cohesion: 0.20
Nodes (24): buildPlan(), clipText(), createDraft(), executeExperiment(), fmtDelta(), fmtDur(), formatRunDebug(), json (+16 more)

### Community 29 - "syncOpenRunDrawerAfterExperimentsUpdate"
Cohesion: 0.50
Nodes (5): findRunSummaryById(), patchOpenRunDrawerSwitcher(), renderRunSwitcherHtml(), syncOpenRunDrawerAfterExperimentsUpdate(), shouldRefreshRunDrawer()

### Community 30 - "experimentsView"
Cohesion: 0.38
Nodes (7): experimentsView(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions(), statusPill(), syncExpDragDom(), visibleExperiments()

### Community 31 - "render"
Cohesion: 0.15
Nodes (18): alignProjectFilterToRepo(), bulkDeleteExperiments(), captureDetailsState(), currentFilters(), finishExpDrag(), getStorage(), hideHud(), loadExperiments() (+10 more)

### Community 32 - "[0.1.0] - 2026-12-07 to 2026-12-14"
Cohesion: 0.15
Nodes (12): [0.1.0] - 2026-12-07 to 2026-12-14, [0.2.0] - 2026-12-14, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-14 (+4 more)

## Knowledge Gaps
- **178 isolated node(s):** `Start on macOS`, `Run experiments from any repository`, `First benchmark (manual session tagging)`, `Token accounting`, `Scope` (+173 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `analyzeRunTrace()` connect `analytics.js` to `renderRunDrawer`, `createLiveTracker`, `runner.mjs`, `public/app.js`, `executeSingleRun`?**
  _High betweenness centrality (0.032) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `analytics.js` to `renderRunDrawer`, `experiments.js`, `public/app.js`, `arena.mjs`, `bench.mjs`, `experimentsView`?**
  _High betweenness centrality (0.030) - this node is a cross-community bridge._
- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `renderRunDrawer`, `runner.mjs`, `public/app.js`, `arena.mjs`, `createExperimentRunner`?**
  _High betweenness centrality (0.028) - this node is a cross-community bridge._
- **What connects `Start on macOS`, `Run experiments from any repository`, `First benchmark (manual session tagging)` to the rest of the system?**
  _178 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.07063063063063063 - nodes in this community are weakly interconnected._
- **Should `server.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.125 - nodes in this community are weakly interconnected._
- **Should `Config A/B Testing for Instructions, Skills & MCP` be split into smaller, more focused modules?**
  _Cohesion score 0.0625 - nodes in this community are weakly interconnected._