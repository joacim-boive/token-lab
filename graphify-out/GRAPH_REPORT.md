# Graph Report - token-lab  (2026-12-14)

## Corpus Check
- 30 files · ~118,960 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 725 nodes · 1948 edges · 31 communities (29 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 28 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `b09ec2a0`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- bench.mjs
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
- executeSingleRun
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- experiments.js
- runner.mjs
- public/app.js
- arena.mjs
- createExperimentRunner
- parseJsonSafe
- Token Lab Design System
- runner.test.mjs
- openExpModal
- renderSessionRows
- experimentsView

## God Nodes (most connected - your core abstractions)
1. `esc()` - 40 edges
2. `createApp()` - 34 edges
3. `executeSingleRun()` - 32 edges
4. `renderRunDrawer()` - 28 edges
5. `renderSelectedExperiment()` - 25 edges
6. `projectName()` - 22 edges
7. `render()` - 22 edges
8. `createExperimentRunner()` - 22 edges
9. `usd()` - 21 edges
10. `overviewView()` - 20 edges

## Surprising Connections (you probably didn't know these)
- `refresh()` --calls--> `loadCursorSessions()`  [EXTRACTED]
  server.mjs → collector.mjs
- `createApp()` --calls--> `previewSession()`  [EXTRACTED]
  server.mjs → collector.mjs
- `createApp()` --calls--> `readSessionAttachment()`  [EXTRACTED]
  server.mjs → collector.mjs
- `createApp()` --calls--> `fingerprint()`  [EXTRACTED]
  server.mjs → collector.mjs
- `createLiveTracker()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js

## Import Cycles
- None detected.

## Communities (31 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.07
Nodes (72): analyzeRunTrace(), assessArenaEligibility(), attributePromptCosts(), buildTimeSeries(), buildVerifyScriptOptions(), categorizeTool(), collectExperimentModels(), collectProjectOptions() (+64 more)

### Community 1 - "bench.mjs"
Cohesion: 0.15
Nodes (20): fmtDelta(), fmtDur(), openDb(), printSummary(), appendRepeatRound(), buildRunSchedule(), clampVerifyRetries(), cleanStringList() (+12 more)

### Community 2 - "Config A/B Testing for Instructions, Skills & MCP"
Cohesion: 0.06
Nodes (31): 01. Architecture & Module Map, 02. Discovery API & Backward-Compatible Variant Schema, 03. Execution Isolation & Rollback, 04. Activation Check, Tool Analytics & Upgraded Blind Judge, 05. UI Specification (A/B Modal, Comparison Table & Run X-Ray), 06. Verification & Test Matrix, A/B Setup Modal, Additive Database Columns (+23 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.13
Nodes (38): addTouched(), asText(), cleanText(), collect(), cursorBranch(), cursorProject(), EDIT_TOOLS, escapeRegex() (+30 more)

### Community 6 - "connectStream"
Cohesion: 0.14
Nodes (19): connectStream(), hotSwapCss(), isLivePeriod(), isLiveView(), load(), loadLiveRunSnapshot(), loadRunDetail(), mergeTraceEvents() (+11 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "esc"
Cohesion: 0.18
Nodes (32): animateKpis(), branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtTime(), highscoresView() (+24 more)

### Community 10 - "config-context.mjs"
Cohesion: 0.20
Nodes (18): classifyConfigPath(), discoverMcpServers(), execFileAsync, extractMcpMap(), getPersonalSkillRoots(), getRepoSkillRoots(), inferMcpType(), inspectConfigContext() (+10 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderRunDrawer"
Cohesion: 0.19
Nodes (22): calcTokPerSec(), captureDetailsPreScrolls(), extractFilesFromPatch(), fmtDeltaBadge(), fmtDur(), fmtSpeed(), liveAgentElapsedMs(), patchLiveRunRow() (+14 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.25
Nodes (7): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1

### Community 15 - "executeSingleRun"
Cohesion: 0.24
Nodes (15): computeFileOverlapPct(), buildTddPrompt(), buildVerifyRetryPrompt(), capTail(), captureRtkStats(), captureWorktreeDiff(), executeSingleRun(), createIsolatedReplayRepo() (+7 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.07
Nodes (62): deleteExperiment(), buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts() (+54 more)

### Community 19 - "experiments.js"
Cohesion: 0.10
Nodes (61): filterOptions(), loadExpRepoScripts(), updateArenaDraft(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo() (+53 more)

### Community 20 - "runner.mjs"
Cohesion: 0.11
Nodes (27): applyVariantHarness(), canonicalRepoPath(), captureLiveWorktreeDiff(), computeHarnessIgnoreSet(), copyDirIfExists(), copyIfExists(), filterPatchExcludeFiles(), getRepoPrefs() (+19 more)

### Community 21 - "public/app.js"
Cohesion: 0.07
Nodes (48): downsample(), AGENT_OPTIONS, alignProjectFilterToRepo(), bulkDeleteExperiments(), clearHudPrefix(), currentFilters(), draftVariants, expDrag (+40 more)

### Community 22 - "arena.mjs"
Cohesion: 0.16
Nodes (24): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+16 more)

### Community 23 - "createExperimentRunner"
Cohesion: 0.20
Nodes (13): createExperimentRunner(), close(), enqueue(), executeReferenceVerify(), getLiveRun(), listLiveRuns(), pump(), runExperiment() (+5 more)

### Community 24 - "parseJsonSafe"
Cohesion: 0.31
Nodes (13): buildBlindJudgePrompt(), capText(), clipBlock(), clipText(), createLiveTracker(), extractFilePathsFromArgs(), extractTelemetryFromLines(), formatArgsDetail() (+5 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "runner.test.mjs"
Cohesion: 0.12
Nodes (21): buildAgentInvocation(), clampJudgeScore(), capabilities(), judgeExperiment(), runArena(), detectCapabilities(), discoverClaudeMcpServerNames(), extractCliErrorFromStdout() (+13 more)

### Community 27 - "openExpModal"
Cohesion: 0.24
Nodes (14): agentOptions(), buildPresetVariants(), defaultAgent(), defaultSkillsObj(), knownModelList(), loadExpConfigContext(), makeEl(), makeSelect() (+6 more)

### Community 29 - "renderSessionRows"
Cohesion: 0.40
Nodes (6): modelOf(), fmtDate(), openEdit(), renderSessionRows(), sessionsView(), sortedFilteredSessions()

### Community 30 - "experimentsView"
Cohesion: 0.38
Nodes (7): experimentsView(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions(), statusPill(), syncExpDragDom(), visibleExperiments()

## Knowledge Gaps
- **163 isolated node(s):** `fields`, `EDIT_TOOLS`, `EXT_TO_IMAGE_MIME`, `SAFE_IMAGE_MIMES`, `NO_CACHE_PROVIDERS` (+158 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `analyzeRunTrace()` connect `analytics.js` to `renderRunDrawer`, `executeSingleRun`, `runner.mjs`, `public/app.js`, `parseJsonSafe`, `runner.test.mjs`?**
  _High betweenness centrality (0.037) - this node is a cross-community bridge._
- **Why does `createApp()` connect `scm.mjs` to `analytics.js`, `bench.mjs`, `collector.mjs`, `config-context.mjs`, `runner.mjs`, `createExperimentRunner`, `parseJsonSafe`, `runner.test.mjs`?**
  _High betweenness centrality (0.033) - this node is a cross-community bridge._
- **Why does `assessArenaEligibility()` connect `analytics.js` to `renderRunDrawer`, `experiments.js`, `runner.mjs`, `public/app.js`, `runner.test.mjs`?**
  _High betweenness centrality (0.032) - this node is a cross-community bridge._
- **What connects `fields`, `EDIT_TOOLS`, `EXT_TO_IMAGE_MIME` to the rest of the system?**
  _163 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.06903622693096377 - nodes in this community are weakly interconnected._
- **Should `bench.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.14761904761904762 - nodes in this community are weakly interconnected._
- **Should `Config A/B Testing for Instructions, Skills & MCP` be split into smaller, more focused modules?**
  _Cohesion score 0.0625 - nodes in this community are weakly interconnected._