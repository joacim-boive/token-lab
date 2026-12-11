# Config A/B Testing for Instructions, Skills & MCP

**Date:** 2026-12-11
**Status:** Approved v1 (Approach A · Local-First)
**Interactive companion:** [2026-12-11-config-ab-testing-design.html](./2026-12-11-config-ab-testing-design.html)

## Goal

Verify whether editing `AGENTS.md`, adding a skill, or enabling an MCP server actually improves output quality, speed, and tool-call efficiency — using 1-click dirty-config detection, native Copilot CLI isolation, deterministic trace analytics, and blind judging.

| Dimension       | v1 Scope               |
| --------------- | ---------------------- |
| Trigger Flow    | Local edits vs `HEAD`  |
| Artifacts (v1)  | Rules · Skills · MCP   |
| Surface & CLI   | A/B Modal · Copilot    |
| Schema Overhead | 0 new tables · +2 cols |

---

## 01. Architecture & Module Map

Zero new runtime dependencies. Changes span six focused areas:

| File(s)                                                                                                                                    | Role   | Summary                                                                                                                  | Connects To                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `config-context.mjs` _(new)_                                                                                                               | `NEW`  | Dirty repo config scanner, `SKILL.md` frontmatter reader, redacted MCP inventory, and repeat snapshotter.                | `server.mjs`, `runner.mjs`, tests                         |
| [runner.mjs](../../runner.mjs) _(edit)_                                                                                                    | `CORE` | Variant normalization, Copilot isolation, worktree overlay/rollback, `final_response` capture, upgraded Blind Judge.     | `config-context.mjs`, `server.mjs`, `analytics.js`, tests |
| [server.mjs](../../server.mjs) _(edit)_                                                                                                    | `API`  | Exposes `GET /api/experiments/config-context` and returns `final_response` & `config_snapshot` on run details.           | `config-context.mjs`, `runner.mjs`, UI                    |
| [analytics.js](../../public/analytics.js) _(edit)_                                                                                         | `EVAL` | Deterministic `analyzeRunTrace()`, skill/MCP activation checks, summary deltas, and Highscore key separation.            | `runner.mjs`, UI, tests                                   |
| [index.html](../../public/index.html), [app.js](../../public/app.js), [style.css](../../public/style.css) _(edit)_                         | `UI`   | Smart Dirty-Config Banner, Skill & MCP presets, collapsible Config details picker, Activation pills, X-Ray Response tab. | `server.mjs`, `analytics.js`                              |
| `test/config-context.test.mjs` _(new)_, [runner.test.mjs](../../test/runner.test.mjs), [analytics.test.mjs](../../test/analytics.test.mjs) | `TEST` | Pure `node:test` coverage for discovery, secret redaction, isolation, rollback, trace analytics, and blind judge.        | `config-context.mjs`, `runner.mjs`, `analytics.js`        |

### Key Responsibilities & Invariants

- **`config-context.mjs`**
  - Exports `inspectConfigContext(repo, opts)` using `git status --porcelain -uall` scoped to instruction, skill, and MCP paths.
  - Scans repo (`.github/skills`, `.agents/skills`, `.claude/skills`) and personal (`~/.copilot/skills`, `~/.agents/skills`, `~/.claude/skills`) dirs for `*/SKILL.md`.
  - Parses MCP server names from `~/.copilot/mcp-config.json`, `.mcp.json`, and `.vscode/mcp.json` — strips `env`, tokens, and headers before returning.
  - Exports `snapshotWorkingTreeConfig(repo, dirtyFiles)` so repeat runs reuse identical bytes even if the user keeps editing.
- **[runner.mjs](../../runner.mjs)**
  - Extends `normalizeExperimentSpec()` with `instructions: "working-tree"`, `includePersonalInstructions`, `skills`, and `mcp: "select"` + `mcpServers`.
  - Adds additive columns `final_response` and `config_snapshot_json` via `PRAGMA table_info` migration.
  - Upgrades `prepareIsolatedCopilotHome()` with `trustedFolders`, `disableAllHooks`, `ignoredSkillsLocations`, staged `skillDirectories`, `disabledSkills`, and filtered `mcp-config.json`.
  - Generalizes `applyVariantHarness()` + `restoreHarnessFiles()` to overlay and strip dirty config files cleanly before diff & verify.
  - Tags `skillName` / `mcpServer` in `parseAgentStreamLine()` and upgrades `buildBlindJudgePrompt()` for output-only prompts + neutral tool telemetry.
- **[server.mjs](../../server.mjs)**
  - Adds `GET /api/experiments/config-context?repo=<path>&baseRef=HEAD` calling `inspectConfigContext()`.
  - Returns `400` if `repo` is missing or not a valid git repository.
  - Includes `final_response` and parsed `config_snapshot` in `GET /api/experiments/runs/:id`.
- **[analytics.js](../../public/analytics.js)**
  - Pure `analyzeRunTrace(trace, variantConfig)` computes `errorCount`, `errorRatePct`, `duplicateCalls`, category counts, `firstEditMs`, and activation statuses.
  - Extends `computeExperimentSummary()` with `medianToolErrors`, `medianDuplicateCalls`, `medianFirstEditMs`, and baseline deltas.
  - Updates `buildHighscoreKey()` to include instruction mode, sorted skill allowlist, and MCP allowlist so config runs never collide with clean baselines.
- **UI ([index.html](../../public/index.html), [app.js](../../public/app.js), [style.css](../../public/style.css))**
  - A/B modal fetches `/api/experiments/config-context` on repo change and renders the 1-click **Test local edits vs HEAD** banner only when dirty config exists.
  - Adds **Skill Off vs On** and upgraded **MCP Off vs Selected** presets.
  - Keeps variant cards compact with a collapsible **Config details** drawer (auto-opened only for `select` or `custom` modes).
  - Comparison table displays activation pills + tool-efficiency sub-lines; X-Ray drawer adds **Response** tab (default when `diff=0`) + Tool Analytics strip.
- **Tests**
  - New `test/config-context.test.mjs` validates temp git repo dirty states, frontmatter parsing, and MCP secret stripping.
  - [runner.test.mjs](../../test/runner.test.mjs) validates repeat snapshot stability, pure-diff rollback, isolated `COPILOT_HOME` files, and output-only Blind Judge.
  - [analytics.test.mjs](../../test/analytics.test.mjs) validates tool-call metrics, activation vs non-trigger detection, and Highscore key isolation.

---

## 02. Discovery API & Backward-Compatible Variant Schema

### Endpoint

`GET /api/experiments/config-context?repo=<path>&baseRef=HEAD`

### Additive Database Columns

No new tables are created; two nullable columns are added to `experiment_runs`:

- `experiment_runs.final_response TEXT`
- `experiment_runs.config_snapshot_json TEXT`

### Scenario A — Dirty `AGENTS.md` + Skill (`2 dirty config files`)

Dirty files trigger the 1-click **Test local edits vs HEAD** banner in the A/B modal. Original bytes are snapshotted once before repeat runs start.

**API response:**

```json
{
  "repo": "/Users/dev/repos/my-app",
  "baseRef": "HEAD",
  "dirtyFiles": [
    { "relPath": "AGENTS.md", "kind": "instruction", "status": "M" },
    {
      "relPath": ".github/skills/tdd-check/SKILL.md",
      "kind": "skill",
      "status": "?",
      "skillName": "tdd-check"
    }
  ],
  "skills": [
    {
      "name": "tdd-check",
      "source": "repo",
      "dir": ".github/skills/tdd-check",
      "description": "Run targeted unit tests before finishing edits",
      "dirty": true
    },
    {
      "name": "caveman",
      "source": "personal",
      "dir": "~/.agents/skills/caveman",
      "description": "Terse technical output style",
      "dirty": false
    }
  ],
  "mcpServers": [
    { "name": "context7", "source": "user", "type": "stdio" },
    { "name": "github-mcp-server", "source": "builtin", "type": "builtin" }
  ],
  "hasPersonalInstructions": true
}
```

**Extended variant payload (`variants_json`):**

```json
{
  "id": "v-2",
  "label": "Local edits (AGENTS.md + tdd-check)",
  "isBaseline": false,
  "agent": "copilot",
  "model": "claude-sonnet-4.5",
  "effort": "default",
  "rtk": "off",
  "instructions": "working-tree",
  "includePersonalInstructions": false,
  "skills": { "mode": "default", "enable": [], "disable": [], "useWorkingTree": true },
  "mcp": "off",
  "mcpServers": []
}
```

### Scenario B — Clean `HEAD` + Personal Skills (`3 personal/repo skills`)

When the repo working tree is clean, the dirty banner stays hidden. Users can still pick any repo or personal skill via **Skill Off vs On**.

**API response:**

```json
{
  "repo": "/Users/dev/repos/my-app",
  "baseRef": "HEAD",
  "dirtyFiles": [],
  "skills": [
    {
      "name": "caveman",
      "source": "personal",
      "dir": "~/.agents/skills/caveman",
      "description": "Ultra-terse responses",
      "dirty": false
    },
    {
      "name": "systematic-debugging",
      "source": "personal",
      "dir": "~/.agents/skills/systematic-debugging",
      "description": "Root-cause first bug workflow",
      "dirty": false
    },
    {
      "name": "repo-conventions",
      "source": "repo",
      "dir": ".github/skills/repo-conventions",
      "description": "API and error handling patterns",
      "dirty": false
    }
  ],
  "mcpServers": [
    { "name": "context7", "source": "user", "type": "stdio" },
    { "name": "github-mcp-server", "source": "builtin", "type": "builtin" }
  ],
  "hasPersonalInstructions": false
}
```

**Extended variant payload (`variants_json`):**

```json
{
  "id": "v-2",
  "label": "+ skill: systematic-debugging",
  "isBaseline": false,
  "agent": "copilot",
  "model": "claude-sonnet-4.5",
  "effort": "default",
  "rtk": "off",
  "instructions": "project",
  "includePersonalInstructions": false,
  "skills": {
    "mode": "select",
    "enable": ["systematic-debugging"],
    "disable": [],
    "useWorkingTree": false
  },
  "mcp": "off",
  "mcpServers": []
}
```

### Scenario C — User + Repo MCPs (Redacted)

**Security invariant:** `env` vars, `Authorization` headers, and tokens in `mcp-config.json` / `.mcp.json` are never returned by `/api/experiments/config-context`.

**API response:**

```json
{
  "repo": "/Users/dev/repos/my-app",
  "baseRef": "HEAD",
  "dirtyFiles": [{ "relPath": ".mcp.json", "kind": "mcp", "status": "M" }],
  "skills": [],
  "mcpServers": [
    { "name": "context7", "source": "user", "type": "stdio" },
    { "name": "sentry", "source": "user", "type": "http" },
    { "name": "postgres-local", "source": "repo", "type": "stdio" },
    { "name": "github-mcp-server", "source": "builtin", "type": "builtin" }
  ],
  "hasPersonalInstructions": false
}
```

**Extended variant payload (`variants_json`):**

```json
{
  "id": "v-2",
  "label": "+ mcp: context7",
  "isBaseline": false,
  "agent": "copilot",
  "model": "claude-sonnet-4.5",
  "effort": "default",
  "rtk": "off",
  "instructions": "project",
  "includePersonalInstructions": false,
  "skills": { "mode": "none", "enable": [], "disable": [], "useWorkingTree": false },
  "mcp": "select",
  "mcpServers": ["context7"]
}
```

---

## 03. Execution Isolation & Rollback

### Run Lifecycle Guarantees

| Step        | Phase              | Guarantee                                                                                                                                                                                                 |
| ----------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Step 01** | Snapshot Once      | Before queueing workers, dirty instruction/skill file bytes (and deletion markers) are snapshotted once in memory. Repeats `1..N` test identical bytes even if you keep editing in VS Code.               |
| **Step 02** | Overlay Worktree   | `applyVariantHarness()` records pre-overlay hashes in `wtDir`, writes snapshotted files, deletes removed config files, and stages allowlisted skills into `runTmp/skills/`.                               |
| **Step 03** | Isolated CLI       | Copilot launches with isolated `COPILOT_HOME/config.json` (`trustedFolders`, `ignoredSkillsLocations`, `skillDirectories`, `disableAllHooks`) and filtered `mcp-config.json`.                             |
| **Step 04** | Clean Rollback     | Right after CLI exits, `restoreHarnessFiles()` restores original `HEAD` bytes (or deletes injected files) whenever `curHash === postSetupHash` — preserving any edit the agent itself intentionally made. |
| **Step 05** | Pure Diff & Verify | `captureWorktreeDiff()` and `verify_cmd` run against the clean worktree. Live X-Ray diff uses the same exclusion set so overlays never pollute agent metrics.                                             |

### Isolation Rules by Variant Setting

| Setting      | Value                               | Behavior / CLI Flags / `COPILOT_HOME` Config                                                                                                                                          |
| ------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instructions | `project`                           | Uses `HEAD`-committed repo instructions; no overlay.                                                                                                                                  |
| Instructions | `working-tree`                      | Overlays snapshotted dirty instruction files into `<wtDir>/...` before run, rolls back after.                                                                                         |
| Instructions | `none`                              | Passes `--no-custom-instructions`.                                                                                                                                                    |
| Instructions | `custom`                            | Sets `COPILOT_CUSTOM_INSTRUCTIONS_DIRS=<runTmp>/custom-instructions`.                                                                                                                 |
| Instructions | `includePersonalInstructions: true` | Copies `~/.copilot/copilot-instructions.md` into `<COPILOT_HOME>/`.                                                                                                                   |
| Skills       | `none`                              | Adds personal (`~/.copilot/skills`, `~/.agents/skills`, `~/.claude/skills`) and repo (`<wtDir>/.github/skills`, `.agents/skills`, `.claude/skills`) dirs to `ignoredSkillsLocations`. |
| Skills       | `default`                           | Ignores personal skill locations only; repo skills remain active. Overlays dirty repo skills if `useWorkingTree: true`.                                                               |
| Skills       | `select`                            | Ignores both personal and repo skill locations, stages allowlisted `SKILL.md` folders into `<runTmp>/skills/<name>`, and sets `skillDirectories: ["<runTmp>/skills"]`.                |
| MCP          | `off`                               | No `mcp-config.json`; passes `--disable-builtin-mcps`.                                                                                                                                |
| MCP          | `default`                           | Uses user MCP servers and built-in MCPs.                                                                                                                                              |
| MCP          | `select`                            | Synthesizes filtered `mcp-config.json` containing only selected non-builtin servers; passes `--disable-builtin-mcps` unless `github-mcp-server` is selected.                          |
| RTK          | `off`                               | Sets `disableAllHooks: true`.                                                                                                                                                         |
| RTK          | `on` / `ultra`                      | Sets `disableAllHooks: false`; runs `rtk init --copilot` (with `--ultra-compact` for `ultra`) and sets `COPILOT_ALLOW_ALL=true`.                                                      |

### Example Generated Isolation Plan

For `instructions: "working-tree"`, `skills: { mode: "select", useWorkingTree: true }`, `mcp: "select"` (`["context7"]`, no `github-mcp-server`), `rtk: "off"`:

**`runTmp/copilot-home/config.json`:**

```json
{
  "trustedFolders": ["<wtDir>"],
  "disableAllHooks": true,
  "ignoredSkillsLocations": [
    "~/.copilot/skills",
    "~/.agents/skills",
    "~/.claude/skills",
    "<wtDir>/.github/skills",
    "<wtDir>/.agents/skills",
    "<wtDir>/.claude/skills"
  ],
  "skillDirectories": ["<runTmp>/skills"]
}
```

**Filtered `runTmp/copilot-home/mcp-config.json`:**

```json
{
  "mcpServers": {
    "context7": "<copied from user/repo config>"
  }
}
```

**CLI Invocation & Harness Actions:**

```bash
# Env: COPILOT_HOME=<runTmp>/copilot-home
copilot --prompt=<task> --output-format json --usage-output-file <runTmp>/usage.json \
  --no-ask-user --no-auto-update --no-remote --allow-all-tools \
  --deny-tool "shell(git push:*)" --model claude-sonnet-4.5 \
  --disable-builtin-mcps

# Harness Actions
OVERLAY  AGENTS.md (working-tree snapshot) -> <wtDir>/AGENTS.md
STAGE    selected SKILL.md folders -> <runTmp>/skills/<name>
OVERLAY  .github/skills/tdd-check/SKILL.md -> <wtDir>/...
ROLLBACK restoreHarnessFiles() restores untouched overlays before git diff & verify
```

---

## 04. Activation Check, Tool Analytics & Upgraded Blind Judge

### Deterministic `analyzeRunTrace(trace, variantConfig)` (0 LLM Cost)

Computed locally from the captured run trace:

- **Tool Efficiency KPIs:** total tool calls, `errorCount`, `errorRatePct`, `duplicateCalls`, `firstEditMs` (time to first edit).
- **Tool Category Distribution:** counts across `read`, `search`, `edit`, `shell`, `skill`, and `mcp`.
- **Activation Check:** compares enabled skills / MCP servers against actual invocations parsed from `parseAgentStreamLine()` (`skillName`, `mcpServer`):
  - Fired at least once → green badge (e.g. `SKILL: tdd-check (1x)`).
  - Enabled but invoked `0` times → amber warning (e.g. `SKILL: my-new-skill (0x UNUSED)`, `MCP: context7 (0x UNUSED)`), preventing false negatives when a skill's trigger description failed to fire.

### Upgraded Blind Judge

- **4 Dimensions (1–5):** `correctness`, `completeness`, `cleanliness`, `efficiency`, plus `overall`, `summary`, and `issues`. Backward-compatible with legacy `judge_json` rows lacking `efficiency`.
- **Strict Blindness Invariant (0 Config Leaks):** Judge receives neutral execution telemetry (counts and duration only) — never sees variant labels, `AGENTS.md`, instruction modes, skill names, or MCP names.
- **Output-Only Prompt Support (`diff_files === 0`):** When a run makes no file changes and `final_response` is present, Blind Judge grades `FINAL ASSISTANT RESPONSE` directly against `TASK PROMPT` instead of penalizing `(no changes)`.

### Evaluation Scenarios & Exact Judge Prompt Shapes

#### Scenario 1 — `AGENTS.md` Edit (Code Diff)

- **Activation:** `INSTR: WORKING-TREE` · `SKILL: tdd-check (1x)` · `DIFF: 2 FILES +48/-11`
- **KPIs:** `11 calls · 0 err (-42% vs baseline)` · `0 dup (-3 redundant reads)` · `Time to 1st Edit: 5.8s (-7.4s faster)`
- **Tool Mix:** Read `3`, Search `2`, Edit `3`, Shell `2`, Skill `1`, MCP `0`
- **Judge Breakdown:** Correctness `4.8` · Completeness `4.7` · Cleanliness `4.9` · Efficiency `4.6`

```text
You are an impartial senior code reviewer grading an automated coding attempt.
Return ONLY valid JSON:
{"correctness":1-5,"completeness":1-5,"cleanliness":1-5,"efficiency":1-5,"overall":1-5,"summary":"...","issues":[...]}

=== TASK PROMPT ===
Fix cache key invalidation when branch filters change and add a regression test.

=== EXECUTION TELEMETRY (NEUTRAL) ===
Turns: 4 | Tool calls: 11 | Tool errors: 0 | Duplicate calls: 0 | Duration: 24.1s

=== VERIFICATION ===
Command: pnpm test
Exit code: 0 (all 68 tests passing)

=== GIT DIFF (2 files, +48 / -11) ===
diff --git a/public/analytics.js b/public/analytics.js
...

=== FINAL ASSISTANT RESPONSE (capped 4 KB) ===
Updated buildCacheKey to include active branch filters and added unit coverage in test/analytics.test.mjs.
```

#### Scenario 2 — Skill Enabled · Silent Miss

- **Activation:** `SKILL: my-new-skill (0x UNUSED)` · `MCP: context7 (0x UNUSED)`
- **KPIs:** `19 calls · 3 err (+2 errors vs base)` · `4 dup (repeated grep/view)` · `Time to 1st Edit: 18.2s (+6.1s slower)`
- **Tool Mix:** Read `7`, Search `6`, Edit `2`, Shell `4`, Skill `0`, MCP `0`
- **Judge Breakdown:** Correctness `3.5` · Completeness `3.8` · Cleanliness `3.4` · Efficiency `2.3`
- **Takeaway:** Activation check catches `0` invocations immediately so you fix the `SKILL.md` description/triggers before blaming the skill body.

#### Scenario 3 — Output-Only Review (0 Diff)

- **Activation:** `OUTPUT-ONLY MODE (0 DIFF)` · `SKILL: caveman (1x)`
- **KPIs:** `6 calls · 0 err (read-only trace)` · `Output Tokens: 214 tok (-68% vs baseline)` · `First Token / Total: 1.1s / 6.4s (-4.9s faster)`
- **Tool Mix:** Read `3`, Search `2`, Edit `0`, Shell `0`, Skill `1`, MCP `0`
- **Judge Breakdown:** Correctness `4.7` · Completeness `4.5` · Cleanliness `4.9` · Efficiency `4.8`

```text
You are an impartial senior reviewer grading an assistant response to a non-editing prompt.
No repository files were modified; grade strictly on FINAL ASSISTANT RESPONSE against TASK PROMPT.
Return ONLY valid JSON:
{"correctness":1-5,"completeness":1-5,"cleanliness":1-5,"efficiency":1-5,"overall":1-5,"summary":"...","issues":[...]}

=== TASK PROMPT ===
Review runner.mjs for race conditions during parallel worktree cleanup and list concrete fixes.

=== EXECUTION TELEMETRY (NEUTRAL) ===
Turns: 2 | Tool calls: 6 | Tool errors: 0 | Duplicate calls: 0 | Duration: 6.4s

=== FINAL ASSISTANT RESPONSE ===
1. runner.mjs:2740 — removeWorktree runs outside withWorktreeLock when timeout aborts...
```

---

## 05. UI Specification (A/B Modal, Comparison Table & Run X-Ray)

### A/B Setup Modal

1. **Smart Dirty-Config Banner:**
   - Shown only when `/api/experiments/config-context` reports non-empty `dirtyFiles`.
   - Lists changed config pills (e.g. `AGENTS.md (M)`, `.github/skills/tdd-check/SKILL.md (+)`) with a 1-click **Test local edits vs HEAD** button.
2. **One-Click Presets:**
   - **Local Edits vs HEAD:** Baseline (`instructions: project`, `skills: default`, `useWorkingTree: false`) vs Variant B (`instructions: working-tree`, `skills: default`, `useWorkingTree: true`).
   - **Skill Off vs On:** Baseline (`skills: none`) vs Variant B (`skills: select` with picked skill, drawer auto-opened).
   - **MCP Off vs Selected:** Baseline (`mcp: off`, `skills: none`) vs Variant B (`mcp: select` with picked server, drawer auto-opened).
   - **RTK Off / On:** Baseline (`rtk: off`) vs Variant B (`rtk: on`).
3. **Compact Variant Cards:**
   - Header shows baseline/variant badge, editable label, active config summary chips (`instr:local`, `skill:+tdd-check`, `mcp:context7`, `rtk:on`, or `clean HEAD defaults`), and **Config details** toggle.
   - Inline 5-column controls: `model`, `effort`, `instructions` (`HEAD` / `local edits` / `none` / `custom`), `skills` (`off` / `repo default` / `select…`), `mcp` (`off` / `all` / `select…`).
   - Collapsible **Config details** drawer (auto-opens when selecting `skills: select` or `mcp: select` or `instructions: custom`):
     - **Skills Allowlist (Repo + Personal):** toggle chips showing skill name + `repo` / `personal` + `· edited` tag.
     - **MCP Server Allowlist (Secrets Redacted):** toggle chips showing server name + `user` / `repo` / `builtin` tag.

### Comparison Table & Run X-Ray Drawer

#### Code Task Example (3 repeats)

| Variant & Config                                                                                   | Pass  | Duration            | Tokens / Cost         | Tool Calls & Efficiency                   | Blind Judge                               |
| -------------------------------------------------------------------------------------------------- | ----- | ------------------- | --------------------- | ----------------------------------------- | ----------------------------------------- |
| **Baseline · HEAD** (`instr:HEAD`, `skills:off`)                                                   | 2 / 3 | 38.4s (base)        | 44.2K / $0.142        | 19 calls (2 err · 3 dup · 1st edit 13.2s) | **3.7** / 5 (`C:3.6 Co:3.8 Cl:3.8 E:3.4`) |
| **Local edits (`AGENTS.md` + `tdd-check`)** (`instr:local`, `skill:+tdd-check`, `OK tdd-check 1x`) | 3 / 3 | 24.1s (-37% faster) | 31.6K / $0.098 (-31%) | 11 calls (0 err · 0 dup · 1st edit 5.8s)  | **4.8** / 5 (`C:4.8 Co:4.7 Cl:4.9 E:4.6`) |

#### Output-Only Review Example (0 diff)

| Variant & Config                                                         | Pass | Duration           | Tokens / Cost         | Tool Calls & Efficiency             | Blind Judge                               |
| ------------------------------------------------------------------------ | ---- | ------------------ | --------------------- | ----------------------------------- | ----------------------------------------- |
| **Baseline · Default Style** (`instr:HEAD`, `skills:off`)                | n/a  | 11.3s (base)       | 18.4K / $0.061        | 7 calls (0 err · 1 dup · read-only) | **4.1** / 5 (`C:4.2 Co:4.3 Cl:3.8 E:4.0`) |
| **+ Skill: `caveman`** (`instr:HEAD`, `skill:+caveman`, `OK caveman 1x`) | n/a  | 6.4s (-43% faster) | 14.1K / $0.044 (-28%) | 6 calls (0 err · 0 dup · read-only) | **4.7** / 5 (`C:4.7 Co:4.5 Cl:4.9 E:4.8`) |

#### Run X-Ray Drawer

Clicking any variant row opens its X-Ray Drawer displaying:

- **Config Snapshot summary** (e.g. `AGENTS.md (sha 9f3a1c) · tdd-check (sha 41b0e2) · mcp: off`).
- **Tabs:** `Final Response` (selected by default when `diffFiles === 0`) and `Git Diff (N)`.
- **Tool Analytics strip** summarizing errors, duplicates, category distribution, and activation badges.

---

## 06. Verification & Test Matrix

**Validation commands:** `pnpm test` · `pnpm run lint` · `pnpm run fmt:check` (Playwright skipped per repo rule).

### `test/config-context.test.mjs`

- [ ] **T1:** Classifies modified `AGENTS.md`, nested `sub/AGENTS.md`, untracked repo `SKILL.md`, and deleted `copilot-instructions.md` (temp git repo fixture; verifies `kind`, `status`, and `skillName`).
- [ ] **T2:** Parses `SKILL.md` YAML frontmatter `name` & `description` across repo and mocked personal home dirs (including fallback to directory name when frontmatter is omitted).
- [ ] **T3:** Discovers user + repo MCP server names while stripping `env`, headers, and API tokens (security invariant: asserts zero credential fields leak to API response).
- [ ] **T4:** Snapshots dirty config bytes once before repeat loop so mid-run edits do not drift Repeats `1..N` (verifies identical hash across consecutive worker runs).

### `test/runner.test.mjs`

- [ ] **T5:** Applies working-tree overlay into detached worktree and restores `HEAD` cleanly before diff & verify (asserts `diff_patch` excludes untouched overlaid `AGENTS.md` & skill files).
- [ ] **T6:** Preserves agent-authored edits when the agent modifies an overlaid config file during the task (`curHash !== postSetupHash` guard).
- [ ] **T7:** Generates exact isolated `COPILOT_HOME/config.json` for `skills: none | default | select` (checks `ignoredSkillsLocations`, staged `skillDirectories`, `disabledSkills`, `trustedFolders`, `disableAllHooks`).
- [ ] **T8:** Synthesizes filtered `mcp-config.json` and toggles `--disable-builtin-mcps` for `mcp: select` (validates per-server allowlist including optional `github-mcp-server`).
- [ ] **T9:** Extracts `skillName`, `mcpServer`, and capped `final_response` from Copilot NDJSON stream (`parseAgentStreamLine()` + `createLiveTracker()`).
- [ ] **T10:** Blind Judge omits all config/skill metadata, grades output-only runs (`diff=0`), and parses `efficiency` score (backward-compatible with legacy `judge_json` rows lacking `efficiency`).

### `test/analytics.test.mjs`

- [ ] **T11:** `analyzeRunTrace()` computes `errorCount`, `duplicateCalls`, category buckets, `firstEditMs`, and activated vs unused badges (covers triggered skill `1x` vs enabled-but-unused warning `0x`).
- [ ] **T12:** `computeExperimentSummary()` aggregates tool-efficiency deltas and `buildHighscoreKey()` separates config variants (ensures custom skill/`AGENTS.md` runs do not pollute baseline highscores).
