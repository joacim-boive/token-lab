# Graph Report - token-lab  (2026-12-10)

## Corpus Check
- 27 files · ~64,714 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 351 nodes · 829 edges · 18 communities (16 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 11 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `30b37e04`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- runner.mjs
- app.js
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
- esc
- plugins
- PR/Branch Replay & Adversarial Arena Design
- render
- overviewView
- .oxfmtrc.json
- renderSessionRows
- Token Lab — v0.1
- copilot-instructions.md
- renderDrawer
- doctor.config.json
- Parallel Agent Execution & Live Agent X-Ray Design

## God Nodes (most connected - your core abstractions)
1. `esc()` - 32 edges
2. `createApp()` - 22 edges
3. `overviewView()` - 20 edges
4. `renderDrawer()` - 19 edges
5. `executeSingleRun()` - 17 edges
6. `render()` - 17 edges
7. `projectName()` - 16 edges
8. `compact()` - 16 edges
9. `usd()` - 16 edges
10. `sumEvents()` - 15 edges

## Surprising Connections (you probably didn't know these)
- `openDb()` --calls--> `initExperimentSchema()`  [EXTRACTED]
  bench.mjs → runner.mjs
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `sumEvents()`  [EXTRACTED]
  runner.mjs → public/analytics.js

## Import Cycles
- None detected.

## Communities (18 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.14
Nodes (39): attributePromptCosts(), buildTimeSeries(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession(), computeBreakdowns(), computeExperimentSummary(), computeHeatmaps() (+31 more)

### Community 1 - "runner.mjs"
Cohesion: 0.07
Nodes (67): fmtDelta(), fmtDur(), openDb(), printSummary(), appendRepeatRound(), applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt() (+59 more)

### Community 2 - "app.js"
Cohesion: 0.08
Nodes (30): downsample(), stripTrailingSlashes(), buildPresetVariants(), COMBO_CFG, comboState, defaultAgent(), draftVariants, expState (+22 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.21
Nodes (19): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+11 more)

### Community 6 - "esc"
Cohesion: 0.25
Nodes (15): deltaBadge(), esc(), experimentsView(), fmtDeltaBadge(), fmtDur(), kpiCard(), renderCapsPills(), renderDiffHtml() (+7 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "PR/Branch Replay & Adversarial Arena Design"
Cohesion: 0.13
Nodes (14): Architecture Overview, Automated Tests (`node --test`), Contestant Flow, Data Model Extensions (SQLite), Error Handling & Security, Goal, Metrics Collected, PR/Branch Replay & Adversarial Arena Design (+6 more)

### Community 9 - "render"
Cohesion: 0.13
Nodes (23): animateKpis(), clearHudPrefix(), closeAllCombos(), closeCombo(), comboEntries(), connectStream(), currentFilters(), hotSwapCss() (+15 more)

### Community 10 - "overviewView"
Cohesion: 0.33
Nodes (15): branchesView(), compact(), fmt(), overviewView(), registerHud(), renderBranchRows(), renderConsumersPanel(), renderExperimentScatter() (+7 more)

### Community 11 - ".oxfmtrc.json"
Cohesion: 0.18
Nodes (10): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+2 more)

### Community 12 - "renderSessionRows"
Cohesion: 0.40
Nodes (6): modelOf(), fmtDate(), openEdit(), renderSessionRows(), sessionsView(), sortedFilteredSessions()

### Community 13 - "Token Lab — v0.1"
Cohesion: 0.25
Nodes (7): Automated A/B Experiments (`Experiments` tab & `bench.mjs`), First benchmark (manual session tagging), Scope, Start on macOS, Tests & checks, Token accounting, Token Lab — v0.1

### Community 15 - "renderDrawer"
Cohesion: 0.53
Nodes (6): fmtTime(), loadRunDetail(), loadSessionPreview(), renderDrawer(), renderPreviewHtml(), vscodeUrl()

### Community 17 - "Parallel Agent Execution & Live Agent X-Ray Design"
Cohesion: 0.12
Nodes (16): Architecture Overview, Cancellation, Timeouts & Schema, Concurrency Model, Error Handling & Testing, Goal, In-Memory Live Registry & SSE, Live Multi-Agent Strip, Non-Destructive Live Diff (`GET /api/experiments/runs/:id/live`) (+8 more)

## Knowledge Gaps
- **113 isolated node(s):** `Goal`, `Problem & Motivation`, `Architecture Overview`, `Concurrency Model`, `Synchronization Mutexes` (+108 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `computeExperimentSummary()` connect `analytics.js` to `runner.mjs`, `app.js`, `esc`?**
  _High betweenness centrality (0.020) - this node is a cross-community bridge._
- **Why does `createApp()` connect `runner.mjs` to `analytics.js`, `collector.mjs`?**
  _High betweenness centrality (0.019) - this node is a cross-community bridge._
- **What connects `Goal`, `Problem & Motivation`, `Architecture Overview` to the rest of the system?**
  _113 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.14268292682926828 - nodes in this community are weakly interconnected._
- **Should `runner.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.06518987341772152 - nodes in this community are weakly interconnected._
- **Should `app.js` be split into smaller, more focused modules?**
  _Cohesion score 0.0846774193548387 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.08695652173913043 - nodes in this community are weakly interconnected._