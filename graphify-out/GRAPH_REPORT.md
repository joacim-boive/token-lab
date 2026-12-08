# Graph Report - token-lab  (2026-12-08)

## Corpus Check
- 16 files · ~38,412 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 313 nodes · 781 edges · 17 communities (15 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 11 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `ee3398fb`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- runner.mjs
- app.js
- scripts
- Experiments Runner & A/B Comparison Design
- server.mjs
- renderSelectedExperiment
- plugins
- renderComboList
- render
- esc
- .oxfmtrc.json
- renderSessionRows
- Token Lab — v0.1
- copilot-instructions.md
- renderDrawer
- doctor.config.json

## God Nodes (most connected - your core abstractions)
1. `esc()` - 32 edges
2. `createApp()` - 22 edges
3. `overviewView()` - 20 edges
4. `renderDrawer()` - 19 edges
5. `render()` - 17 edges
6. `executeSingleRun()` - 17 edges
7. `projectName()` - 16 edges
8. `compact()` - 16 edges
9. `usd()` - 16 edges
10. `sumEvents()` - 15 edges

## Surprising Connections (you probably didn't know these)
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `sumEvents()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `createApp()` --calls--> `createExperimentRunner()`  [EXTRACTED]
  server.mjs → runner.mjs

## Import Cycles
- None detected.

## Communities (17 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.14
Nodes (37): attributePromptCosts(), buildTimeSeries(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession(), computeBreakdowns(), computeExperimentSummary(), computeHeatmaps() (+29 more)

### Community 1 - "runner.mjs"
Cohesion: 0.08
Nodes (50): fmtDelta(), fmtDur(), openDb(), printSummary(), applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt(), capTail() (+42 more)

### Community 2 - "app.js"
Cohesion: 0.09
Nodes (29): downsample(), buildPresetVariants(), COMBO_CFG, comboState, defaultAgent(), draftVariants, expState, freshEvents (+21 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "server.mjs"
Cohesion: 0.10
Nodes (36): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+28 more)

### Community 6 - "renderSelectedExperiment"
Cohesion: 0.29
Nodes (12): experimentsView(), fmt(), fmtDeltaBadge(), fmtDur(), loadRunDetail(), renderDiffHtml(), renderExperimentScatter(), renderManualCohortsSection() (+4 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "renderComboList"
Cohesion: 0.50
Nodes (5): closeAllCombos(), closeCombo(), comboEntries(), openCombo(), renderComboList()

### Community 9 - "render"
Cohesion: 0.20
Nodes (16): animateKpis(), connectStream(), currentFilters(), isLivePeriod(), isLiveView(), load(), loadExperiments(), opts() (+8 more)

### Community 10 - "esc"
Cohesion: 0.29
Nodes (18): branchesView(), compact(), deltaBadge(), esc(), kpiCard(), overviewView(), registerHud(), renderBranchRows() (+10 more)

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
Cohesion: 0.43
Nodes (7): clearHudPrefix(), fmtTime(), loadSessionPreview(), renderDrawer(), renderPreviewHtml(), shortRel(), vscodeUrl()

## Knowledge Gaps
- **89 isolated node(s):** `fields`, `EDIT_TOOLS`, `RATE_RULES`, `DEFAULT_RATE`, `SEVERITY_RANK` (+84 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `createExperimentRunner()` connect `runner.mjs` to `server.mjs`?**
  _High betweenness centrality (0.027) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `analytics.js` to `runner.mjs`, `app.js`, `renderSelectedExperiment`?**
  _High betweenness centrality (0.025) - this node is a cross-community bridge._
- **Why does `createApp()` connect `server.mjs` to `analytics.js`, `runner.mjs`?**
  _High betweenness centrality (0.024) - this node is a cross-community bridge._
- **What connects `fields`, `EDIT_TOOLS`, `RATE_RULES` to the rest of the system?**
  _89 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.1417004048582996 - nodes in this community are weakly interconnected._
- **Should `runner.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.08484848484848485 - nodes in this community are weakly interconnected._
- **Should `app.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08817204301075268 - nodes in this community are weakly interconnected._