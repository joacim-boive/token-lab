# Graph Report - token-lab  (2026-12-08)

## Corpus Check
- cluster-only mode — file stats not available

## Summary
- 270 nodes · 724 edges · 17 communities (16 shown, 1 thin omitted)
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 11 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `7440c437`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- Community 0
- Community 1
- Community 2
- Community 3
- Community 4
- Community 5
- Community 6
- Community 7
- Community 8
- Community 9
- Community 10
- Community 11
- Community 12
- Community 13
- Community 14
- Community 15
- Community 16

## God Nodes (most connected - your core abstractions)
1. `esc()` - 32 edges
2. `createApp()` - 22 edges
3. `overviewView()` - 20 edges
4. `renderDrawer()` - 19 edges
5. `executeSingleRun()` - 17 edges
6. `projectName()` - 16 edges
7. `compact()` - 16 edges
8. `usd()` - 16 edges
9. `sumEvents()` - 15 edges
10. `renderSelectedExperiment()` - 15 edges

## Surprising Connections (you probably didn't know these)
- `printSummary()` --calls--> `computeExperimentSummary()`  [EXTRACTED]
  bench.mjs → public/analytics.js
- `extractTelemetryFromLines()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `eventCost()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `readUsageFallback()` --calls--> `sumEvents()`  [EXTRACTED]
  runner.mjs → public/analytics.js
- `createApp()` --calls--> `listExperiments()`  [EXTRACTED]
  server.mjs → runner.mjs

## Import Cycles
- None detected.

## Communities (17 total, 1 thin omitted)

### Community 0 - "Community 0"
Cohesion: 0.15
Nodes (35): attributePromptCosts(), buildTimeSeries(), COMPLETED_RUN_STATUSES, computeBranchCosts(), computeBranchTotalForSession(), computeBreakdowns(), computeExperimentSummary(), computeHeatmaps() (+27 more)

### Community 1 - "Community 1"
Cohesion: 0.13
Nodes (35): applyVariantHarness(), buildAgentInvocation(), buildBlindJudgePrompt(), capTail(), capText(), captureRtkStats(), captureWorktreeDiff(), clampJudgeScore() (+27 more)

### Community 2 - "Community 2"
Cohesion: 0.11
Nodes (25): stripTrailingSlashes(), connectStream(), draftVariants, expState, freshEvents, hudStore, isLiveView(), isToday() (+17 more)

### Community 3 - "Community 3"
Cohesion: 0.09
Nodes (22): oxfmt, oxlint, devDependencies, oxfmt, oxlint, react-doctor, engines, node (+14 more)

### Community 4 - "Community 4"
Cohesion: 0.18
Nodes (17): appendRepeatRound(), buildRunSchedule(), createExperimentRecord(), deleteExperiment(), getExperiment(), getExperimentRun(), normalizeExperimentSpec(), rateExperimentRun() (+9 more)

### Community 5 - "Community 5"
Cohesion: 0.21
Nodes (19): addTouched(), cleanText(), collect(), EDIT_TOOLS, fields, fingerprint(), num(), parseCodex() (+11 more)

### Community 6 - "Community 6"
Cohesion: 0.23
Nodes (16): deltaBadge(), esc(), experimentsView(), fmtDeltaBadge(), fmtDur(), kpiCard(), loadRunDetail(), renderCapsPills() (+8 more)

### Community 7 - "Community 7"
Cohesion: 0.13
Nodes (14): categories, correctness, suspicious, env, es2024, node, overrides, plugins (+6 more)

### Community 8 - "Community 8"
Cohesion: 0.24
Nodes (9): createExperimentRunner(), enqueue(), judgeExperiment(), pump(), runExperiment(), detectCapabilities(), hydrateRunFull(), probeBinary() (+1 more)

### Community 9 - "Community 9"
Cohesion: 0.27
Nodes (11): animateKpis(), branchesView(), clearHudPrefix(), currentFilters(), fmt(), hideHud(), render(), renderBranchRows() (+3 more)

### Community 10 - "Community 10"
Cohesion: 0.44
Nodes (11): compact(), overviewView(), registerHud(), renderConsumersPanel(), renderExperimentScatter(), renderHeatmapPanel(), renderTelemetryBar(), renderTimeSeriesChart() (+3 more)

### Community 11 - "Community 11"
Cohesion: 0.20
Nodes (9): ignorePatterns, printWidth, $schema, semi, singleQuote, tabWidth, trailingComma, useTabs (+1 more)

### Community 12 - "Community 12"
Cohesion: 0.25
Nodes (9): downsample(), modelOf(), fmtDate(), openEdit(), renderSessionRows(), rowSparkSvg(), sessionsView(), sortedFilteredSessions() (+1 more)

### Community 13 - "Community 13"
Cohesion: 0.53
Nodes (5): fmtDelta(), fmtDur(), openDb(), printSummary(), initExperimentSchema()

### Community 14 - "Community 14"
Cohesion: 0.47
Nodes (6): buildPresetVariants(), defaultAgent(), makeEl(), makeSelect(), openExpModal(), renderDraftVariants()

### Community 15 - "Community 15"
Cohesion: 0.70
Nodes (5): fmtTime(), loadSessionPreview(), renderDrawer(), renderPreviewHtml(), vscodeUrl()

## Knowledge Gaps
- **63 isolated node(s):** `COMPLETED_RUN_STATUSES`, `DEFAULT_RATE`, `RATE_RULES`, `SEVERITY_RANK`, `JUDGE_JSON_SCHEMA` (+58 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **1 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `createExperimentRunner()` connect `Community 8` to `Community 1`, `Community 4`, `Community 13`?**
  _High betweenness centrality (0.035) - this node is a cross-community bridge._
- **Why does `computeExperimentSummary()` connect `Community 0` to `Community 2`, `Community 13`, `Community 6`?**
  _High betweenness centrality (0.031) - this node is a cross-community bridge._
- **Why does `createApp()` connect `Community 4` to `Community 0`, `Community 1`, `Community 5`, `Community 8`, `Community 13`?**
  _High betweenness centrality (0.030) - this node is a cross-community bridge._
- **What connects `COMPLETED_RUN_STATUSES`, `DEFAULT_RATE`, `RATE_RULES` to the rest of the system?**
  _63 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `Community 1` be split into smaller, more focused modules?**
  _Cohesion score 0.1253968253968254 - nodes in this community are weakly interconnected._
- **Should `Community 2` be split into smaller, more focused modules?**
  _Cohesion score 0.1111111111111111 - nodes in this community are weakly interconnected._
- **Should `Community 3` be split into smaller, more focused modules?**
  _Cohesion score 0.08695652173913043 - nodes in this community are weakly interconnected._