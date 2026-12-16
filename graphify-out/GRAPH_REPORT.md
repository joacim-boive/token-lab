# Graph Report - token-lab  (2026-12-16)

## Corpus Check
- 33 files · ~134,102 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 812 nodes · 2209 edges · 27 communities (25 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 30 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `802514d0`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- Config A/B Testing for Instructions, Skills & MCP
- scripts
- Experiments Runner & A/B Comparison Design
- server.mjs
- connectStream
- plugins
- PR/Branch Replay & Adversarial Arena Design
- esc
- .oxfmtrc.json
- renderSelectedExperiment
- Token Lab — v0.1
- copilot-instructions.md
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design
- scm.mjs
- combo.js
- public/app.js
- experiments.js
- runner.mjs
- Token Lab Design System
- projectName
- bench.mjs
- experimentsView
- render
- [0.1.0] - 2026-12-07 to 2026-12-14

## God Nodes (most connected - your core abstractions)
1. `esc()` - 39 edges
2. `createApp()` - 35 edges
3. `executeSingleRun()` - 34 edges
4. `renderSelectedExperiment()` - 31 edges
5. `renderRunDrawer()` - 27 edges
6. `render()` - 24 edges
7. `createExperimentRunner()` - 24 edges
8. `main()` - 23 edges
9. `projectName()` - 23 edges
10. `overviewView()` - 21 edges

## Surprising Connections (you probably didn't know these)
- `openDb()` --calls--> `initExperimentSchema()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `loadValidatedSpec()` --calls--> `normalizeExperimentSpec()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `loadValidatedSpec()` --calls--> `resolveBaseCommit()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `loadValidatedSpec()` --calls--> `inspectTarget()`  [EXTRACTED]
  bench.mjs → scm.mjs

## Import Cycles
- None detected.

## Communities (27 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.07
Nodes (61): analyzeRunTrace(), attributePromptCosts(), buildTimeSeries(), categorizeTool(), collectExperimentModels(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession() (+53 more)

### Community 2 - "Config A/B Testing for Instructions, Skills & MCP"
Cohesion: 0.06
Nodes (31): 01. Architecture & Module Map, 02. Discovery API & Backward-Compatible Variant Schema, 03. Execution Isolation & Rollback, 04. Activation Check, Tool Analytics & Upgraded Blind Judge, 05. UI Specification (A/B Modal, Comparison Table & Run X-Ray), 06. Verification & Test Matrix, A/B Setup Modal, Additive Database Columns (+23 more)

### Community 3 - "scripts"
Cohesion: 0.08
Nodes (24): oxfmt, oxlint, bin, token-lab, devDependencies, oxfmt, oxlint, react-doctor (+16 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "server.mjs"
Cohesion: 0.10
Nodes (42): addTouched(), asText(), cleanText(), collect(), cursorBranch(), cursorProject(), EDIT_TOOLS, escapeRegex() (+34 more)

### Community 6 - "connectStream"
Cohesion: 0.15
Nodes (17): connectStream(), hotSwapCss(), isLivePeriod(), isLiveView(), load(), loadLiveRunSnapshot(), mergeTraceEvents(), opts() (+9 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "esc"
Cohesion: 0.16
Nodes (36): sessionDrawerSignature(), animateKpis(), branchesView(), compact(), deltaBadge(), esc(), fmt(), fmtCredits() (+28 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSelectedExperiment"
Cohesion: 0.16
Nodes (27): calcTokPerSec(), captureDetailsPreScrolls(), detailsOpenAttr(), extractFilesFromPatch(), findRunSummaryById(), fmtDeltaBadge(), fmtDur(), fmtSpeed() (+19 more)

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.12
Nodes (15): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Run experiments from any repository, Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1 (+7 more)

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

### Community 18 - "scm.mjs"
Cohesion: 0.09
Nodes (55): buildRunCmd(), buildSuggestedPrompt(), capText(), classifyScript(), detectDefaultBranch(), detectPackageManager(), detectRepoScripts(), detectScm() (+47 more)

### Community 19 - "combo.js"
Cohesion: 0.14
Nodes (46): buildVerifyScriptOptions(), filterOptions(), loadExpRepoScripts(), bindComboGlobalEvents(), buildComboEntries(), closeAllCombos(), closeCombo(), createCombo() (+38 more)

### Community 21 - "public/app.js"
Cohesion: 0.07
Nodes (47): downsample(), modelsForAgent(), activeScatterHighlight, AGENT_OPTIONS, agentOptions(), buildPresetVariants(), defaultAgent(), defaultSkillsObj() (+39 more)

### Community 22 - "experiments.js"
Cohesion: 0.09
Nodes (50): blindCandidates(), buildJudgePrompt(), buildRebuttalPrompt(), buildRound1Prompt(), buildSpecSynthesisPrompt(), callWithJsonRetry(), capTail(), capText() (+42 more)

### Community 24 - "runner.mjs"
Cohesion: 0.05
Nodes (119): extractNdjsonAssistantCandidate(), computeFileOverlapPct(), eventCost(), appendRepeatRound(), applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt(), buildRunSchedule() (+111 more)

### Community 25 - "Token Lab Design System"
Cohesion: 0.13
Nodes (14): 1. Visual Direction & Principles, 2. Color Tokens, 3. Typography, 4. Surfaces, Borders & Elevation, 5. Buttons & Interactive Controls, 6. Badges, Pills & Status Indicators, 7. Icons & Symbols Policy, 8. Layout & Responsiveness (+6 more)

### Community 26 - "projectName"
Cohesion: 0.27
Nodes (10): compareNullable(), compareText(), computeInsights(), computeManualCohorts(), computeRecentFeed(), median(), modelOf(), projectName() (+2 more)

### Community 27 - "bench.mjs"
Cohesion: 0.07
Nodes (50): buildPlan(), clipText(), createDraft(), executeExperiment(), fmtDelta(), fmtDur(), formatRunDebug(), json (+42 more)

### Community 30 - "experimentsView"
Cohesion: 0.21
Nodes (12): collectProjectOptions(), filterExperimentsByProject(), sameProjectPath(), stripTrailingSlashes(), experimentsView(), renderCapsPills(), renderExpBulkBar(), renderExpTopActions() (+4 more)

### Community 31 - "render"
Cohesion: 0.15
Nodes (18): alignProjectFilterToRepo(), bulkDeleteExperiments(), captureDetailsState(), clearHudPrefix(), currentFilters(), finishExpDrag(), hideHud(), loadExperiments() (+10 more)

### Community 32 - "[0.1.0] - 2026-12-07 to 2026-12-14"
Cohesion: 0.15
Nodes (12): [0.1.0] - 2026-12-07 to 2026-12-14, [0.2.0] - 2026-12-14, 2026-12-07, 2026-12-08, 2026-12-09, 2026-12-10, 2026-12-11, 2026-12-14 (+4 more)

## Knowledge Gaps
- **182 isolated node(s):** `1. Visual Direction & Principles`, `Translucent Surface Patterns`, `Type Scale`, `Radius Scale`, `Focus & Disabled States` (+177 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `analyzeRunTrace()` connect `analytics.js` to `runner.mjs`, `renderSelectedExperiment`, `public/app.js`?**
  _High betweenness centrality (0.032) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `experiments.js` to `analytics.js`, `renderSelectedExperiment`, `public/app.js`, `projectName`, `bench.mjs`, `experimentsView`?**
  _High betweenness centrality (0.030) - this node is a cross-community bridge._
- **Why does `assessArenaEligibility()` connect `experiments.js` to `analytics.js`, `runner.mjs`, `renderSelectedExperiment`, `public/app.js`?**
  _High betweenness centrality (0.029) - this node is a cross-community bridge._
- **What connects `1. Visual Direction & Principles`, `Translucent Surface Patterns`, `Type Scale` to the rest of the system?**
  _182 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.0703962703962704 - nodes in this community are weakly interconnected._
- **Should `Config A/B Testing for Instructions, Skills & MCP` be split into smaller, more focused modules?**
  _Cohesion score 0.0625 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.08 - nodes in this community are weakly interconnected._