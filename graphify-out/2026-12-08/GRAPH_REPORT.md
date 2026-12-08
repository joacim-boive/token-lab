# Graph Report - token-lab  (2026-12-08)

## Corpus Check
- 16 files · ~37,578 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 312 nodes · 778 edges · 17 communities (15 shown, 2 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 11 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `ffcdc078`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- analytics.js
- runner.mjs
- app.js
- scripts
- Experiments Runner & A/B Comparison Design
- collector.mjs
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

## Communities (17 total, 2 thin omitted)

### Community 0 - "analytics.js"
Cohesion: 0.15
Nodes (36): attributePromptCosts(), buildTimeSeries(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession(), computeBreakdowns(), computeExperimentSummary(), computeHeatmaps() (+28 more)

### Community 1 - "runner.mjs"
Cohesion: 0.07
Nodes (67): fmtDelta(), fmtDur(), openDb(), printSummary(), appendRepeatRound(), applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt() (+59 more)

### Community 2 - "app.js"
Cohesion: 0.09
Nodes (29): downsample(), stripTrailingSlashes(), buildPresetVariants(), COMBO_CFG, comboState, defaultAgent(), draftVariants, expState (+21 more)

### Community 3 - "scripts"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Experiments Runner & A/B Comparison Design"
Cohesion: 0.11
Nodes (18): API, SSE & UI Design, Chosen Architecture: Native Embedded Runner, CLI Adapters & Anti-Leak Configuration, CLI Usage (`bench.mjs`), Current Constraints & Gaps, Data Model (SQLite), Execution Lifecycle, Metrics & Quality Pipeline, Experiments Runner & A/B Comparison Design (+10 more)

### Community 5 - "collector.mjs"
Cohesion: 0.22
Nodes (18): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+10 more)

### Community 6 - "renderSelectedExperiment"
Cohesion: 0.29
Nodes (12): experimentsView(), fmt(), fmtDeltaBadge(), fmtDur(), loadRunDetail(), renderDiffHtml(), renderExperimentScatter(), renderManualCohortsSection() (+4 more)

### Community 7 - "plugins"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "renderComboList"
Cohesion: 0.32
Nodes (8): closeAllCombos(), closeCombo(), comboEntries(), openCombo(), opts(), renderComboList(), selectComboValue(), syncComboTrigger()

### Community 9 - "render"
Cohesion: 0.17
Nodes (16): animateKpis(), clearHudPrefix(), connectStream(), currentFilters(), hideHud(), isLiveView(), isToday(), load() (+8 more)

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
Cohesion: 0.70
Nodes (5): fmtTime(), loadSessionPreview(), renderDrawer(), renderPreviewHtml(), vscodeUrl()

## Knowledge Gaps
- **89 isolated node(s):** `graphify`, `$schema`, `printWidth`, `tabWidth`, `useTabs` (+84 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **2 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `computeExperimentSummary()` connect `analytics.js` to `runner.mjs`, `app.js`, `renderSelectedExperiment`?**
  _High betweenness centrality (0.025) - this node is a cross-community bridge._
- **Why does `createApp()` connect `runner.mjs` to `analytics.js`, `collector.mjs`?**
  _High betweenness centrality (0.024) - this node is a cross-community bridge._
- **What connects `graphify`, `$schema`, `printWidth` to the rest of the system?**
  _89 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `analytics.js` be split into smaller, more focused modules?**
  _Cohesion score 0.1465149359886202 - nodes in this community are weakly interconnected._
- **Should `runner.mjs` be split into smaller, more focused modules?**
  _Cohesion score 0.06793206793206794 - nodes in this community are weakly interconnected._
- **Should `app.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08817204301075268 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.08695652173913043 - nodes in this community are weakly interconnected._