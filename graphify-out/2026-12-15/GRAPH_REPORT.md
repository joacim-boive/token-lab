# Graph Report - token-lab  (2026-12-14)

## Corpus Check
- 33 files · ~123,945 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 766 nodes · 2043 edges · 33 communities (31 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 29 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `55be07d6`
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
- renderSelectedExperiment
- Token Lab — v0.1
- copilot-instructions.md
- executeSingleRun
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- combo.js
- runner.mjs
- public/app.js
- experiments.js
- createExperimentRunner
- parseJsonSafe
- Token Lab Design System
- runner.test.mjs
- bench.mjs
- renderRunDrawer
- experimentsView
- render
- [0.1.0] - 2026-12-07 to 2026-12-14

## God Nodes (most connected - your core abstractions)
1. `esc()` - 40 edges
2. `createApp()` - 34 edges
3. `executeSingleRun()` - 32 edges
4. `renderRunDrawer()` - 28 edges
5. `renderSelectedExperiment()` - 25 edges
6. `createExperimentRunner()` - 24 edges
7. `projectName()` - 22 edges
8. `render()` - 22 edges
9. `usd()` - 21 edges
10. `overviewView()` - 20 edges

## Surprising Connections (you probably didn't know these)
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `runSpec()` --calls--> `createExperimentRecord()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `runSpec()` --calls--> `createExperimentRunner()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `runSpec()` --calls--> `getExperiment()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `main()` --calls--> `inspectConfigContext()`  [EXTRACTED]
  bench.mjs → config-context.mjs

## Import Cycles
- None detected.

## Communities (33 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.07
Nodes (70): analyzeRunTrace(), attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), categorizeTool(), collectExperimentModels(), collectProjectOptions(), compareNullable() (+62 more)

### Community 1 - "server.mjs"
Cohesion: 0.13
Nodes (23): appendRepeatRound(), canonicalRepoPath(), clampVerifyRetries(), createExperimentRecord(), defaultFreehandBin(), deleteExperiment(), getExperiment(), getExperimentRun() (+15 more)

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
Cohesion: 0.13
Nodes (37): addTouched(), asText(), cleanText(), collect(), cursorBranch(), cursorProject(), EDIT_TOOLS, escapeRegex() (+29 more)

### Community 6 - "connectStream"
Cohesion: 0.24
Nodes (12): connectStream(), hotSwapCss(), isLivePeriod(), isLiveView(), load(), opts(), patchLiveAgentCard(), patchLiveBanner() (+4 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "esc"
Cohesion: 0.18
Nodes (31): branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtTime(), hideHud(), highscoresView() (+23 more)

### Community 10 - "config-context.mjs"
Cohesion: 0.21
Nodes (17): classifyConfigPath(), discoverMcpServers(), execFileAsync, extractMcpMap(), getPersonalSkillRoots(), getRepoSkillRoots(), inferMcpType(), inspectConfigContext() (+9 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSelectedExperiment"
Cohesion: 0.23
Nodes (16): calcTokPerSec(), captureDetailsPreScrolls(), fmtDeltaBadge(), fmtDur(), fmtSpeed(), liveAgentElapsedMs(), patchLiveRunRow(), patchOpenRunDrawerActivity() (+8 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.18
Nodes (9): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Run experiments from any repository, Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1 (+1 more)

### Community 15 - "executeSingleRun"
Cohesion: 0.24
Nodes (15): computeFileOverlapPct(), buildBlindJudgePrompt(), buildTddPrompt(), buildVerifyRetryPrompt(), capTail(), captureRtkStats(), captureWorktreeDiff(), executeSingleRun() (+7 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.09
Nodes (54): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+46 more)

### Community 19 - "combo.js"
Cohesion: 0.14
Nodes (45): filterOptions(), loadExpRepoScripts(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo(), entriesFor() (+37 more)

### Community 20 - "runner.mjs"
Cohesion: 0.11
Nodes (24): agent, boolean, string, strings, variant, applyVariantHarness(), captureLiveWorktreeDiff(), computeHarnessIgnoreSet() (+16 more)

### Community 21 - "public/app.js"
Cohesion: 0.08
Nodes (41): downsample(), AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), defaultSkillsObj(), draftVariants, expDrag (+33 more)

### Community 22 - "experiments.js"
Cohesion: 0.10
Nodes (40): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+32 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.15
Nodes (20): createExperimentRunner(), cancel(), close(), enqueue(), executeReferenceVerify(), finishCancelled(), getLiveRun(), judgeExperiment() (+12 more)

### Community 24 - "parseJsonSafe"
Cohesion: 0.19
Nodes (19): extractNdjsonAssistantCandidate(), capText(), clampJudgeScore(), clipBlock(), clipText(), createLiveTracker(), extractCliErrorFromStdout(), extractFilePathsFromArgs() (+11 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "runner.test.mjs"
Cohesion: 0.13
Nodes (20): buildAgentInvocation(), buildRunSchedule(), copyIfExists(), capabilities(), detectCapabilities(), discoverClaudeMcpServerNames(), normalizeModelForAgent(), parseCopilotConfigModels() (+12 more)

### Community 27 - "bench.mjs"
Cohesion: 0.19
Nodes (19): fmtDelta(), fmtDur(), json, main(), openDb(), printSummary(), runSpec(), status() (+11 more)

### Community 29 - "renderRunDrawer"
Cohesion: 0.16
Nodes (18): extractFilesFromPatch(), findRunSummaryById(), loadLiveRunSnapshot(), loadRunDetail(), mergeTraceEvents(), patchOpenRunDrawerDiff(), patchOpenRunDrawerSwitcher(), renderActivationChips() (+10 more)

### Community 30 - "experimentsView"
Cohesion: 0.19
Nodes (13): modelOf(), experimentsView(), fmtDate(), openEdit(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions(), renderSessionRows() (+5 more)

### Community 31 - "render"
Cohesion: 0.16
Nodes (17): alignProjectFilterToRepo(), animateKpis(), bulkDeleteExperiments(), clearHudPrefix(), currentFilters(), finishExpDrag(), getStorage(), loadExperiments() (+9 more)

### Community 32 - "[0.1.0] - 2026-12-07 to 2026-12-14"
Cohesion: 0.15
Nodes (12): [0.1.0] - 2026-12-07 to 2026-12-14, [0.2.0] - 2026-12-14, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-14 (+4 more)

## Knowledge Gaps
- **172 isolated node(s):** `Added`, `Added`, `2026-12-14`, `2026-12-11`, `2026-12-10` (+167 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `analyzeRunTrace()` connect `analytics.js` to `executeSingleRun`, `runner.mjs`, `public/app.js`, `createExperimentRunner`, `renderRunDrawer`?**
  _High betweenness centrality (0.033) - this node is a cross-community bridge._
- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `renderSelectedExperiment`, `runner.mjs`, `public/app.js`, `createExperimentRunner`?**
  _High betweenness centrality (0.029) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `analytics.js` to `renderSelectedExperiment`, `public/app.js`, `experiments.js`, `bench.mjs`, `experimentsView`?**
  _High betweenness centrality (0.028) - this node is a cross-community bridge._
- **What connects `Added`, `Added`, `2026-12-14` to the rest of the system?**
  _172 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.07063063063063063 - nodes in this community are weakly interconnected._
- **Should `server.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.13054187192118227 - nodes in this community are weakly interconnected._
- **Should `Config A/B Testing for Instructions, Skills & MCP` be split into smaller, more focused modules?**
  _Cohesion score 0.0625 - nodes in this community are weakly interconnected._