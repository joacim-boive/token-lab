# Graph Report - token-lab  (2026-12-16)

## Corpus Check
- 33 files · ~135,352 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 817 nodes · 2212 edges · 34 communities (32 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 33 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `de8e112d`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- runner.test.mjs
- Config A/B Testing for Instructions, Skills & MCP
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
- createExperimentRunner
- plugins
- PR/Branch Replay & Adversarial Arena Design
- esc
- createLiveTracker
- .oxfmtrc.json
- renderSelectedExperiment
- Token Lab — v0.1
- copilot-instructions.md
- config-context.mjs
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- combo.js
- runner.mjs
- public/app.js
- experiments.js
- render
- executeSingleRun
- Token Lab Design System
- connectStream
- server.mjs
- parseJsonSafe
- experimentsView
- detectCapabilities
- [0.1.0] - 2026-12-07 to 2026-12-14
- hydrateRunFull

## God Nodes (most connected - your core abstractions)
1. `esc()` - 38 edges
2. `createApp()` - 35 edges
3. `executeSingleRun()` - 34 edges
4. `renderSelectedExperiment()` - 31 edges
5. `renderRunDrawer()` - 27 edges
6. `render()` - 25 edges
7. `createExperimentRunner()` - 24 edges
8. `main()` - 23 edges
9. `projectName()` - 23 edges
10. `overviewView()` - 21 edges

## Surprising Connections (you probably didn't know these)
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `loadValidatedSpec()` --calls--> `inspectTarget()`  [EXTRACTED]
  bench.mjs → scm.mjs
- `executeExperiment()` --calls--> `createExperimentRunner()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `main()` --calls--> `inspectConfigContext()`  [EXTRACTED]
  bench.mjs → config-context.mjs
- `main()` --calls--> `detectCapabilities()`  [EXTRACTED]
  bench.mjs → runner.mjs

## Import Cycles
- None detected.

## Communities (34 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.06
Nodes (77): analyzeRunTrace(), assessArenaEligibility(), attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), categorizeTool(), collectExperimentModels(), collectProjectOptions() (+69 more)

### Community 1 - "runner.test.mjs"
Cohesion: 0.22
Nodes (7): buildRunSchedule(), close(), extractCopilotLogDiagnostics(), runPool(), ./app.js, execFileAsync, initTempRepo()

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

### Community 6 - "createExperimentRunner"
Cohesion: 0.24
Nodes (14): createExperimentRunner(), cancel(), enqueue(), executeReferenceVerify(), finishCancelled(), getLiveRun(), listLiveRuns(), pump() (+6 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "esc"
Cohesion: 0.16
Nodes (37): compareNullable(), compareText(), branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtCredits() (+29 more)

### Community 10 - "createLiveTracker"
Cohesion: 0.38
Nodes (10): buildBlindJudgePrompt(), capText(), clipBlock(), clipText(), createLiveTracker(), extractFilePathsFromArgs(), formatArgsDetail(), num() (+2 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSelectedExperiment"
Cohesion: 0.15
Nodes (27): calcTokPerSec(), captureDetailsPreScrolls(), detailsOpenAttr(), extractFilesFromPatch(), findRunSummaryById(), fmtDeltaBadge(), fmtDur(), fmtSpeed() (+19 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.12
Nodes (15): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Run experiments from any repository, Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1 (+7 more)

### Community 15 - "config-context.mjs"
Cohesion: 0.21
Nodes (17): classifyConfigPath(), discoverMcpServers(), execFileAsync, extractMcpMap(), getPersonalSkillRoots(), getRepoSkillRoots(), inferMcpType(), inspectConfigContext() (+9 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.09
Nodes (54): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+46 more)

### Community 19 - "combo.js"
Cohesion: 0.14
Nodes (46): filterOptions(), openEdit(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo(), entriesFor() (+38 more)

### Community 20 - "runner.mjs"
Cohesion: 0.10
Nodes (23): agent, boolean, experimentSchema, string, strings, variant, captureLiveWorktreeDiff(), computeHarnessIgnoreSet() (+15 more)

### Community 21 - "public/app.js"
Cohesion: 0.06
Nodes (50): downsample(), modelsForAgent(), activeScatterHighlight, AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), defaultSkillsObj() (+42 more)

### Community 22 - "experiments.js"
Cohesion: 0.09
Nodes (47): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+39 more)

### Community 23 - "render"
Cohesion: 0.12
Nodes (22): alignProjectFilterToRepo(), animateKpis(), bulkDeleteExperiments(), captureDetailsState(), clearHudPrefix(), currentFilters(), finishExpDrag(), getStorage() (+14 more)

### Community 24 - "executeSingleRun"
Cohesion: 0.17
Nodes (20): computeFileOverlapPct(), applyVariantHarness(), buildTddPrompt(), buildVerifyRetryPrompt(), capTail(), captureRtkStats(), captureWorktreeDiff(), executeSingleRun() (+12 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "connectStream"
Cohesion: 0.18
Nodes (15): connectStream(), hotSwapCss(), isLivePeriod(), isLiveView(), load(), loadLiveRunSnapshot(), mergeTraceEvents(), opts() (+7 more)

### Community 27 - "server.mjs"
Cohesion: 0.10
Nodes (49): buildPlan(), clipText(), createDraft(), executeExperiment(), fmtDelta(), fmtDur(), formatRunDebug(), json (+41 more)

### Community 29 - "parseJsonSafe"
Cohesion: 0.23
Nodes (16): buildAgentInvocation(), copyDirIfExists(), copyIfExists(), discoverClaudeMcpServerNames(), extractCliErrorFromStdout(), extractCopilotCredits(), extractTelemetryFromLines(), normalizeModelForAgent() (+8 more)

### Community 30 - "experimentsView"
Cohesion: 0.38
Nodes (7): experimentsView(), fmtDate(), renderExpBulkBar(), renderExpTopActions(), statusPill(), syncExpDragDom(), visibleExperiments()

### Community 31 - "detectCapabilities"
Cohesion: 0.20
Nodes (11): capabilities(), defaultFreehandBin(), detectCapabilities(), parseCopilotConfigModels(), parseFreehandModels(), probeBinary(), probeCodexModels(), probeCopilotModels() (+3 more)

### Community 32 - "[0.1.0] - 2026-12-07 to 2026-12-14"
Cohesion: 0.15
Nodes (12): [0.1.0] - 2026-12-07 to 2026-12-14, [0.2.0] - 2026-12-14, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-14 (+4 more)

### Community 33 - "hydrateRunFull"
Cohesion: 0.33
Nodes (6): extractNdjsonAssistantCandidate(), clampJudgeScore(), judgeExperiment(), hydrateRunFull(), parseJudgeResponse(), runBlindJudge()

## Knowledge Gaps
- **182 isolated node(s):** `Start on macOS`, `Run experiments from any repository`, `First benchmark (manual session tagging)`, `Token accounting`, `Scope` (+177 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `analyzeRunTrace()` connect `analytics.js` to `hydrateRunFull`, `createLiveTracker`, `renderSelectedExperiment`, `runner.mjs`, `public/app.js`, `executeSingleRun`?**
  _High betweenness centrality (0.032) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `analytics.js` to `renderSelectedExperiment`, `public/app.js`, `experiments.js`, `server.mjs`, `experimentsView`?**
  _High betweenness centrality (0.030) - this node is a cross-community bridge._
- **Why does `assessArenaEligibility()` connect `analytics.js` to `createExperimentRunner`, `renderSelectedExperiment`, `runner.mjs`, `public/app.js`, `experiments.js`?**
  _High betweenness centrality (0.029) - this node is a cross-community bridge._
- **What connects `Start on macOS`, `Run experiments from any repository`, `First benchmark (manual session tagging)` to the rest of the system?**
  _182 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.06413730803974707 - nodes in this community are weakly interconnected._
- **Should `Config A/B Testing for Instructions, Skills & MCP` be split into smaller, more focused modules?**
  _Cohesion score 0.0625 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.08 - nodes in this community are weakly interconnected._