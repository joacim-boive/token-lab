# Changelog

All notable changes to Token Lab are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Agent-driven benchmarks**: Added the `token-lab` CLI entry point and portable skill, JSON discovery and comparison results, a schema with examples, dry-run validation, progress checks and cross-process cancellation.

## [0.2.0] - 2026-12-14

### Added

- **Freehand harness & telemetry support**: Added `parseFreehand` and `walkFreehand` in `collector.mjs` to ingest Freehand session journals (`model_call` events, metadata, and previews), plus `freehand` CLI detection, `parseFreehandModels`, `prepareIsolatedFreehandHome`, and stream/telemetry normalization in `runner.mjs` and `server.mjs`.
- **Cross-harness & same-model presets**: Added "Same Model · Harnesses" and "Harnesses × Models" experiment and replay presets in `public/index.html`, `public/experiments.js`, and `public/app.js`.
- **CLI & test coverage**: Updated `bench.mjs caps` to include `freehand` and expanded `test/collector.test.mjs`, `test/runner.test.mjs`, `test/analytics.test.mjs`, and `test/listen.test.mjs`.

## [0.1.0] - 2026-12-07 to 2026-12-14

Historic updates prior to the `0.2.0` version bump, grouped by date.

### 2026-12-14

- **Session drawer stability**: Added `sessionDrawerSignature` and session management enhancements across `collector.mjs`, `server.mjs`, `public/analytics.js`, `public/app.js`, `public/index.html`, and `public/style.css`, with unit tests (`b09ec2a`).

### 2026-12-11

- **Config & skill A/B testing**: Added `config-context.mjs` and `2026-12-11-config-ab-testing-design.md` for working-tree config/skill overlays, rollback, MCP isolation, and output-only Blind Judge (`4463bb5`).
- **Runner data isolation**: Isolated `TOKEN_LAB_DATA` in experiment runner subprocesses (`5ed622b`, `8159b35`).
- **Highscores tab**: Added Highscores tab with experiment filtering, model/config aggregation, and scoring (`8c7429a`).
- **Codebase refactoring**: Improved readability and modularity across `arena.mjs`, `scm.mjs`, `runner.mjs`, `public/experiments.js`, and tests (`22fcce9`).

### 2026-12-10

- **PR replay & adversarial arena**: Added `arena.mjs`, `scm.mjs`, `public/experiments.js`, `public/combo.js`, `DESIGN.md`, and design docs for PR replay, adversarial blind judging, and parallel agent execution with live X-Ray (`8b4c956`, `30b37e0`, `a87774d`).
- **Dev live-reload**: Added `bootId` on SSE `ready` events and public asset file watching with `reload` events in `server.mjs` (`4e28c81`).

### 2026-12-09

- **Cursor integration**: Added Cursor composer snapshot collection and branch detection in `collector.mjs` and `server.mjs`, plus `listenOnFreePort` tests (`9124db5`).

### 2026-12-08

- **Experiment runner & CLI**: Added `runner.mjs` and `bench.mjs` for controlled A/B experiments, SQLite storage, and capability detection (`ffcdc07`).
- **Live 1h period & analytics**: Added `live1h` rolling 1-minute bucket period, time-series chart enhancements, `oxlint`/`oxfmt` tooling, and expanded analytics/collector tests (`2d09f76`, `7440c43`, `ee3398f`).

### 2026-12-07

- **Initial public release**: Core Token Lab collector, HTTP/SSE server, and web dashboard (`2a6b0e2`).
