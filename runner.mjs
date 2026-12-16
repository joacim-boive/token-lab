import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCodex, parseCopilot, walk } from './collector.mjs';
import {
  analyzeRunTrace,
  assessArenaEligibility,
  computeFileOverlapPct,
  eventCost,
  sumEvents
} from './public/analytics.js';
import {
  buildSpecSynthesisPrompt,
  extractNdjsonAssistantCandidate,
  runAdversarialArena
} from './arena.mjs';
import {
  classifyConfigPath,
  getPersonalSkillRoots,
  getRepoSkillRoots,
  inspectConfigContext,
  loadRawMcpServerConfigs,
  snapshotWorkingTreeConfig
} from './config-context.mjs';

const execFileAsync = promisify(execFile);

const MAX_STORE_BYTES = 256 * 1024;
const MAX_READONLY_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_JUDGE_DIFF_BYTES = 48 * 1024;
const MAX_JUDGE_VERIFY_BYTES = 8 * 1024;
const MAX_FINAL_RESPONSE_BYTES = 16 * 1024;
const MAX_JUDGE_RESPONSE_BYTES = 4 * 1024;
const HARNESS_START = '<!-- token-lab-harness:start -->';
const HARNESS_END = '<!-- token-lab-harness:end -->';
export const VALID_AGENTS = new Set(['copilot', 'claude', 'codex', 'freehand']);
export const VALID_RTK = new Set(['off', 'on', 'ultra']);
export const VALID_GRAPHIFY = new Set(['off', 'on']);
export const VALID_INSTRUCTIONS = new Set(['none', 'project', 'working-tree', 'custom']);
export const VALID_SKILLS_MODE = new Set(['none', 'default', 'select']);
export const VALID_MCP = new Set(['off', 'default', 'select']);
export const VALID_EFFORT = new Set(['default', 'low', 'medium', 'high', 'xhigh']);
export const VALID_PR_TESTS = new Set(['tdd', 'after', 'off']);

const GRAPHIFY_INSTRUCTIONS_BLOCK = `## graphify

A pre-built codebase knowledge graph exists at \`graphify-out/graph.json\`.
Before broad grep/glob searches about architecture, symbols, hooks, components, or file relationships, query it first:
- \`graphify query "<question>" --budget 1200\` (scoped subgraph of matching symbols and files)
- \`graphify path "<A>" "<B>"\` (shortest path between two concepts/symbols)
- \`graphify explain "<concept>"\` (node summary and neighbors)
Read \`graphify-out/GRAPH_REPORT.md\` only for broad architecture orientation, and read source files directly when editing or when the graph lacks detail.`;

const JUDGE_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: [
    'correctness',
    'completeness',
    'cleanliness',
    'efficiency',
    'overall',
    'summary',
    'issues'
  ],
  properties: {
    correctness: { type: 'number', minimum: 1, maximum: 5 },
    completeness: { type: 'number', minimum: 1, maximum: 5 },
    cleanliness: { type: 'number', minimum: 1, maximum: 5 },
    efficiency: { type: 'number', minimum: 1, maximum: 5 },
    overall: { type: 'number', minimum: 1, maximum: 5 },
    summary: { type: 'string' },
    issues: { type: 'array', items: { type: 'string' } }
  }
});

const RTK_CANDIDATE_FILES = [
  'RTK.md',
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/settings.json',
  '.github/copilot-instructions.md',
  '.github/hooks/rtk-rewrite.json'
];

const num = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Math.round(Number(x)) : 0);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const pickEnum = (val, valid, fallback) => {
  const s = String(val ?? fallback)
    .trim()
    .toLowerCase();
  return valid.has(s) ? s : fallback;
};

function capText(str, maxBytes = MAX_STORE_BYTES) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  return buf.subarray(0, maxBytes).toString('utf8') + '\n…[truncated]';
}

function capTail(str, maxBytes = MAX_STORE_BYTES) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  return '[truncated]…\n' + buf.subarray(buf.length - maxBytes).toString('utf8');
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function parseJsoncSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  const direct = parseJsonSafe(raw, null);
  if (direct !== null) return direct;
  const noComments = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) =>
    m.startsWith('"') ? m : ''
  );
  const noTrailing = noComments.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (m) =>
    m.startsWith('"') ? m : ''
  );
  return parseJsonSafe(noTrailing, fallback);
}

export function initExperimentSchema(db) {
  db.exec(`PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS experiments(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_ref TEXT NOT NULL DEFAULT 'HEAD',
  base_sha TEXT NOT NULL,
  prompt TEXT NOT NULL,
  setup_cmd TEXT NOT NULL DEFAULT '',
  verify_cmd TEXT NOT NULL DEFAULT '',
  repeats INTEGER NOT NULL DEFAULT 1,
  timeout_sec INTEGER NOT NULL DEFAULT 3600,
  keep_worktrees INTEGER NOT NULL DEFAULT 0,
  variants_json TEXT NOT NULL,
  judge_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS experiment_runs(
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL,
  variant_label TEXT NOT NULL,
  is_baseline INTEGER NOT NULL DEFAULT 0,
  repeat_index INTEGER NOT NULL,
  order_index INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  started_at INTEGER,
  finished_at INTEGER,
  duration_ms INTEGER,
  first_token_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  est_cost_usd REAL,
  turns INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  rtk_stats_json TEXT,
  verify_exit_code INTEGER,
  verify_duration_ms INTEGER,
  verify_output TEXT NOT NULL DEFAULT '',
  diff_files INTEGER NOT NULL DEFAULT 0,
  diff_added INTEGER NOT NULL DEFAULT 0,
  diff_deleted INTEGER NOT NULL DEFAULT 0,
  diff_patch TEXT NOT NULL DEFAULT '',
  judge_score REAL,
  judge_json TEXT,
  human_score INTEGER,
  human_notes TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  worktree_path TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_exp_runs_exp ON experiment_runs(experiment_id, order_index);
CREATE TABLE IF NOT EXISTS repo_prefs(
  repo TEXT PRIMARY KEY,
  setup_cmd TEXT NOT NULL DEFAULT '',
  verify_cmd TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);`);

  const expCols = new Set(
    db
      .prepare('PRAGMA table_info(experiments)')
      .all()
      .map((c) => c.name)
  );
  if (!expCols.has('mode')) {
    db.exec("ALTER TABLE experiments ADD COLUMN mode TEXT NOT NULL DEFAULT 'ab'");
  }
  if (!expCols.has('source_json')) {
    db.exec("ALTER TABLE experiments ADD COLUMN source_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!expCols.has('arena_config_json')) {
    db.exec("ALTER TABLE experiments ADD COLUMN arena_config_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!expCols.has('arena_result_json')) {
    db.exec('ALTER TABLE experiments ADD COLUMN arena_result_json TEXT');
  }
  if (!expCols.has('concurrency')) {
    db.exec('ALTER TABLE experiments ADD COLUMN concurrency INTEGER NOT NULL DEFAULT 1');
  }
  if (!expCols.has('verify_retries')) {
    db.exec('ALTER TABLE experiments ADD COLUMN verify_retries INTEGER NOT NULL DEFAULT 3');
  }
  if (!expCols.has('idle_timeout_sec')) {
    db.exec('ALTER TABLE experiments ADD COLUMN idle_timeout_sec INTEGER NOT NULL DEFAULT 0');
  }
  if (!expCols.has('cancel_requested')) {
    db.exec('ALTER TABLE experiments ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0');
  }

  const runCols = new Set(
    db
      .prepare('PRAGMA table_info(experiment_runs)')
      .all()
      .map((c) => c.name)
  );
  if (!runCols.has('is_reference')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN is_reference INTEGER NOT NULL DEFAULT 0');
  }
  if (!runCols.has('diff_overlap_pct')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN diff_overlap_pct REAL');
  }
  if (!runCols.has('test_overlay_applied')) {
    db.exec(
      'ALTER TABLE experiment_runs ADD COLUMN test_overlay_applied INTEGER NOT NULL DEFAULT 0'
    );
  }
  if (!runCols.has('trace_json')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN trace_json TEXT');
  }
  if (!runCols.has('verify_attempts')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN verify_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!runCols.has('final_response')) {
    db.exec("ALTER TABLE experiment_runs ADD COLUMN final_response TEXT NOT NULL DEFAULT ''");
  }
  if (!runCols.has('config_snapshot_json')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN config_snapshot_json TEXT');
  }
  if (!runCols.has('trace_metrics_json')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN trace_metrics_json TEXT');
  }
  if (!runCols.has('credits')) {
    db.exec('ALTER TABLE experiment_runs ADD COLUMN credits REAL');
  }
}

function canonicalRepoPath(repo) {
  const abs = path.resolve(String(repo ?? ''));
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function getRepoPrefs(db, repo) {
  if (!repo) return { setupCmd: '', verifyCmd: '' };
  const row = db
    .prepare('SELECT setup_cmd, verify_cmd FROM repo_prefs WHERE repo=?')
    .get(canonicalRepoPath(repo));
  return row
    ? { setupCmd: row.setup_cmd || '', verifyCmd: row.verify_cmd || '' }
    : { setupCmd: '', verifyCmd: '' };
}

export function saveRepoPrefs(db, repo, { setupCmd = '', verifyCmd = '' } = {}) {
  if (!repo) return;
  const resolved = canonicalRepoPath(repo);
  db.prepare(
    `INSERT INTO repo_prefs(repo, setup_cmd, verify_cmd, updated_at) VALUES(?,?,?,?)
     ON CONFLICT(repo) DO UPDATE SET setup_cmd=excluded.setup_cmd, verify_cmd=excluded.verify_cmd, updated_at=excluded.updated_at`
  ).run(
    resolved,
    String(setupCmd ?? '')
      .trim()
      .slice(0, 2000),
    String(verifyCmd ?? '')
      .trim()
      .slice(0, 2000),
    Date.now()
  );
}

export function lookupBranchHistory(db, repo, branch) {
  if (!repo || !branch) return null;
  try {
    const hasSessions = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
      .get();
    if (!hasSessions) return null;
    const resolved = path.resolve(String(repo));
    const canonical = canonicalRepoPath(repo);
    const rows = db
      .prepare(
        'SELECT started, events, turns FROM sessions WHERE (project=? OR project=? OR project=?) AND branch=?'
      )
      .all(canonical, resolved, String(repo), String(branch));
    if (!rows.length) return null;
    const allEvents = [];
    let turns = 0;
    let durationMs = 0;
    for (const r of rows) {
      turns += num(r.turns);
      const evs = parseJsonSafe(r.events, []) || [];
      if (evs.length) {
        const times = evs.map((e) => e.time).filter(Number.isFinite);
        if (times.length) {
          const start =
            Number.isFinite(r.started) && r.started > 0 ? r.started : Math.min(...times);
          durationMs += Math.max(0, Math.max(...times) - start);
        }
        for (const e of evs) allEvents.push(e);
      }
    }
    if (!allEvents.length) return null;
    const s = sumEvents(allEvents);
    return {
      sessionCount: rows.length,
      input: s.input,
      cached: s.cached,
      output: s.output,
      reasoning: s.reasoning,
      total: s.total,
      estCostUsd: s.cost,
      durationMs: durationMs || null,
      turns
    };
  } catch {
    return null;
  }
}

function clampVerifyRetries(value, fallback = 3) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n))) : fallback;
}

function clampIdleTimeoutSec(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(3600, Math.max(15, Math.round(n)));
}

function hydrateExperimentRow(row) {
  if (!row) return null;
  return {
    ...row,
    mode: row.mode || 'ab',
    concurrency: Math.min(8, Math.max(1, Math.round(Number(row.concurrency ?? 1) || 1))),
    verify_retries: clampVerifyRetries(row.verify_retries, 3),
    idle_timeout_sec: clampIdleTimeoutSec(row.idle_timeout_sec, 0),
    keep_worktrees: Boolean(row.keep_worktrees),
    variants: parseJsonSafe(row.variants_json, []),
    judge: parseJsonSafe(row.judge_json, { enabled: false }),
    source: parseJsonSafe(row.source_json, {}),
    arena: parseJsonSafe(row.arena_config_json, { enabled: false }),
    arena_result: parseJsonSafe(row.arena_result_json, null)
  };
}

function hydrateRunSummary(row) {
  if (!row) return null;
  return {
    ...row,
    is_baseline: Boolean(row.is_baseline),
    is_reference: Boolean(row.is_reference),
    test_overlay_applied: Boolean(row.test_overlay_applied),
    config: parseJsonSafe(row.config_json, {}),
    rtk_stats: parseJsonSafe(row.rtk_stats_json, null),
    judge: parseJsonSafe(row.judge_json, null),
    config_snapshot: parseJsonSafe(row.config_snapshot_json, null),
    trace_metrics: parseJsonSafe(row.trace_metrics_json, null),
    has_diff: Boolean(row.has_diff),
    has_verify_output: Boolean(row.has_verify_output),
    has_trace: Boolean(row.has_trace),
    has_final_response: Boolean(row.has_final_response)
  };
}

function hydrateRunFull(row) {
  if (!row) return null;
  const config = parseJsonSafe(row.config_json, {});
  const trace = parseJsonSafe(row.trace_json, []);
  const traceMetrics =
    parseJsonSafe(row.trace_metrics_json, null) ||
    (trace.length ? analyzeRunTrace(trace, config) : null);
  return {
    ...row,
    is_baseline: Boolean(row.is_baseline),
    is_reference: Boolean(row.is_reference),
    test_overlay_applied: Boolean(row.test_overlay_applied),
    config,
    rtk_stats: parseJsonSafe(row.rtk_stats_json, null),
    judge: parseJsonSafe(row.judge_json, null),
    config_snapshot: parseJsonSafe(row.config_snapshot_json, null),
    trace_metrics: traceMetrics,
    trace,
    final_response: String(row.final_response ?? ''),
    has_diff: Boolean(row.diff_patch),
    has_verify_output: Boolean(row.verify_output),
    has_trace: Boolean(row.trace_json),
    has_final_response: Boolean(row.final_response)
  };
}

const RUN_SUMMARY_COLS = `id,experiment_id,variant_id,variant_label,is_baseline,is_reference,repeat_index,order_index,config_json,status,started_at,finished_at,duration_ms,first_token_ms,input_tokens,cached_tokens,output_tokens,reasoning_tokens,total_tokens,est_cost_usd,credits,turns,tool_calls,rtk_stats_json,verify_exit_code,verify_duration_ms,verify_attempts,diff_files,diff_added,diff_deleted,diff_overlap_pct,test_overlay_applied,judge_score,judge_json,config_snapshot_json,trace_metrics_json,human_score,human_notes,session_id,worktree_path,error,(length(diff_patch)>0) AS has_diff,(length(verify_output)>0) AS has_verify_output,(length(trace_json)>0) AS has_trace,(length(final_response)>0) AS has_final_response`;

export function listExperiments(db) {
  const exps = db
    .prepare('SELECT * FROM experiments ORDER BY created_at DESC')
    .all()
    .map(hydrateExperimentRow);
  const runsByExp = new Map();
  const allRuns = db
    .prepare(`SELECT ${RUN_SUMMARY_COLS} FROM experiment_runs ORDER BY order_index ASC`)
    .all()
    .map(hydrateRunSummary);
  for (const r of allRuns) {
    let arr = runsByExp.get(r.experiment_id);
    if (!arr) {
      arr = [];
      runsByExp.set(r.experiment_id, arr);
    }
    arr.push(r);
  }
  return exps.map((e) => ({ ...e, runs: runsByExp.get(e.id) || [] }));
}

export function getExperiment(db, id) {
  const row = db.prepare('SELECT * FROM experiments WHERE id=?').get(id);
  if (!row) return null;
  const runs = db
    .prepare(
      `SELECT ${RUN_SUMMARY_COLS} FROM experiment_runs WHERE experiment_id=? ORDER BY order_index ASC`
    )
    .all(id)
    .map(hydrateRunSummary);
  return { ...hydrateExperimentRow(row), runs };
}

export function getExperimentRun(db, runId) {
  const row = db.prepare('SELECT * FROM experiment_runs WHERE id=?').get(runId);
  return hydrateRunFull(row);
}

export function rateExperimentRun(db, runId, { humanScore, humanNotes }) {
  const existing = db.prepare('SELECT id,experiment_id FROM experiment_runs WHERE id=?').get(runId);
  if (!existing) return null;
  const score =
    humanScore === null || humanScore === '' || humanScore === undefined
      ? null
      : Math.min(5, Math.max(1, Math.round(Number(humanScore))));
  if (score !== null && !Number.isFinite(score)) throw new Error('Invalid humanScore');
  const notes = String(humanNotes ?? '').slice(0, 4000);
  db.prepare('UPDATE experiment_runs SET human_score=?, human_notes=? WHERE id=?').run(
    score,
    notes,
    runId
  );
  return getExperimentRun(db, runId);
}

export function deleteExperiment(db, id) {
  const res = db.prepare('DELETE FROM experiments WHERE id=?').run(id);
  return res.changes > 0;
}

const cleanStringList = (arr, max = 64) =>
  Array.isArray(arr)
    ? [
        ...new Set(
          arr
            .map((x) =>
              String(x ?? '')
                .trim()
                .slice(0, 120)
            )
            .filter(Boolean)
        )
      ].slice(0, max)
    : [];

export function normalizeExperimentSpec(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Experiment payload must be an object');
  const name = String(raw.name ?? '')
    .trim()
    .slice(0, 160);
  const repo = String(raw.repo ?? '').trim();
  const prompt = String(raw.prompt ?? '').trim();
  if (!name) throw new Error('Experiment name is required');
  if (!repo) throw new Error('Repository path is required');
  if (!prompt) throw new Error('Task prompt is required');
  if (!Array.isArray(raw.variants) || raw.variants.length < 1) {
    throw new Error('At least one variant is required');
  }
  if (raw.variants.length > 16) throw new Error('Maximum 16 variants per experiment');

  const usedIds = new Set();
  const variants = raw.variants.map((v, idx) => {
    const agent = String(v?.agent || 'copilot')
      .trim()
      .toLowerCase();
    if (!VALID_AGENTS.has(agent)) throw new Error(`Unsupported agent: ${agent}`);
    const model = String(v?.model ?? '')
      .trim()
      .slice(0, 120);
    const effort = pickEnum(v?.effort, VALID_EFFORT, 'default');
    const rtk = pickEnum(v?.rtk, VALID_RTK, 'off');
    const graphify = pickEnum(v?.graphify, VALID_GRAPHIFY, 'off');
    const instructions = pickEnum(v?.instructions, VALID_INSTRUCTIONS, 'project');
    const customInstructions =
      instructions === 'custom'
        ? String(v?.customInstructions ?? '')
            .trim()
            .slice(0, 16000)
        : '';
    const includePersonalInstructions = Boolean(v?.includePersonalInstructions);
    const rawSkills = v?.skills && typeof v.skills === 'object' ? v.skills : {};
    const skillsMode = pickEnum(rawSkills.mode, VALID_SKILLS_MODE, 'default');
    const skills = {
      mode: skillsMode,
      enable: skillsMode === 'select' ? cleanStringList(rawSkills.enable) : [],
      disable: skillsMode === 'default' ? cleanStringList(rawSkills.disable) : [],
      useWorkingTree: Boolean(rawSkills.useWorkingTree)
    };
    const mcp = pickEnum(v?.mcp, VALID_MCP, 'off');
    const mcpServers = mcp === 'select' ? cleanStringList(v?.mcpServers) : [];
    const label =
      String(v?.label ?? '')
        .trim()
        .slice(0, 120) ||
      `${agent}${model ? ` · ${model}` : ''}${rtk !== 'off' ? ` · rtk:${rtk}` : ''}${graphify !== 'off' ? ' · graphify' : ''}`;
    const baseRef = String(v?.baseRef ?? '')
      .trim()
      .slice(0, 200);
    let id = String(v?.id ?? `v-${idx + 1}`).trim() || `v-${idx + 1}`;
    while (usedIds.has(id)) id = `${id}-${idx + 1}`;
    usedIds.add(id);
    return {
      id,
      label,
      isBaseline: Boolean(v?.isBaseline),
      ...(baseRef ? { baseRef } : {}),
      agent,
      model,
      effort,
      rtk,
      graphify,
      instructions,
      customInstructions,
      includePersonalInstructions,
      skills,
      mcp,
      mcpServers
    };
  });

  if (!variants.some((v) => v.isBaseline)) variants[0].isBaseline = true;

  const repeats = Math.min(10, Math.max(1, Math.round(Number(raw.repeats ?? 1) || 1)));
  const concurrency = Math.min(8, Math.max(1, Math.round(Number(raw.concurrency ?? 1) || 1)));
  const verifyRetries = clampVerifyRetries(raw.verifyRetries, 3);
  const timeoutSec = Math.min(
    3600,
    Math.max(15, Math.round(Number(raw.timeoutSec ?? 3600) || 3600))
  );
  const idleTimeoutSec = clampIdleTimeoutSec(raw.idleTimeoutSec, 0);

  const rawJudge = raw.judge && typeof raw.judge === 'object' ? raw.judge : {};
  const judge = {
    enabled: Boolean(rawJudge.enabled),
    agent: pickEnum(rawJudge.agent, VALID_AGENTS, 'copilot'),
    model: String(rawJudge.model ?? '')
      .trim()
      .slice(0, 120)
  };

  const mode = raw.mode === 'replay' ? 'replay' : 'ab';
  const rawSource = raw.source && typeof raw.source === 'object' ? raw.source : {};
  const source =
    mode === 'replay'
      ? {
          kind: rawSource.kind === 'pr' ? 'pr' : 'branch',
          provider: String(rawSource.provider ?? 'git').slice(0, 32),
          prId: String(rawSource.prId ?? '').slice(0, 32),
          prUrl: String(rawSource.prUrl ?? '').slice(0, 500),
          prTitle: String(rawSource.prTitle ?? '').slice(0, 240),
          sourceBranch: String(rawSource.sourceBranch ?? '').slice(0, 200),
          targetBranch: String(rawSource.targetBranch ?? '').slice(0, 200),
          targetSha: String(rawSource.targetSha ?? '').slice(0, 64),
          changedFiles: Array.isArray(rawSource.changedFiles)
            ? rawSource.changedFiles
                .map((f) => String(f))
                .filter(Boolean)
                .slice(0, 500)
            : [],
          testFiles: Array.isArray(rawSource.testFiles)
            ? rawSource.testFiles
                .map((f) => String(f))
                .filter(Boolean)
                .slice(0, 200)
            : [],
          deletedTestFiles: Array.isArray(rawSource.deletedTestFiles)
            ? rawSource.deletedTestFiles
                .map((f) => String(f))
                .filter(Boolean)
                .slice(0, 200)
            : [],
          diffFiles: num(rawSource.diffFiles),
          diffAdded: num(rawSource.diffAdded),
          diffDeleted: num(rawSource.diffDeleted),
          diffPatch: capText(rawSource.diffPatch ?? '', MAX_STORE_BYTES),
          prTests: pickEnum(rawSource.prTests, VALID_PR_TESTS, 'tdd'),
          includeOriginal: rawSource.includeOriginal !== false,
          verifyOriginal: Boolean(rawSource.verifyOriginal)
        }
      : {};

  const rawArena = raw.arena && typeof raw.arena === 'object' ? raw.arena : {};
  const normParty = (p, fallbackAgent = 'copilot') => ({
    agent: pickEnum(p?.agent, VALID_AGENTS, fallbackAgent),
    model: String(p?.model ?? '')
      .trim()
      .slice(0, 120)
  });
  const arena = {
    enabled: Boolean(rawArena.enabled),
    mode: rawArena.mode === 'quick' ? 'quick' : 'battle',
    runOnPartialPass: Boolean(rawArena.runOnPartialPass),
    reviewer1: normParty(rawArena.reviewer1, 'copilot'),
    reviewer2: normParty(rawArena.reviewer2, 'copilot'),
    judge: normParty(rawArena.judge, 'copilot')
  };

  return {
    name,
    mode,
    repo: path.resolve(repo),
    baseRef: String(raw.baseRef ?? 'HEAD').trim() || 'HEAD',
    prompt,
    setupCmd: String(raw.setupCmd ?? '')
      .trim()
      .slice(0, 2000),
    verifyCmd: String(raw.verifyCmd ?? '')
      .trim()
      .slice(0, 2000),
    repeats,
    concurrency,
    verifyRetries,
    timeoutSec,
    idleTimeoutSec,
    keepWorktrees: Boolean(raw.keepWorktrees),
    variants,
    judge,
    source,
    arena
  };
}

export function buildRunSchedule(variants, repeats = 1) {
  const schedule = [];
  for (const variant of variants) {
    for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex++) {
      schedule.push({
        variant,
        repeatIndex,
        orderIndex: schedule.length
      });
    }
  }
  return schedule;
}

const MAC_FREEHAND_BIN = '/Applications/Freehand.app/Contents/Resources/freehand/freehand';

function defaultFreehandBin() {
  if (process.platform === 'darwin' && existsSync(MAC_FREEHAND_BIN)) return MAC_FREEHAND_BIN;
  return 'freehand';
}

export function resolveBinaries(overrides = {}) {
  return {
    copilot: overrides.copilot || process.env.TOKEN_LAB_COPILOT_BIN || 'copilot',
    claude: overrides.claude || process.env.TOKEN_LAB_CLAUDE_BIN || 'claude',
    codex: overrides.codex || process.env.TOKEN_LAB_CODEX_BIN || 'codex',
    freehand: overrides.freehand || process.env.TOKEN_LAB_FREEHAND_BIN || defaultFreehandBin(),
    rtk: overrides.rtk || process.env.TOKEN_LAB_RTK_BIN || 'rtk',
    graphify: overrides.graphify || process.env.TOKEN_LAB_GRAPHIFY_BIN || 'graphify',
    git: overrides.git || 'git'
  };
}

async function probeBinary(bin) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['--version'], {
      timeout: 4000,
      maxBuffer: 64 * 1024
    });
    const first = String(stdout || stderr || '')
      .trim()
      .split(/\r?\n/)[0]
      ?.slice(0, 120);
    return { available: true, bin, version: first || 'ok' };
  } catch (e) {
    return { available: false, bin, version: '', error: e.code || e.message };
  }
}

export function normalizeModelForAgent(agent, model) {
  const m = String(model ?? '').trim();
  if (!m) return '';
  if (agent === 'copilot') {
    // Copilot CLI expects dotted Claude versions (claude-opus-5.5), whereas Claude Code,
    // Cursor, and VS Code copilot-chat often record hyphenated IDs (claude-opus-5-5).
    return m.replace(
      /^(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+)-(\d+)(?=$|-fast$)/i,
      '$1.$2'
    );
  }
  if (agent === 'claude') {
    return m.replace(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)$/i, '$1-$2');
  }
  return m;
}

export function parseCopilotConfigModels(helpOutput) {
  const text = String(helpOutput ?? '');
  const match = /`model`:[^\n]*\n((?:[ \t]+-[ \t]+"[^"]+"\r?\n?)+)/.exec(text);
  if (!match) return [];
  const models = [];
  for (const m of match[1].matchAll(/-\s+"([^"]+)"/g)) {
    if (m[1]) models.push(m[1]);
  }
  return models.length ? ['auto', ...new Set(models)] : [];
}

function probeJsonRpcModels(
  bin,
  args,
  { env = process.env, timeoutMs = 8000, initParams, listMethod, listParams = {}, extract }
) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    let child;
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {}
      }
      resolve(models);
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], env });
    } catch {
      finish([]);
      return;
    }
    child.on('error', () => finish([]));
    child.on('close', () => finish([]));
    child.stdin.on('error', () => {});
    const send = (msg) => {
      if (settled || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finish([]);
      }
    };
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) return finish([]);
          send({ jsonrpc: '2.0', id: 2, method: listMethod, params: listParams });
        } else if (msg.id === 2) {
          if (msg.error) return finish([]);
          finish(extract(msg.result) || []);
          return;
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams });
  });
}

async function probeCopilotModels(bin) {
  let tmp = '';
  try {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-probe-'));
    const isolatedHome = await prepareIsolatedCopilotHome(tmp, 'off');
    const live = await probeJsonRpcModels(
      bin,
      ['--acp', '--disable-builtin-mcps', '--no-custom-instructions'],
      {
        env: { ...process.env, COPILOT_HOME: isolatedHome },
        initParams: { protocolVersion: 1, clientCapabilities: {} },
        listMethod: 'session/new',
        listParams: { cwd: tmp, mcpServers: [] },
        extract: (res) => {
          if (!res?.sessionId) return [];
          const modelOption = res.configOptions?.find(
            (option) => option.category === 'model' || option.id === 'model'
          );
          const list = modelOption
            ? (modelOption.options || []).flatMap((option) => option.options || [option])
            : res.models?.availableModels || [];
          const ids = list
            .filter((model) => model?._meta?.copilotEnablement !== 'disabled')
            .map((model) => (typeof model === 'string' ? model : model?.value || model?.modelId))
            .filter((id) => typeof id === 'string' && id !== 'auto');
          // A successful ACP session without a model picker is not a failed probe.
          return ['auto', ...new Set(ids)];
        }
      }
    );
    if (live.length) return live;
  } catch {
    // Fall back to static help text when ACP is unavailable.
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  try {
    const { stdout } = await execFileAsync(bin, ['help', 'config'], {
      timeout: 4000,
      maxBuffer: 512 * 1024
    });
    return parseCopilotConfigModels(stdout);
  } catch {
    return [];
  }
}

async function probeCodexModels(bin) {
  let tmp = '';
  try {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-probe-'));
    const isolatedHome = await prepareIsolatedCodexHome(tmp);
    return await probeJsonRpcModels(bin, ['app-server'], {
      env: { ...process.env, CODEX_HOME: isolatedHome },
      initParams: { clientInfo: { name: 'token-lab', version: '0.1' } },
      listMethod: 'model/list',
      listParams: {},
      extract: (res) => {
        const list = Array.isArray(res?.data)
          ? res.data
          : Array.isArray(res?.models)
            ? res.models
            : [];
        const ids = [];
        for (const m of list) {
          if (m?.hidden) continue;
          const id = typeof m === 'string' ? m : m?.id || m?.model;
          if (id) ids.push(id);
        }
        return [...new Set(ids)];
      }
    });
  } catch {
    return [];
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export function parseFreehandModels(output) {
  const models = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^([^\s(]+)\s*(?:\(|$)/.exec(trimmed);
    if (m?.[1] && !m[1].startsWith('#')) models.push(m[1]);
  }
  return [...new Set(models)];
}

async function probeFreehandModels(bin) {
  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      timeout: 6000,
      maxBuffer: 256 * 1024
    });
    return parseFreehandModels(stdout);
  } catch {
    return [];
  }
}

export async function detectCapabilities(binOverrides = {}, { includeModels = false } = {}) {
  const bins = resolveBinaries(binOverrides);
  const [copilot, claude, codex, freehand, rtk, graphify] = await Promise.all([
    probeBinary(bins.copilot),
    probeBinary(bins.claude),
    probeBinary(bins.codex),
    probeBinary(bins.freehand),
    probeBinary(bins.rtk),
    probeBinary(bins.graphify)
  ]);
  if (includeModels) {
    const [copilotModels, codexModels, freehandModels] = await Promise.all([
      copilot.available ? probeCopilotModels(bins.copilot) : [],
      codex.available ? probeCodexModels(bins.codex) : [],
      freehand.available ? probeFreehandModels(bins.freehand) : []
    ]);
    if (copilot.available) copilot.models = copilotModels;
    if (codex.available) codex.models = codexModels;
    if (freehand.available) freehand.models = freehandModels;
  }
  return { copilot, claude, codex, freehand, rtk, graphify };
}

export async function resolveBaseCommit(repo, baseRef = 'HEAD', gitBin = 'git') {
  try {
    const st = await stat(repo);
    if (!st.isDirectory()) throw new Error(`Repository path is not a directory: ${repo}`);
  } catch (e) {
    throw new Error(`Repository not found: ${repo} (${e.message})`, { cause: e });
  }
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ['-C', repo, 'rev-parse', '--verify', `${baseRef}^{commit}`],
      { timeout: 10000 }
    );
    return stdout.trim();
  } catch (e) {
    throw new Error(
      `Cannot resolve git ref "${baseRef}" in ${repo}: ${(e.stderr || e.message).trim()}`,
      { cause: e }
    );
  }
}

function insertExperimentRuns(db, id, spec, { now = Date.now(), refPatch = '' } = {}) {
  if (spec.mode === 'replay' && spec.source?.includeOriginal !== false) {
    const hist = lookupBranchHistory(db, spec.repo, spec.source.sourceBranch);
    const refLabel =
      spec.source.kind === 'pr' && spec.source.prId
        ? `Original PR #${spec.source.prId}`
        : `Original (${spec.source.sourceBranch || 'branch'})`;
    const needRefVerify = Boolean(
      spec.source.verifyOriginal && spec.verifyCmd && spec.source.targetSha
    );
    db.prepare(
      `INSERT INTO experiment_runs(
        id,experiment_id,variant_id,variant_label,is_baseline,is_reference,repeat_index,order_index,
        config_json,status,started_at,finished_at,duration_ms,
        input_tokens,cached_tokens,output_tokens,reasoning_tokens,total_tokens,est_cost_usd,turns,
        diff_files,diff_added,diff_deleted,diff_overlap_pct,diff_patch
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      randomUUID().slice(0, 12),
      id,
      'reference',
      refLabel,
      1,
      1,
      0,
      -1,
      JSON.stringify({ id: 'reference', label: refLabel, isReference: true, agent: 'original' }),
      needRefVerify ? 'queued' : 'done',
      now,
      needRefVerify ? null : now,
      hist?.durationMs ?? null,
      hist?.input ?? 0,
      hist?.cached ?? 0,
      hist?.output ?? 0,
      hist?.reasoning ?? 0,
      hist?.total ?? 0,
      hist?.estCostUsd ?? null,
      hist?.turns ?? 0,
      spec.source.diffFiles || 0,
      spec.source.diffAdded || 0,
      spec.source.diffDeleted || 0,
      100,
      refPatch
    );
  }

  const schedule = buildRunSchedule(spec.variants, spec.repeats);
  const insRun = db.prepare(
    `INSERT INTO experiment_runs(id,experiment_id,variant_id,variant_label,is_baseline,repeat_index,order_index,config_json,status)
     VALUES(?,?,?,?,?,?,?,?,?)`
  );
  for (const item of schedule) {
    insRun.run(
      randomUUID().slice(0, 12),
      id,
      item.variant.id,
      item.variant.label,
      spec.mode === 'replay' && spec.source?.includeOriginal !== false
        ? 0
        : item.variant.isBaseline
          ? 1
          : 0,
      item.repeatIndex,
      item.orderIndex,
      JSON.stringify(item.variant),
      'queued'
    );
  }
}

export function createExperimentRecord(db, spec, baseSha, { status = 'queued' } = {}) {
  const id = randomUUID().slice(0, 12);
  const now = Date.now();
  const storedSource = spec.mode === 'replay' ? { ...spec.source } : {};
  const refPatch = storedSource.diffPatch || '';
  delete storedSource.diffPatch;
  const initialStatus = status === 'draft' ? 'draft' : 'queued';

  db.prepare(
    `INSERT INTO experiments(id,name,mode,repo,base_ref,base_sha,prompt,setup_cmd,verify_cmd,repeats,concurrency,verify_retries,timeout_sec,idle_timeout_sec,keep_worktrees,variants_json,judge_json,source_json,arena_config_json,status,error,created_at,finished_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
  ).run(
    id,
    spec.name,
    spec.mode || 'ab',
    spec.repo,
    spec.baseRef,
    baseSha,
    spec.prompt,
    spec.setupCmd,
    spec.verifyCmd,
    spec.repeats,
    spec.concurrency ?? 1,
    clampVerifyRetries(spec.verifyRetries, 3),
    spec.timeoutSec,
    clampIdleTimeoutSec(spec.idleTimeoutSec, 0),
    spec.keepWorktrees ? 1 : 0,
    JSON.stringify(spec.variants),
    JSON.stringify(spec.judge),
    JSON.stringify(storedSource),
    JSON.stringify(spec.arena || { enabled: false }),
    initialStatus,
    '',
    now
  );

  if (spec.setupCmd || spec.verifyCmd) {
    saveRepoPrefs(db, spec.repo, { setupCmd: spec.setupCmd, verifyCmd: spec.verifyCmd });
  }

  insertExperimentRuns(db, id, spec, { now, refPatch });
  return getExperiment(db, id);
}

export function updateExperimentRecord(db, id, spec, baseSha, { rerun = false } = {}) {
  const existing = db.prepare('SELECT id, status FROM experiments WHERE id=?').get(id);
  if (!existing) return null;

  const now = Date.now();
  const rebuildRuns = rerun || existing.status === 'draft';
  const storedSource = spec.mode === 'replay' ? { ...spec.source } : {};
  let refPatch = storedSource.diffPatch || '';
  delete storedSource.diffPatch;

  if (rebuildRuns && spec.mode === 'replay' && !refPatch) {
    const prevRef = db
      .prepare(
        'SELECT diff_patch FROM experiment_runs WHERE experiment_id=? AND is_reference=1 LIMIT 1'
      )
      .get(id);
    if (prevRef?.diff_patch) refPatch = prevRef.diff_patch;
  }

  const cols = [
    spec.name,
    spec.mode || 'ab',
    spec.repo,
    spec.baseRef,
    baseSha,
    spec.prompt,
    spec.setupCmd,
    spec.verifyCmd,
    spec.repeats,
    spec.concurrency ?? 1,
    clampVerifyRetries(spec.verifyRetries, 3),
    spec.timeoutSec,
    clampIdleTimeoutSec(spec.idleTimeoutSec, 0),
    spec.keepWorktrees ? 1 : 0,
    JSON.stringify(spec.variants),
    JSON.stringify(spec.judge),
    JSON.stringify(storedSource),
    JSON.stringify(spec.arena || { enabled: false }),
    id
  ];

  db.exec('BEGIN');
  try {
    if (rebuildRuns) {
      const nextStatus = rerun ? 'queued' : 'draft';
      db.prepare(
        `UPDATE experiments
         SET name=?, mode=?, repo=?, base_ref=?, base_sha=?, prompt=?, setup_cmd=?, verify_cmd=?,
             repeats=?, concurrency=?, verify_retries=?, timeout_sec=?, idle_timeout_sec=?, keep_worktrees=?,
             variants_json=?, judge_json=?, source_json=?, arena_config_json=?,
             arena_result_json=NULL, status=?, cancel_requested=0, error='', finished_at=NULL
         WHERE id=?`
      ).run(...cols.slice(0, -1), nextStatus, id);
      db.prepare('DELETE FROM experiment_runs WHERE experiment_id=?').run(id);
      insertExperimentRuns(db, id, spec, { now, refPatch });
    } else {
      db.prepare(
        `UPDATE experiments
         SET name=?, mode=?, repo=?, base_ref=?, base_sha=?, prompt=?, setup_cmd=?, verify_cmd=?,
             repeats=?, concurrency=?, verify_retries=?, timeout_sec=?, idle_timeout_sec=?, keep_worktrees=?,
             variants_json=?, judge_json=?, source_json=?, arena_config_json=?
         WHERE id=?`
      ).run(...cols);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  if (spec.setupCmd || spec.verifyCmd) {
    saveRepoPrefs(db, spec.repo, { setupCmd: spec.setupCmd, verifyCmd: spec.verifyCmd });
  }

  return getExperiment(db, id);
}

export function startExperimentRecord(db, id, { reset = false } = {}) {
  const exp = getExperiment(db, id);
  if (!exp) return null;
  if (exp.status === 'running' || exp.status === 'queued') {
    const err = new Error(`Experiment is already ${exp.status}`);
    err.status = 409;
    throw err;
  }
  if (exp.status !== 'draft' && !reset) {
    const err = new Error(`Experiment is ${exp.status}, not a draft (pass reset to re-run)`);
    err.status = 409;
    throw err;
  }

  const now = Date.now();
  const rebuild = reset || !exp.runs.some((r) => r.status === 'queued');
  let refPatch = '';
  if (rebuild && exp.mode === 'replay') {
    const prevRef = db
      .prepare(
        'SELECT diff_patch FROM experiment_runs WHERE experiment_id=? AND is_reference=1 LIMIT 1'
      )
      .get(id);
    if (prevRef?.diff_patch) refPatch = prevRef.diff_patch;
  }

  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE experiments
       SET status='queued', cancel_requested=0, error='', finished_at=NULL${rebuild ? ', arena_result_json=NULL' : ''}
       WHERE id=?`
    ).run(id);
    if (rebuild) {
      db.prepare('DELETE FROM experiment_runs WHERE experiment_id=?').run(id);
      insertExperimentRuns(
        db,
        id,
        {
          name: exp.name,
          mode: exp.mode || 'ab',
          repo: exp.repo,
          baseRef: exp.base_ref,
          prompt: exp.prompt,
          setupCmd: exp.setup_cmd,
          verifyCmd: exp.verify_cmd,
          idleTimeoutSec: exp.idle_timeout_sec,
          repeats: exp.repeats,
          concurrency: exp.concurrency,
          verifyRetries: exp.verify_retries,
          timeoutSec: exp.timeout_sec,
          keepWorktrees: exp.keep_worktrees,
          variants: exp.variants || [],
          judge: exp.judge || { enabled: false },
          source: exp.source || {},
          arena: exp.arena || { enabled: false }
        },
        { now, refPatch }
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  return getExperiment(db, id);
}

export function appendRepeatRound(db, experimentId) {
  const exp = getExperiment(db, experimentId);
  if (!exp) return null;
  const maxRow = db
    .prepare(
      'SELECT COALESCE(MAX(repeat_index), -1) AS maxRep, COALESCE(MAX(order_index), -1) AS maxOrd FROM experiment_runs WHERE experiment_id=?'
    )
    .get(experimentId);
  const nextRep = (maxRow?.maxRep ?? -1) + 1;
  let nextOrd = (maxRow?.maxOrd ?? -1) + 1;
  const variants = exp.variants || [];
  const offset = variants.length ? nextRep % variants.length : 0;
  const insRun = db.prepare(
    `INSERT INTO experiment_runs(id,experiment_id,variant_id,variant_label,is_baseline,repeat_index,order_index,config_json,status)
     VALUES(?,?,?,?,?,?,?,?,?)`
  );
  for (let i = 0; i < variants.length; i++) {
    const v = variants[(i + offset) % variants.length];
    insRun.run(
      randomUUID().slice(0, 12),
      experimentId,
      v.id,
      v.label,
      v.isBaseline ? 1 : 0,
      nextRep,
      nextOrd++,
      JSON.stringify(v),
      'queued'
    );
  }
  db.prepare(
    'UPDATE experiments SET repeats=?, status=?, cancel_requested=0, finished_at=NULL WHERE id=?'
  ).run(nextRep + 1, 'queued', experimentId);
  return getExperiment(db, experimentId);
}

export function spawnManaged(
  cmd,
  args,
  {
    cwd,
    env,
    timeoutMs = 600000,
    idleTimeoutMs = 0,
    signal,
    onLine,
    killGraceMs = 4000,
    maxStdoutBytes = MAX_STORE_BYTES,
    maxStderrBytes = MAX_STORE_BYTES
  } = {}
) {
  return new Promise((resolve, reject) => {
    const useGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: useGroup,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      return reject(err);
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outBuf = '';
    let errBuf = '';
    let timedOut = false;
    let idleTimedOut = false;
    let aborted = false;
    let settled = false;
    let graceTimer = null;
    let idleTimer = null;

    const killTree = (sig) => {
      if (!child.pid) return;
      try {
        if (useGroup) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    };

    const terminate = () => {
      killTree('SIGTERM');
      if (!graceTimer) {
        graceTimer = setTimeout(() => killTree('SIGKILL'), killGraceMs);
        graceTimer.unref();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate();
          }, timeoutMs)
        : null;
    if (timer) timer.unref();

    const resetIdleTimer = () => {
      if (!(idleTimeoutMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        timedOut = true;
        terminate();
      }, idleTimeoutMs);
      idleTimer.unref();
    };
    resetIdleTimer();

    const feed = (chunk, stream) => {
      resetIdleTimer();
      const text = chunk.toString('utf8');
      if (stream === 'stdout') {
        if (stdoutBytes < maxStdoutBytes) {
          stdout += text;
          stdoutBytes += chunk.length;
        }
        outBuf += text;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const l of lines) {
          if (l && onLine) onLine(l, 'stdout');
        }
      } else {
        if (stderrBytes < maxStderrBytes) {
          stderr += text;
          stderrBytes += chunk.length;
        }
        errBuf += text;
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() ?? '';
        for (const l of lines) {
          if (l && onLine) onLine(l, 'stderr');
        }
      }
    };

    child.stdout.on('data', (c) => feed(c, 'stdout'));
    child.stderr.on('data', (c) => feed(c, 'stderr'));

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outBuf && onLine) onLine(outBuf, 'stdout');
      if (errBuf && onLine) onLine(errBuf, 'stderr');
      resolve({
        exitCode: code,
        exitSignal,
        stdout,
        stderr,
        timedOut,
        idleTimedOut,
        aborted
      });
    });
  });
}

async function copyIfExists(src, dst) {
  try {
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(src, dst);
    return true;
  } catch {
    return false;
  }
}

async function copyDirIfExists(src, dst) {
  try {
    await cp(src, dst, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

async function prepareIsolatedCopilotHome(runTmp, mcpModeOrOpts = 'off') {
  const opts =
    typeof mcpModeOrOpts === 'string'
      ? { mcpMode: mcpModeOrOpts }
      : mcpModeOrOpts && typeof mcpModeOrOpts === 'object'
        ? mcpModeOrOpts
        : {};
  const mcpMode = opts.mcpMode || 'off';
  const home = path.join(runTmp, 'copilot-home');
  await mkdir(home, { recursive: true });
  const srcHome =
    opts.copilotHome || process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
  const userHome = opts.homeDir || os.homedir();
  for (const fname of ['hosts.json', 'auth.json', 'oauth.json', 'credentials.json']) {
    await copyIfExists(path.join(srcHome, fname), path.join(home, fname));
  }
  let cfg = {};
  try {
    const raw = await readFile(path.join(srcHome, 'config.json'), 'utf8');
    const parsed = parseJsoncSafe(raw, null);
    if (parsed && typeof parsed === 'object') cfg = { ...parsed };
  } catch {}

  // Strip global hooks so RTK "off" baselines never inherit user hooks.
  delete cfg.hooks;
  if (opts.disableAllHooks) {
    cfg.disableAllHooks = true;
  }
  if (mcpMode === 'off' || mcpMode === 'select') {
    delete cfg.mcpServers;
    delete cfg.mcp_servers;
  }

  // Trust the isolated worktree so project skills/instructions load without COPILOT_ALLOW_ALL side effects.
  if (opts.wtDir) {
    const prevTrusted = Array.isArray(cfg.trustedFolders) ? cfg.trustedFolders : [];
    cfg.trustedFolders = [...new Set([...prevTrusted, opts.wtDir])];
  }

  // Isolate skills: always exclude ambient personal skill roots unless staged explicitly.
  const personalRoots = getPersonalSkillRoots({ copilotHome: srcHome, homeDir: userHome });
  const skillsCfg = opts.skills && typeof opts.skills === 'object' ? opts.skills : null;
  if (skillsCfg) {
    const ignored = new Set(personalRoots);
    if ((skillsCfg.mode === 'none' || skillsCfg.mode === 'select') && opts.wtDir) {
      for (const r of getRepoSkillRoots(opts.wtDir)) ignored.add(r);
    }
    cfg.ignoredSkillsLocations = [...ignored];
    if (skillsCfg.mode === 'select' && opts.stagedSkillsDir) {
      cfg.skillDirectories = [opts.stagedSkillsDir];
      delete cfg.disabledSkills;
    } else {
      delete cfg.skillDirectories;
      if (
        skillsCfg.mode === 'default' &&
        Array.isArray(skillsCfg.disable) &&
        skillsCfg.disable.length
      ) {
        cfg.disabledSkills = [...skillsCfg.disable];
      } else {
        delete cfg.disabledSkills;
      }
    }
  } else if (opts.wtDir) {
    // Even legacy callers stay isolated from ambient personal skill dirs.
    cfg.ignoredSkillsLocations = personalRoots;
    delete cfg.skillDirectories;
  }

  if (Object.keys(cfg).length) {
    await writeFile(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2));
  }

  if (opts.includePersonalInstructions) {
    await copyIfExists(
      path.join(srcHome, 'copilot-instructions.md'),
      path.join(home, 'copilot-instructions.md')
    );
    await copyDirIfExists(path.join(srcHome, 'instructions'), path.join(home, 'instructions'));
  }

  if (mcpMode === 'default') {
    await copyIfExists(path.join(srcHome, 'mcp-config.json'), path.join(home, 'mcp-config.json'));
    await copyDirIfExists(
      path.join(srcHome, 'mcp-oauth-config'),
      path.join(home, 'mcp-oauth-config')
    );
  } else if (mcpMode === 'select') {
    await copyDirIfExists(
      path.join(srcHome, 'mcp-oauth-config'),
      path.join(home, 'mcp-oauth-config')
    );
    const rawMap =
      opts.rawMcpMap instanceof Map
        ? opts.rawMcpMap
        : await loadRawMcpServerConfigs(opts.repoRoot || opts.wtDir || null, {
            copilotHome: srcHome,
            homeDir: userHome
          });
    const selected = {};
    for (const name of opts.mcpServers || []) {
      if (name === 'github-mcp-server') continue;
      const hit = rawMap.get(name);
      if (hit?.rawConfig) selected[name] = hit.rawConfig;
    }
    await writeFile(
      path.join(home, 'mcp-config.json'),
      JSON.stringify({ mcpServers: selected }, null, 2)
    );
  }
  return home;
}

async function prepareIsolatedCodexHome(runTmp, mcpMode = 'off') {
  const home = path.join(runTmp, 'codex-home');
  await mkdir(home, { recursive: true });
  const srcHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  await copyIfExists(path.join(srcHome, 'auth.json'), path.join(home, 'auth.json'));
  if (mcpMode === 'default') {
    await copyIfExists(path.join(srcHome, 'config.toml'), path.join(home, 'config.toml'));
    await copyIfExists(
      path.join(srcHome, '.credentials.json'),
      path.join(home, '.credentials.json')
    );
  }
  return home;
}

async function prepareIsolatedFreehandHome(runTmp, mcpMode = 'off') {
  const home = path.join(runTmp, 'freehand-home');
  await mkdir(home, { recursive: true });
  const srcHome = process.env.FREEHAND_HOME ?? path.join(os.homedir(), '.freehand');
  await copyIfExists(path.join(srcHome, 'auth.json'), path.join(home, 'auth.json'));
  await copyIfExists(path.join(srcHome, 'models.json'), path.join(home, 'models.json'));
  try {
    const rawCfg = await readFile(path.join(srcHome, 'config.json'), 'utf8');
    const cfg = parseJsonSafe(rawCfg, {});
    if (cfg && typeof cfg === 'object') {
      if (mcpMode === 'off') {
        delete cfg.mcp_servers;
      }
      await writeFile(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2));
    }
  } catch {}
  return home;
}

async function discoverClaudeMcpServerNames(wtDir) {
  const names = new Set();
  const addFrom = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const key of Object.keys(obj)) {
      const clean = key.replace(/[^A-Za-z0-9_-]/g, '_');
      if (clean) names.add(clean);
    }
  };
  const claudeJsonPath = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(os.homedir(), '.claude.json');
  try {
    const cfg = parseJsonSafe(await readFile(claudeJsonPath, 'utf8'), null);
    addFrom(cfg?.mcpServers);
    if (wtDir && cfg?.projects && typeof cfg.projects === 'object') {
      addFrom(cfg.projects[wtDir]?.mcpServers);
    }
  } catch {}
  if (wtDir) {
    try {
      const proj = parseJsonSafe(await readFile(path.join(wtDir, '.mcp.json'), 'utf8'), null);
      addFrom(proj?.mcpServers);
    } catch {}
  }
  return [...names];
}

async function snapshotFiles(wtDir, relPaths) {
  const entries = await Promise.all(
    relPaths.map(async (rel) => {
      const abs = path.join(wtDir, rel);
      try {
        const buf = await readFile(abs);
        return [rel, { existed: true, bytes: buf, hash: sha256(buf) }];
      } catch {
        return [rel, { existed: false, bytes: null, hash: null }];
      }
    })
  );
  return new Map(entries);
}

const WORKTREE_SKILL_RE = /(?:^|\/)\.(?:github|agents|claude)\/skills\/.+/i;
const WORKTREE_README_RE = /(?:^|\/)README\.md$/i;

async function discoverStripConfigPaths(wtDir, variant, gitBin = 'git') {
  const stripInstr = variant.instructions === 'none';
  const stripSkills = variant.skills?.mode === 'none';
  if (!stripInstr && !stripSkills) return [];
  try {
    const { stdout } = await execFileAsync(gitBin, ['-C', wtDir, 'ls-files', '-z'], {
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024
    });
    const matched = [];
    for (const rel of stdout.split('\0')) {
      if (!rel) continue;
      if (
        stripInstr &&
        (classifyConfigPath(rel)?.kind === 'instruction' || WORKTREE_README_RE.test(rel))
      ) {
        matched.push(rel);
      } else if (stripSkills && WORKTREE_SKILL_RE.test(rel)) {
        matched.push(rel);
      }
    }
    return matched;
  } catch {
    return [];
  }
}

export async function applyVariantHarness(
  wtDir,
  runTmp,
  variant,
  bins,
  signal,
  { configSnapshot = null, discoveredSkills = [], repoRoot = null } = {}
) {
  const gitBin = bins?.git || 'git';
  const overlayEntries = [];
  if (configSnapshot && Array.isArray(configSnapshot.entries)) {
    for (const entry of configSnapshot.entries) {
      if (entry.kind === 'instruction' && variant.instructions === 'working-tree') {
        overlayEntries.push(entry);
      } else if (entry.kind === 'skill' && variant.skills?.useWorkingTree) {
        overlayEntries.push(entry);
      }
    }
  }

  const stripPaths = await discoverStripConfigPaths(wtDir, variant, gitBin);
  const candidatePaths = [
    ...new Set([...RTK_CANDIDATE_FILES, ...overlayEntries.map((e) => e.relPath), ...stripPaths])
  ];
  const before = await snapshotFiles(wtDir, candidatePaths);
  const env = { ...process.env };

  // Physically strip project instruction / skill files when disabled so agents cannot discover and read them on disk.
  if (stripPaths.length) {
    await execFileAsync(
      gitBin,
      [
        '--literal-pathspecs',
        '-C',
        wtDir,
        'update-index',
        '--assume-unchanged',
        '--',
        ...stripPaths
      ],
      { timeout: 10000 }
    ).catch(() => {});
    for (const rel of stripPaths) {
      await rm(path.join(wtDir, rel), { force: true });
    }
  }

  // Apply snapshotted working-tree overlays (modified, added, untracked, or deleted).
  const appliedOverlays = [];
  for (const entry of overlayEntries) {
    const abs = path.join(wtDir, entry.relPath);
    if (entry.deleted) {
      await rm(abs, { force: true });
      appliedOverlays.push({ relPath: entry.relPath, kind: entry.kind, deleted: true });
    } else if (entry.bytes) {
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, entry.bytes);
      appliedOverlays.push({
        relPath: entry.relPath,
        kind: entry.kind,
        hash: entry.hash ? entry.hash.slice(0, 12) : null
      });
    }
  }

  if (variant.rtk === 'on' || variant.rtk === 'ultra') {
    const rtkArgs = ['init'];
    if (variant.agent === 'copilot') rtkArgs.push('--copilot');
    else if (variant.agent === 'codex') rtkArgs.push('--codex');
    else rtkArgs.push('--auto-patch');
    if (variant.rtk === 'ultra') rtkArgs.push('--ultra-compact');

    const res = await spawnManaged(bins.rtk, rtkArgs, {
      cwd: wtDir,
      env,
      timeoutMs: 30000,
      signal
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `rtk init failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`
      );
    }
  }

  let customInstrDir = null;
  if (variant.instructions === 'custom' && variant.customInstructions) {
    if (variant.agent === 'copilot') {
      customInstrDir = path.join(runTmp, 'custom-instructions');
      const ghInstrDir = path.join(customInstrDir, '.github', 'instructions');
      await mkdir(ghInstrDir, { recursive: true });
      await writeFile(
        path.join(ghInstrDir, 'custom.instructions.md'),
        `---\napplyTo: '**'\n---\n${variant.customInstructions}\n`,
        'utf8'
      );
    } else if (variant.agent === 'codex') {
      const agentsPath = path.join(wtDir, 'AGENTS.md');
      let existing = '';
      try {
        existing = await readFile(agentsPath, 'utf8');
      } catch {}
      const block = `\n${HARNESS_START}\n${variant.customInstructions}\n${HARNESS_END}\n`;
      await writeFile(agentsPath, existing + block, 'utf8');
    }
  }

  let graphifyDirCreated = false;
  if (variant.graphify === 'on') {
    const wtGraphDir = path.join(wtDir, 'graphify-out');
    const wtGraphJson = path.join(wtGraphDir, 'graph.json');
    if (!existsSync(wtGraphJson)) {
      const srcGraphDir = repoRoot ? path.join(repoRoot, 'graphify-out') : null;
      const srcGraphJson = srcGraphDir ? path.join(srcGraphDir, 'graph.json') : null;
      if (srcGraphJson && existsSync(srcGraphJson)) {
        await mkdir(wtGraphDir, { recursive: true });
        await copyFile(srcGraphJson, wtGraphJson);
        await copyIfExists(
          path.join(srcGraphDir, 'GRAPH_REPORT.md'),
          path.join(wtGraphDir, 'GRAPH_REPORT.md')
        );
        await copyDirIfExists(path.join(srcGraphDir, 'wiki'), path.join(wtGraphDir, 'wiki'));
      } else {
        const res = await spawnManaged(bins?.graphify || 'graphify', ['update', '.'], {
          cwd: wtDir,
          env,
          timeoutMs: 180000,
          signal
        });
        if (res.exitCode !== 0) {
          throw new Error(
            `graphify update failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`
          );
        }
      }
      graphifyDirCreated = true;
    }

    if (variant.agent === 'copilot' || variant.agent === 'codex' || variant.agent === 'freehand') {
      const agentsPath = path.join(wtDir, 'AGENTS.md');
      let existing = '';
      try {
        existing = await readFile(agentsPath, 'utf8');
      } catch {}
      const block = `\n${HARNESS_START}\n${GRAPHIFY_INSTRUCTIONS_BLOCK}\n${HARNESS_END}\n`;
      await writeFile(agentsPath, existing + block, 'utf8');
      if (before.get('AGENTS.md')?.existed) {
        await execFileAsync(
          gitBin,
          [
            '--literal-pathspecs',
            '-C',
            wtDir,
            'update-index',
            '--assume-unchanged',
            '--',
            'AGENTS.md'
          ],
          { timeout: 10000 }
        ).catch(() => {});
      }
    }
  }

  // Stage exact allowlisted skills into runTmp/skills when skills.mode === 'select'.
  let stagedSkillsDir = null;
  const stagedSkillNames = [];
  if (variant.agent === 'copilot' && variant.skills?.mode === 'select') {
    stagedSkillsDir = path.join(runTmp, 'skills');
    await mkdir(stagedSkillsDir, { recursive: true });
    const byKey = new Map();
    for (const sk of discoveredSkills || []) {
      byKey.set(String(sk.name || '').toLowerCase(), sk);
      if (sk.dirName) byKey.set(String(sk.dirName).toLowerCase(), sk);
    }
    for (const wanted of variant.skills.enable || []) {
      const sk = byKey.get(String(wanted).toLowerCase());
      if (!sk) continue;
      // For repo skills, prefer the worktree copy (which already has HEAD or working-tree overlay applied).
      let srcDir = sk.dir;
      if (sk.source === 'repo' && sk.relDir) {
        const wtSkillDir = path.join(wtDir, sk.relDir);
        try {
          if ((await stat(wtSkillDir)).isDirectory()) srcDir = wtSkillDir;
        } catch {}
      }
      const dstName = sk.dirName || sk.name.replace(/[^A-Za-z0-9._-]/g, '_');
      const ok = await copyDirIfExists(srcDir, path.join(stagedSkillsDir, dstName));
      if (ok) stagedSkillNames.push(sk.name);
    }
  }

  const stripSet = new Set(stripPaths);
  const assumeUnchangedSet = new Set(stripPaths);
  if (
    variant.graphify === 'on' &&
    (variant.agent === 'copilot' || variant.agent === 'codex' || variant.agent === 'freehand') &&
    before.get('AGENTS.md')?.existed
  ) {
    assumeUnchangedSet.add('AGENTS.md');
  }
  const after = await snapshotFiles(wtDir, candidatePaths);
  const harnessRecords = [];
  for (const rel of candidatePaths) {
    const b = before.get(rel);
    const a = after.get(rel);
    if (!a.existed && b.existed) {
      harnessRecords.push({
        rel,
        existed: true,
        originalBytes: b.bytes,
        postSetupHash: null,
        deletedByHarness: true,
        assumeUnchanged: assumeUnchangedSet.has(rel)
      });
      continue;
    }
    if (!a.existed) continue;
    if (!b.existed || b.hash !== a.hash || stripSet.has(rel)) {
      harnessRecords.push({
        rel,
        existed: b.existed,
        originalBytes: b.bytes,
        postSetupHash: a.hash,
        deletedByHarness: false,
        assumeUnchanged: assumeUnchangedSet.has(rel)
      });
    }
  }

  if (graphifyDirCreated) {
    harnessRecords.push({
      rel: 'graphify-out',
      isDir: true,
      existed: false,
      originalBytes: null,
      postSetupHash: null,
      deletedByHarness: false
    });
  }

  const configSnapshotMeta = {
    instructions: variant.instructions || 'project',
    includePersonalInstructions: Boolean(variant.includePersonalInstructions),
    graphify: variant.graphify || 'off',
    skillsMode: variant.skills?.mode || 'default',
    skillsEnabled:
      variant.skills?.mode === 'select'
        ? stagedSkillNames.length
          ? stagedSkillNames
          : variant.skills.enable || []
        : [],
    skillsUseWorkingTree: Boolean(variant.skills?.useWorkingTree),
    mcp: variant.mcp || 'off',
    mcpServers: variant.mcp === 'select' ? variant.mcpServers || [] : [],
    overlaidFiles: appliedOverlays,
    ...(stripPaths.length ? { strippedFiles: stripPaths } : {})
  };

  return { harnessRecords, customInstrDir, stagedSkillsDir, configSnapshotMeta };
}

export async function restoreHarnessFiles(wtDir, harnessRecords, gitBin = 'git') {
  const restoredDeleted = [];
  for (const rec of harnessRecords) {
    const abs = path.join(wtDir, rec.rel);
    if (rec.isDir && !rec.existed) {
      await rm(abs, { recursive: true, force: true });
      continue;
    }
    if (rec.deletedByHarness) {
      let existsNow = false;
      try {
        await stat(abs);
        existsNow = true;
      } catch {}
      // Only restore if the agent did not re-create the file itself.
      if (!existsNow && rec.originalBytes) {
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, rec.originalBytes);
      }
      restoredDeleted.push(rec.rel);
      continue;
    }
    if (rec.assumeUnchanged) restoredDeleted.push(rec.rel);
    let curBuf;
    try {
      curBuf = await readFile(abs);
    } catch {
      continue;
    }
    const curHash = sha256(curBuf);
    if (!rec.existed) {
      if (
        curHash === rec.postSetupHash ||
        rec.rel === 'RTK.md' ||
        rec.rel === '.github/hooks/rtk-rewrite.json'
      ) {
        await rm(abs, { force: true });
      }
      continue;
    }
    if (curHash === rec.postSetupHash) {
      await writeFile(abs, rec.originalBytes);
    } else {
      const text = curBuf.toString('utf8');
      const startIdx = text.indexOf(HARNESS_START);
      const endIdx = text.indexOf(HARNESS_END);
      if (startIdx !== -1 && endIdx > startIdx) {
        const cleaned = (text.slice(0, startIdx) + text.slice(endIdx + HARNESS_END.length)).replace(
          /^\n+|\n+$/g,
          '\n'
        );
        await writeFile(abs, cleaned, 'utf8');
      }
    }
  }
  if (restoredDeleted.length) {
    await execFileAsync(
      gitBin,
      [
        '--literal-pathspecs',
        '-C',
        wtDir,
        'update-index',
        '--no-assume-unchanged',
        '--',
        ...restoredDeleted
      ],
      { timeout: 10000 }
    ).catch(() => {});
  }
}

export async function buildAgentInvocation(
  variant,
  prompt,
  { wtDir, runTmp, customInstrDir, stagedSkillsDir = null, rawMcpMap = null, repoRoot = null, bins }
) {
  const env = { ...process.env };
  const usageFile = path.join(runTmp, 'usage.json');
  const effectiveModel = normalizeModelForAgent(variant.agent, variant.model);

  if (variant.agent === 'copilot') {
    const copilotHome = await prepareIsolatedCopilotHome(runTmp, {
      mcpMode: variant.mcp || 'off',
      mcpServers: variant.mcpServers || [],
      rawMcpMap,
      repoRoot: repoRoot || wtDir,
      wtDir,
      skills: variant.skills || { mode: 'default', enable: [], disable: [], useWorkingTree: false },
      stagedSkillsDir,
      disableAllHooks: variant.rtk === 'off',
      includePersonalInstructions: Boolean(variant.includePersonalInstructions)
    });
    env.COPILOT_HOME = copilotHome;
    env.COPILOT_AUTO_UPDATE = 'false';
    if (variant.rtk !== 'off') {
      // Exact "true" trusts the worktree so .github/hooks/rtk-rewrite.json runs non-interactively.
      env.COPILOT_ALLOW_ALL = 'true';
    }
    if (customInstrDir) {
      env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS = customInstrDir;
    }
    const args = [
      `--prompt=${prompt}`,
      '--output-format',
      'json',
      '--usage-output-file',
      usageFile,
      '--no-ask-user',
      '--no-auto-update',
      '--no-remote',
      '--allow-all-tools',
      '--deny-tool',
      'shell(git push:*)'
    ];
    if (effectiveModel) args.push('--model', effectiveModel);
    if (variant.effort && variant.effort !== 'default') {
      args.push('--reasoning-effort', variant.effort);
    }
    if (variant.instructions === 'none' && variant.graphify !== 'on') {
      args.push('--no-custom-instructions');
    }
    const wantBuiltinMcp =
      variant.mcp === 'default' ||
      (variant.mcp === 'select' && (variant.mcpServers || []).includes('github-mcp-server'));
    if (!wantBuiltinMcp) args.push('--disable-builtin-mcps');
    return { bin: bins.copilot, args, env, usageFile, isolatedHome: copilotHome };
  }

  if (variant.agent === 'claude') {
    const allowedTools = ['Bash', 'Edit', 'Read', 'Write', 'Glob', 'Grep'];
    if (variant.mcp === 'default') {
      // Claude Code ignores unanchored "mcp__*" globs, so allow each configured server explicitly.
      for (const server of await discoverClaudeMcpServerNames(wtDir)) {
        allowedTools.push(`mcp__${server}__*`);
      }
    }
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      allowedTools.join(' '),
      '--disallowedTools',
      'Bash(git push:*)'
    ];
    if (effectiveModel) args.push('--model', effectiveModel);
    if (variant.effort && variant.effort !== 'default') {
      const claudeEffort = variant.effort === 'xhigh' ? 'high' : variant.effort;
      args.push('--effort', claudeEffort);
    }
    // Never include "user" setting source so ~/.claude/settings.json RTK hooks cannot leak.
    const sources = variant.instructions === 'none' && variant.rtk === 'off' ? 'local' : 'project';
    args.push('--setting-sources', sources);
    const claudeAppendParts = [];
    if (variant.instructions === 'custom' && variant.customInstructions) {
      claudeAppendParts.push(variant.customInstructions);
    }
    if (variant.graphify === 'on') {
      claudeAppendParts.push(GRAPHIFY_INSTRUCTIONS_BLOCK);
    }
    if (claudeAppendParts.length) {
      args.push('--append-system-prompt', claudeAppendParts.join('\n\n'));
    }
    if (variant.mcp === 'off') {
      args.push('--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}');
    } else {
      args.push('--settings', '{"enableAllProjectMcpServers":true}');
    }
    args.push('--', prompt);
    return { bin: bins.claude, args, env, usageFile: null, isolatedHome: null };
  }

  if (variant.agent === 'freehand') {
    const freehandHome = await prepareIsolatedFreehandHome(runTmp, variant.mcp);
    env.FREEHAND_HOME = freehandHome;
    const args = ['-p', prompt, '--json'];
    if (effectiveModel) args.push('--model', effectiveModel);
    if (variant.effort && variant.effort !== 'default') {
      args.push('--effort', variant.effort);
    }
    return { bin: bins.freehand, args, env, usageFile: null, isolatedHome: freehandHome };
  }

  // Codex CLI
  const codexHome = await prepareIsolatedCodexHome(runTmp, variant.mcp);
  env.CODEX_HOME = codexHome;
  const args = [
    'exec',
    '--json',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
    '-C',
    wtDir
  ];
  if (effectiveModel) args.push('-m', effectiveModel);
  if (variant.effort && variant.effort !== 'default') {
    args.push('-c', `model_reasoning_effort=${variant.effort}`);
  }
  if (variant.instructions === 'none' && variant.graphify !== 'on') {
    args.push('-c', 'project_doc_max_bytes=0');
  }
  if (variant.mcp === 'off') args.push('-c', 'mcp_servers={}');
  args.push('--', prompt);
  return { bin: bins.codex, args, env, usageFile: null, isolatedHome: codexHome };
}

function extractCopilotCredits(u, container = null) {
  const nano =
    u?.copilotUsage?.totalNanoAiu ??
    u?.totalNanoAiu ??
    container?.totalNanoAiu ??
    container?.accountingSnapshot?.totalNanoAiu;
  if (Number.isFinite(nano) && nano >= 0) return nano / 1e9;
  const direct = u?.copilotCredits ?? container?.copilotCredits ?? u?.credits;
  if (Number.isFinite(direct) && direct >= 0) return direct;
  return null;
}

export function extractTelemetryFromLines(agent, lines, modelHint = 'unknown') {
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  let turns = 0;
  let toolCalls = 0;
  let nativeCost = null;
  let credits = 0;
  let hasCredits = false;
  let resolvedModel = modelHint || 'unknown';
  let sessionId = null;

  for (const raw of lines) {
    const obj = parseJsonSafe(raw);
    if (!obj || typeof obj !== 'object') continue;

    if (agent === 'claude') {
      if (obj.session_id && !sessionId) sessionId = String(obj.session_id);
      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        for (const blk of obj.message.content) {
          if (blk?.type === 'tool_use') toolCalls++;
        }
        if (obj.message.model) resolvedModel = obj.message.model;
      } else if (obj.type === 'result') {
        const u = obj.usage || {};
        const cacheRead = num(u.cache_read_input_tokens);
        const cacheCreate = num(u.cache_creation_input_tokens);
        const baseIn = num(u.input_tokens);
        input = baseIn + cacheRead + cacheCreate;
        cached = Math.min(input, cacheRead);
        output = num(u.output_tokens);
        reasoning = Math.min(output, num(u.reasoning_tokens));
        turns = num(obj.num_turns) || turns;
        if (Number.isFinite(obj.total_cost_usd)) nativeCost = Number(obj.total_cost_usd);
        if (obj.modelUsage && typeof obj.modelUsage === 'object') {
          const models = Object.keys(obj.modelUsage);
          if (models.length) resolvedModel = models[0];
        }
      }
    } else if (agent === 'copilot') {
      const d = obj.data && typeof obj.data === 'object' ? obj.data : obj;
      if (obj.type === 'session.start' && d.sessionId) sessionId = String(d.sessionId);
      if (obj.type === 'assistant.turn_end' || obj.type === 'turn.completed') turns++;
      if (obj.type === 'tool.execution_start' || obj.type === 'tool_call') toolCalls++;
      if (obj.type === 'session.usage_record' && d.usage) {
        const u = d.usage;
        const inp = num(u.inputTokens ?? u.input_tokens);
        const out = num(u.outputTokens ?? u.output_tokens);
        input += inp;
        cached += Math.min(inp, num(u.cacheReadTokens ?? u.cached_input_tokens));
        output += out;
        reasoning += Math.min(out, num(u.reasoningTokens ?? u.reasoning_output_tokens));
        const cr = extractCopilotCredits(u, d);
        if (cr !== null) {
          credits += cr;
          hasCredits = true;
        }
        if (u.model || u.responseModel) resolvedModel = u.model || u.responseModel;
      } else if (obj.type === 'result' && obj.usage) {
        const u = obj.usage;
        input = num(u.inputTokens ?? u.input_tokens);
        cached = Math.min(input, num(u.cacheReadTokens ?? u.cached_input_tokens));
        output = num(u.outputTokens ?? u.output_tokens);
        reasoning = Math.min(output, num(u.reasoningTokens ?? u.reasoning_output_tokens));
        const cr = extractCopilotCredits(u, obj);
        if (cr !== null) {
          credits = cr;
          hasCredits = true;
        }
      }
    } else if (agent === 'freehand') {
      const kind = obj.kind || obj.type;
      if (obj.session_id && !sessionId) sessionId = String(obj.session_id);
      if (kind === 'tool_start' || kind === 'tool_call') toolCalls++;
      if (kind === 'model_call') {
        turns++;
        const inp = num(obj.input_tokens);
        const out = num(obj.output_tokens);
        input += inp;
        cached += Math.min(inp, num(obj.cached_tokens));
        output += out;
        reasoning += Math.min(out, num(obj.reasoning_tokens));
        if (obj.model || obj.request_model) resolvedModel = obj.model || obj.request_model;
        if (Number.isFinite(obj.cost_usd)) {
          nativeCost = (nativeCost ?? 0) + Number(obj.cost_usd);
        }
      } else if (kind === 'result') {
        const u = obj.usage || obj;
        const inp = num(u.input_tokens);
        const out = num(u.output_tokens);
        if (inp || out) {
          input = inp;
          cached = Math.min(inp, num(u.cached_tokens));
          output = out;
          reasoning = Math.min(out, num(u.reasoning_tokens));
        }
        if (num(obj.turns) || num(obj.model_calls)) turns = num(obj.turns) || num(obj.model_calls);
        if (Number.isFinite(obj.cost_usd)) nativeCost = Number(obj.cost_usd);
        if (obj.model) resolvedModel = obj.model;
      }
    } else if (agent === 'codex') {
      if (obj.thread_id && !sessionId) sessionId = String(obj.thread_id);
      if (
        obj.type === 'item.completed' &&
        (obj.item?.type === 'command_execution' || obj.item?.type === 'mcp_tool_call')
      ) {
        toolCalls++;
      }
      if (obj.type === 'turn.completed') {
        turns++;
        const u = obj.usage || {};
        const inp = num(u.input_tokens);
        const out = num(u.output_tokens);
        input += inp;
        cached += Math.min(inp, num(u.cached_input_tokens));
        output += out;
        reasoning += Math.min(out, num(u.reasoning_output_tokens));
      }
    }
  }

  const total = input + output;
  const estCostUsd =
    nativeCost !== null
      ? nativeCost
      : total > 0
        ? eventCost({ model: resolvedModel, input, cached, output, reasoning }).cost
        : 0;

  return {
    input,
    cached,
    output,
    reasoning,
    total,
    estCostUsd,
    credits: hasCredits ? credits : null,
    turns,
    toolCalls,
    model: resolvedModel,
    sessionId
  };
}

async function readUsageFallback(agent, { usageFile, isolatedHome, modelHint }) {
  if (agent === 'copilot') {
    let fromUsageFile = null;
    if (usageFile) {
      const u = parseJsonSafe(await readFile(usageFile, 'utf8').catch(() => ''), null);
      if (u && typeof u === 'object') {
        const src = u.usage || u.totals || u;
        const inp = num(src.inputTokens ?? src.input_tokens);
        const out = num(src.outputTokens ?? src.output_tokens);
        if (inp || out) {
          const cached = Math.min(
            inp,
            num(src.cacheReadTokens ?? src.cachedInputTokens ?? src.cached_input_tokens)
          );
          const reasoning = Math.min(
            out,
            num(src.reasoningTokens ?? src.reasoningOutputTokens ?? src.reasoning_output_tokens)
          );
          const model = src.model || u.model || modelHint || 'unknown';
          fromUsageFile = {
            input: inp,
            cached,
            output: out,
            reasoning,
            total: inp + out,
            estCostUsd: eventCost({ model, input: inp, cached, output: out, reasoning }).cost,
            credits: extractCopilotCredits(src, u),
            turns: num(src.turns ?? u.turns),
            toolCalls: num(src.toolCalls ?? u.toolCalls),
            model,
            sessionId: u.sessionId || null
          };
          if (fromUsageFile.credits !== null) return fromUsageFile;
        }
      }
    }
    if (isolatedHome) {
      const sessDir = path.join(isolatedHome, 'session-state');
      for await (const f of walk(sessDir)) {
        if (path.basename(f) !== 'events.jsonl') continue;
        const parsed = await parseCopilot(f);
        if (parsed.events.length) {
          const s = sumEvents(parsed.events);
          if (fromUsageFile) {
            return { ...fromUsageFile, credits: s.credits };
          }
          return {
            input: s.input,
            cached: s.cached,
            output: s.output,
            reasoning: s.reasoning,
            total: s.total,
            estCostUsd: s.cost,
            credits: s.credits,
            turns: parsed.turns,
            toolCalls: 0,
            model: parsed.events.at(-1)?.model || modelHint || 'unknown',
            sessionId: parsed.id
          };
        }
      }
    }
    if (fromUsageFile) return fromUsageFile;
  } else if (agent === 'codex' && isolatedHome) {
    const sessDir = path.join(isolatedHome, 'sessions');
    for await (const f of walk(sessDir)) {
      if (!f.endsWith('.jsonl')) continue;
      const parsed = await parseCodex(f);
      if (parsed.events.length) {
        const s = sumEvents(parsed.events);
        return {
          input: s.input,
          cached: s.cached,
          output: s.output,
          reasoning: s.reasoning,
          total: s.total,
          estCostUsd: s.cost,
          credits: null,
          turns: parsed.turns,
          toolCalls: 0,
          model: parsed.events.at(-1)?.model || modelHint || 'unknown',
          sessionId: parsed.id
        };
      }
    }
  }
  return null;
}

const COPILOT_LOG_NOISE_RE =
  /rt_managed_settings_ingest|native_managed_settings|rt_auth_org_policy|rt_network::tls_certs|connectors::startup|Skill load warning|failed to remove SDK hook|LSP plugin config warning|server\/discover returned an unusable JSON response/;
const COPILOT_LOG_DIAG_RE =
  /\b(?:429|50[0-4]|rate[-_\s]?limit|too many requests|retr(?:y|ying|ied)|back[-_\s]?off|timed?\s*out|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|overloaded|capacity|upstream)\b|\[ERROR\]/i;

export async function extractCopilotLogDiagnostics(
  isolatedHome,
  { includeTailOnEmpty = false, maxLines = 40, maxBytesPerFile = 262144 } = {}
) {
  if (!isolatedHome) return null;
  const logsDir = path.join(isolatedHome, 'logs');
  let entries;
  try {
    entries = (await readdir(logsDir)).filter((f) => f.endsWith('.log')).sort();
  } catch {
    return null;
  }
  if (!entries.length) return null;

  const matched = [];
  let newestTail = [];
  for (const name of entries) {
    const filePath = path.join(logsDir, name);
    let text = '';
    try {
      const info = await stat(filePath);
      if (info.size > maxBytesPerFile) {
        const fh = await open(filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(maxBytesPerFile);
          const { bytesRead } = await fh.read(buf, 0, maxBytesPerFile, info.size - maxBytesPerFile);
          text = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          await fh.close();
        }
      } else {
        text = await readFile(filePath, 'utf8');
      }
    } catch {
      continue;
    }
    const rawLines = text.split(/\r?\n/).filter((l) => l.trim());
    newestTail = rawLines.slice(-15);
    for (const line of rawLines) {
      if (COPILOT_LOG_NOISE_RE.test(line)) continue;
      if (COPILOT_LOG_DIAG_RE.test(line)) matched.push(line);
    }
  }

  if (matched.length) {
    return {
      matchedCount: matched.length,
      lines: matched.slice(-maxLines),
      logFiles: entries
    };
  }
  if (includeTailOnEmpty && newestTail.length) {
    return {
      matchedCount: 0,
      lines: newestTail,
      logFiles: entries
    };
  }
  return null;
}

async function captureRtkStats(wtDir, rtkBin) {
  try {
    const { stdout } = await execFileAsync(rtkBin, ['gain', '--project', '--format', 'json'], {
      cwd: wtDir,
      timeout: 5000,
      maxBuffer: 256 * 1024
    });
    const raw = parseJsonSafe(stdout.trim(), null);
    if (!raw || typeof raw !== 'object') return null;
    const s = raw.summary || raw.totals || raw;
    const commands = num(s.total_commands ?? s.commands ?? s.command_count ?? raw.commands?.length);
    const inputTokens = num(s.input_tokens ?? s.raw_tokens ?? s.tokens_before);
    const outputTokens = num(s.output_tokens ?? s.filtered_tokens ?? s.tokens_after);
    const savedTokens = num(
      s.saved_tokens ?? s.tokens_saved ?? Math.max(0, inputTokens - outputTokens)
    );
    const rawPct = s.savings_pct ?? s.avg_savings_pct ?? s.savings_percent;
    const savingsPct = Number.isFinite(Number(rawPct))
      ? Number(rawPct)
      : inputTokens > 0
        ? (savedTokens / inputTokens) * 100
        : 0;
    return { commands, inputTokens, outputTokens, savedTokens, savingsPct };
  } catch {
    return null;
  }
}

async function listUntracked(wtDir, gitBin = 'git') {
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ['-C', wtDir, 'ls-files', '--others', '--exclude-standard', '-z'],
      { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }
    );
    return new Set(stdout.split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}

async function captureWorktreeDiff(
  wtDir,
  gitBin = 'git',
  ignoreUntracked = new Set(),
  excludePaths = null
) {
  let agentNew = [];
  try {
    // Mark only agent-created untracked files with intent-to-add so setup_cmd artifacts stay out of the diff.
    const untracked = await listUntracked(wtDir, gitBin);
    agentNew = [...untracked].filter(
      (f) => !ignoreUntracked.has(f) && !(excludePaths && excludePaths.has(f))
    );
    if (agentNew.length) {
      await execFileAsync(
        gitBin,
        ['--literal-pathspecs', '-C', wtDir, 'add', '-N', '--', ...agentNew],
        {
          timeout: 10000
        }
      );
    }
    const pathspecArgs =
      excludePaths && excludePaths.size
        ? ['--', '.', ...[...excludePaths].map((p) => `:(exclude,literal)${p}`)]
        : [];
    const [{ stdout: numstat }, { stdout: patch }] = await Promise.all([
      execFileAsync(
        gitBin,
        ['-C', wtDir, 'diff', '--numstat', '--no-renames', '-z', 'HEAD', ...pathspecArgs],
        {
          timeout: 15000,
          maxBuffer: 4 * 1024 * 1024
        }
      ),
      execFileAsync(gitBin, ['-C', wtDir, 'diff', 'HEAD', ...pathspecArgs], {
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024
      }).catch((e) => ({ stdout: typeof e?.stdout === 'string' ? e.stdout : '' }))
    ]);
    const changedFiles = [];
    let added = 0;
    let deleted = 0;
    for (const entry of numstat.split('\0')) {
      if (!entry) continue;
      const parts = entry.split('\t');
      const a = parts[0];
      const d = parts[1];
      const file = parts.slice(2).join('\t');
      if (file) changedFiles.push(file);
      if (/^\d+$/.test(a)) added += Number(a);
      if (/^\d+$/.test(d)) deleted += Number(d);
    }
    return {
      files: changedFiles.length,
      added,
      deleted,
      changedFiles,
      patch: capText(patch, MAX_STORE_BYTES)
    };
  } catch {
    return { files: 0, added: 0, deleted: 0, changedFiles: [], patch: '' };
  } finally {
    if (agentNew.length) {
      await execFileAsync(
        gitBin,
        [
          '--literal-pathspecs',
          '-C',
          wtDir,
          'rm',
          '--cached',
          '--ignore-unmatch',
          '-q',
          '--',
          ...agentNew
        ],
        { timeout: 10000 }
      ).catch(() => {});
    }
  }
}

const MAX_TRACE_EVENTS = 400;
const MAX_EVENT_DETAIL_CHARS = 2000;
const MAX_UNTRACKED_DIFF_BYTES = 128 * 1024;
const FILE_MUTATING_TOOL_RE =
  /(?:edit|write|create|patch|replace|delete|remove|rename|move|bash|shell|exec|command|terminal|file_change)/i;

function createMutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
}

export async function runPool(items, concurrency, worker, { keyOf } = {}) {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(items.length, Math.round(Number(concurrency) || 1)));
  if (!keyOf) {
    let cursor = 0;
    await Promise.all(
      Array.from({ length: limit }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          await worker(items[idx], idx);
        }
      })
    );
    return;
  }

  const pending = items.map((item, idx) => ({ item, idx, key: keyOf(item) || null }));
  const activeKeys = new Set();
  const waiters = [];
  let failed = false;
  const notify = () => {
    while (waiters.length) waiters.shift()();
  };

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failed && pending.length > 0) {
        const nextPos = pending.findIndex((entry) => !entry.key || !activeKeys.has(entry.key));
        if (nextPos === -1) {
          if (activeKeys.size === 0) break;
          await new Promise((resolve) => waiters.push(resolve));
          continue;
        }
        const [entry] = pending.splice(nextPos, 1);
        if (entry.key) activeKeys.add(entry.key);
        try {
          await worker(entry.item, entry.idx);
        } catch (err) {
          failed = true;
          throw err;
        } finally {
          if (entry.key) activeKeys.delete(entry.key);
          notify();
        }
      }
    })
  );
}

function clipText(val, max = 240) {
  const s = String(val ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function clipBlock(val, max = MAX_EVENT_DETAIL_CHARS) {
  const s = String(val ?? '').trim();
  return s.length > max ? s.slice(0, max) + '\n…[truncated]' : s;
}

function extractFilePathsFromArgs(args) {
  if (!args || typeof args !== 'object') return [];
  const out = [];
  for (const key of [
    'path',
    'file_path',
    'filePath',
    'filename',
    'file',
    'target',
    'destination'
  ]) {
    if (typeof args[key] === 'string' && args[key].trim()) out.push(args[key].trim());
  }
  for (const key of ['paths', 'files', 'file_paths']) {
    if (Array.isArray(args[key])) {
      for (const item of args[key]) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
      }
    }
  }
  return [...new Set(out)].slice(0, 12);
}

function summarizeToolArgs(tool, rawArgs) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const parsed = parseJsonSafe(args, null);
    if (parsed && typeof parsed === 'object') args = parsed;
    else return clipText(args, 180);
  }
  if (!args || typeof args !== 'object') return '';
  if (typeof args.command === 'string') return clipText(args.command, 180);
  if (typeof args.cmd === 'string') return clipText(args.cmd, 180);
  const files = extractFilePathsFromArgs(args);
  if (files.length) return clipText(files.join(', '), 180);
  for (const key of ['pattern', 'query', 'glob', 'url', 'description', 'prompt']) {
    if (typeof args[key] === 'string' && args[key].trim()) return clipText(args[key], 180);
  }
  const keys = Object.keys(args);
  if (!keys.length) return '';
  return clipText(
    keys
      .slice(0, 3)
      .map((k) => `${k}=${typeof args[k] === 'string' ? args[k] : JSON.stringify(args[k])}`)
      .join(' '),
    180
  );
}

function formatArgsDetail(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return '';
  if (typeof rawArgs === 'string') return clipBlock(rawArgs);
  try {
    return clipBlock(JSON.stringify(rawArgs, null, 2));
  } catch {
    return clipBlock(String(rawArgs));
  }
}

export function parseAgentStreamLine(agent, line, modelHint = 'unknown') {
  const obj = parseJsonSafe(line, null);
  if (!obj || typeof obj !== 'object') return null;
  const events = [];
  let turnsDelta = 0;
  let usageDelta = null;
  let usageTotal = null;
  let model = null;
  let sessionId = null;

  if (agent === 'claude') {
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      if (obj.message.model) model = String(obj.message.model);
      for (const blk of obj.message.content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'tool_use') {
          const tool = String(blk.name || 'tool');
          events.push({
            kind: 'tool_start',
            tool,
            callId: blk.id ? String(blk.id) : null,
            summary: summarizeToolArgs(tool, blk.input) || tool,
            detail: formatArgsDetail(blk.input),
            filePaths: extractFilePathsFromArgs(blk.input),
            mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool)
          });
        } else if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          events.push({
            kind: 'message',
            tool: '',
            callId: null,
            summary: clipText(blk.text, 200),
            detail: clipBlock(blk.text),
            filePaths: [],
            mutatesFiles: false
          });
        }
      }
      if (obj.message?.usage && typeof obj.message.usage === 'object') {
        const u = obj.message.usage;
        const cacheRead = num(u.cache_read_input_tokens);
        const cacheCreate = num(u.cache_creation_input_tokens);
        const inp = num(u.input_tokens) + cacheRead + cacheCreate;
        const out = num(u.output_tokens);
        if (inp || out) {
          usageDelta = {
            input: inp,
            cached: Math.min(inp, cacheRead),
            output: out,
            reasoning: Math.min(out, num(u.reasoning_tokens)),
            model: model || modelHint
          };
        }
      }
    } else if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
      for (const blk of obj.message.content) {
        if (!blk || blk.type !== 'tool_result') continue;
        const rawOut =
          typeof blk.content === 'string'
            ? blk.content
            : Array.isArray(blk.content)
              ? blk.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n')
              : JSON.stringify(blk.content ?? '');
        events.push({
          kind: 'tool_end',
          tool: '',
          callId: blk.tool_use_id ? String(blk.tool_use_id) : null,
          status: blk.is_error ? 'error' : 'ok',
          durationMs: null,
          output: clipBlock(rawOut),
          filePaths: [],
          mutatesFiles: true
        });
      }
    } else if (obj.type === 'result') {
      const u = obj.usage || {};
      const cacheRead = num(u.cache_read_input_tokens);
      const cacheCreate = num(u.cache_creation_input_tokens);
      const inp = num(u.input_tokens) + cacheRead + cacheCreate;
      const out = num(u.output_tokens);
      if (obj.modelUsage && typeof obj.modelUsage === 'object') {
        const models = Object.keys(obj.modelUsage);
        if (models.length) model = models[0];
      }
      usageTotal = {
        input: inp,
        cached: Math.min(inp, cacheRead),
        output: out,
        reasoning: Math.min(out, num(u.reasoning_tokens)),
        turns: num(obj.num_turns),
        nativeCost: Number.isFinite(obj.total_cost_usd) ? Number(obj.total_cost_usd) : null,
        model: model || modelHint
      };
    }
  } else if (agent === 'copilot') {
    const d = obj.data && typeof obj.data === 'object' ? obj.data : obj;
    if (obj.type === 'session.start') {
      if (d.sessionId) sessionId = String(d.sessionId);
      if (d.selectedModel) model = String(d.selectedModel);
    } else if (obj.type === 'session.model_change') {
      if (d.newModel) model = String(d.newModel);
    } else if (obj.type === 'tool.execution_start' || obj.type === 'tool_call') {
      const tool = String(d.toolName || d.name || 'tool');
      const args = d.arguments ?? d.args ?? d.input ?? null;
      const parsedArgs = typeof args === 'string' ? parseJsonSafe(args, null) : args;
      const filePaths = extractFilePathsFromArgs(parsedArgs);
      let skillName = null;
      if (tool.toLowerCase() === 'skill' && parsedArgs && typeof parsedArgs === 'object') {
        const s = parsedArgs.skill || parsedArgs.name;
        if (typeof s === 'string' && s.trim()) skillName = s.trim();
      } else {
        for (const fp of filePaths) {
          const m = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(String(fp).replace(/\\/g, '/'));
          if (m) {
            skillName = m[1];
            break;
          }
        }
      }
      const mcpServer =
        typeof d.mcpServerName === 'string' && d.mcpServerName.trim()
          ? d.mcpServerName.trim()
          : typeof d.serverName === 'string' && d.serverName.trim()
            ? d.serverName.trim()
            : null;
      events.push({
        kind: 'tool_start',
        tool,
        callId: d.toolCallId || d.callId || d.id ? String(d.toolCallId || d.callId || d.id) : null,
        summary: summarizeToolArgs(tool, args) || tool,
        detail: formatArgsDetail(args),
        filePaths,
        ...(skillName ? { skillName } : {}),
        ...(mcpServer ? { mcpServer } : {}),
        mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool)
      });
    } else if (obj.type === 'tool.execution_complete' || obj.type === 'tool_result') {
      const tool = String(d.toolName || d.name || '');
      const ok = d.success !== false && !d.error && !d.isError;
      const rawOut =
        typeof d.result === 'string'
          ? d.result
          : (d.result?.content ?? d.output ?? (d.error ? String(d.error) : ''));
      events.push({
        kind: 'tool_end',
        tool,
        callId: d.toolCallId || d.callId || d.id ? String(d.toolCallId || d.callId || d.id) : null,
        status: ok ? 'ok' : 'error',
        durationMs: Number.isFinite(Number(d.durationMs ?? d.duration))
          ? Math.round(Number(d.durationMs ?? d.duration))
          : null,
        output: clipBlock(typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut ?? '')),
        filePaths: [],
        mutatesFiles: !tool || FILE_MUTATING_TOOL_RE.test(tool)
      });
    } else if (obj.type === 'assistant.message') {
      if (d.model) model = String(d.model);
      const text =
        typeof d.content === 'string' ? d.content : typeof d.text === 'string' ? d.text : '';
      if (text.trim()) {
        events.push({
          kind: 'message',
          tool: '',
          callId: null,
          summary: clipText(text, 200),
          detail: clipBlock(text),
          fullText: capText(text, MAX_FINAL_RESPONSE_BYTES),
          filePaths: [],
          mutatesFiles: false
        });
      }
    } else if (obj.type === 'assistant.turn_end' || obj.type === 'turn.completed') {
      turnsDelta = 1;
    } else if (obj.type === 'session.usage_record' && d.usage) {
      const u = d.usage;
      const inp = num(u.inputTokens ?? u.input_tokens);
      const out = num(u.outputTokens ?? u.output_tokens);
      model = u.model || u.responseModel || null;
      const cr = extractCopilotCredits(u, d);
      usageDelta = {
        input: inp,
        cached: Math.min(inp, num(u.cacheReadTokens ?? u.cached_input_tokens)),
        output: out,
        reasoning: Math.min(out, num(u.reasoningTokens ?? u.reasoning_output_tokens)),
        ...(cr !== null ? { credits: cr } : {}),
        model: model || modelHint
      };
    } else if (obj.type === 'session.error' && d.message) {
      events.push({
        kind: 'phase',
        tool: 'error',
        callId: null,
        summary: clipText(String(d.message), 200),
        detail: clipBlock(String(d.message)),
        status: 'error',
        filePaths: [],
        mutatesFiles: false
      });
    } else if (obj.type === 'result' && obj.usage) {
      const u = obj.usage;
      const inp = num(u.inputTokens ?? u.input_tokens);
      const out = num(u.outputTokens ?? u.output_tokens);
      if (inp || out) {
        const cr = extractCopilotCredits(u, obj);
        usageTotal = {
          input: inp,
          cached: Math.min(inp, num(u.cacheReadTokens ?? u.cached_input_tokens)),
          output: out,
          reasoning: Math.min(out, num(u.reasoningTokens ?? u.reasoning_output_tokens)),
          ...(cr !== null ? { credits: cr } : {}),
          model: model || modelHint
        };
      }
    }
  } else if (agent === 'freehand') {
    const kind = obj.kind || obj.type;
    if (obj.session_id) sessionId = String(obj.session_id);
    if (obj.model || obj.request_model) model = String(obj.model || obj.request_model);
    if (kind === 'tool_start' || kind === 'tool_call') {
      const tool = String(obj.tool || obj.name || 'bash');
      const rawArgs = obj.args ?? obj.arguments ?? obj.input ?? null;
      const parsedArgs = typeof rawArgs === 'string' ? parseJsonSafe(rawArgs, null) : rawArgs;
      const filePaths = extractFilePathsFromArgs(parsedArgs);
      events.push({
        kind: 'tool_start',
        tool,
        callId: obj.call_id ? String(obj.call_id) : obj.id ? String(obj.id) : null,
        summary: summarizeToolArgs(tool, parsedArgs) || tool,
        detail: formatArgsDetail(parsedArgs),
        filePaths,
        mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool) || tool === 'bash'
      });
    } else if (kind === 'tool_end' || kind === 'tool_result') {
      const tool = String(obj.tool || obj.name || 'bash');
      const ok = obj.exit_code === 0 || (obj.status !== 'error' && !obj.error && !obj.killed);
      events.push({
        kind: 'tool_end',
        tool,
        callId: obj.call_id ? String(obj.call_id) : obj.id ? String(obj.id) : null,
        status: ok ? 'ok' : 'error',
        durationMs: Number.isFinite(obj.duration_s) ? Math.round(obj.duration_s * 1000) : null,
        output: clipBlock(
          typeof obj.output === 'string' ? obj.output : JSON.stringify(obj.output ?? '')
        ),
        filePaths: [],
        mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool) || tool === 'bash'
      });
    } else if (
      (kind === 'text' || kind === 'assistant') &&
      typeof obj.text === 'string' &&
      obj.text.trim()
    ) {
      events.push({
        kind: 'message',
        tool: '',
        callId: null,
        summary: clipText(obj.text, 200),
        detail: clipBlock(obj.text),
        filePaths: [],
        mutatesFiles: false
      });
    } else if (kind === 'model_call') {
      turnsDelta = 1;
      const inp = num(obj.input_tokens);
      const out = num(obj.output_tokens);
      if (inp || out) {
        usageDelta = {
          input: inp,
          cached: Math.min(inp, num(obj.cached_tokens)),
          output: out,
          reasoning: Math.min(out, num(obj.reasoning_tokens)),
          model: model || modelHint
        };
      }
    } else if (kind === 'result') {
      const u = obj.usage || obj;
      const inp = num(u.input_tokens);
      const out = num(u.output_tokens);
      if (inp || out) {
        usageTotal = {
          input: inp,
          cached: Math.min(inp, num(u.cached_tokens)),
          output: out,
          reasoning: Math.min(out, num(u.reasoning_tokens)),
          turns: num(obj.turns) || num(obj.model_calls),
          nativeCost: Number.isFinite(obj.cost_usd) ? Number(obj.cost_usd) : null,
          model: model || modelHint
        };
      }
    }
  } else if (agent === 'codex') {
    const item = obj.item && typeof obj.item === 'object' ? obj.item : null;
    if (obj.type === 'item.started' && item) {
      if (item.type === 'command_execution') {
        events.push({
          kind: 'tool_start',
          tool: 'bash',
          callId: item.id ? String(item.id) : null,
          summary: clipText(item.command || 'command', 180),
          detail: clipBlock(item.command || ''),
          filePaths: [],
          mutatesFiles: true
        });
      } else if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const filePaths = changes.map((c) => c?.path).filter(Boolean);
        events.push({
          kind: 'tool_start',
          tool: 'file_change',
          callId: item.id ? String(item.id) : null,
          summary: clipText(filePaths.join(', ') || 'file change', 180),
          detail: clipBlock(changes.map((c) => `${c?.kind || 'edit'} ${c?.path || ''}`).join('\n')),
          filePaths,
          mutatesFiles: true
        });
      } else if (item.type === 'mcp_tool_call') {
        const tool = String(item.tool || item.server || 'mcp');
        events.push({
          kind: 'tool_start',
          tool,
          callId: item.id ? String(item.id) : null,
          summary: summarizeToolArgs(tool, item.arguments) || tool,
          detail: formatArgsDetail(item.arguments),
          filePaths: extractFilePathsFromArgs(item.arguments),
          mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool)
        });
      }
    } else if (obj.type === 'item.completed' && item) {
      if (item.type === 'command_execution') {
        const ok = item.exit_code === 0 || item.exit_code === null || item.exit_code === undefined;
        events.push({
          kind: 'tool_end',
          tool: 'bash',
          callId: item.id ? String(item.id) : null,
          summary: clipText(item.command || 'command', 180),
          detail: clipBlock(item.command || ''),
          status: ok ? 'ok' : 'error',
          durationMs: null,
          output: clipBlock(item.aggregated_output || ''),
          filePaths: [],
          mutatesFiles: true
        });
      } else if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const filePaths = changes.map((c) => c?.path).filter(Boolean);
        events.push({
          kind: 'tool_end',
          tool: 'file_change',
          callId: item.id ? String(item.id) : null,
          summary: clipText(filePaths.join(', ') || 'file change', 180),
          detail: clipBlock(changes.map((c) => `${c?.kind || 'edit'} ${c?.path || ''}`).join('\n')),
          status: item.status === 'failed' ? 'error' : 'ok',
          durationMs: null,
          output: '',
          filePaths,
          mutatesFiles: true
        });
      } else if (item.type === 'mcp_tool_call') {
        const tool = String(item.tool || item.server || 'mcp');
        events.push({
          kind: 'tool_end',
          tool,
          callId: item.id ? String(item.id) : null,
          status: item.error ? 'error' : 'ok',
          durationMs: null,
          output: clipBlock(
            item.error
              ? String(item.error)
              : typeof item.result === 'string'
                ? item.result
                : JSON.stringify(item.result ?? '')
          ),
          filePaths: [],
          mutatesFiles: FILE_MUTATING_TOOL_RE.test(tool)
        });
      } else if (
        (item.type === 'agent_message' || item.type === 'reasoning') &&
        typeof item.text === 'string' &&
        item.text.trim()
      ) {
        events.push({
          kind: 'message',
          tool: item.type === 'reasoning' ? 'reasoning' : '',
          callId: null,
          summary: clipText(item.text, 200),
          detail: clipBlock(item.text),
          filePaths: [],
          mutatesFiles: false
        });
      }
    } else if (obj.type === 'turn.completed') {
      turnsDelta = 1;
      const u = obj.usage || {};
      const inp = num(u.input_tokens);
      const out = num(u.output_tokens);
      if (inp || out) {
        usageDelta = {
          input: inp,
          cached: Math.min(inp, num(u.cached_input_tokens)),
          output: out,
          reasoning: Math.min(out, num(u.reasoning_output_tokens)),
          model: modelHint
        };
      }
    }
  }

  if (!events.length && !turnsDelta && !usageDelta && !usageTotal && !model && !sessionId) {
    return null;
  }
  return { events, turnsDelta, usageDelta, usageTotal, model, sessionId };
}

function serializeTrace(events) {
  if (!Array.isArray(events) || !events.length) return '[]';
  const copy = events.slice(-MAX_TRACE_EVENTS).map((e) => ({ ...e }));
  let raw = JSON.stringify(copy);
  if (Buffer.byteLength(raw, 'utf8') <= MAX_STORE_BYTES) return raw;
  for (let i = 0; i < copy.length && Buffer.byteLength(raw, 'utf8') > MAX_STORE_BYTES; i++) {
    if (copy[i].output) copy[i].output = '';
    if (copy[i].detail && copy[i].detail.length > 240) {
      copy[i].detail = copy[i].detail.slice(0, 240) + '…';
    }
    raw = JSON.stringify(copy);
  }
  while (copy.length > 20 && Buffer.byteLength(raw, 'utf8') > MAX_STORE_BYTES) {
    copy.shift();
    raw = JSON.stringify(copy);
  }
  return raw;
}

function filterPatchExcludeFiles(patch, excludeSet) {
  if (!patch || !excludeSet.size) return patch;
  const chunks = String(patch).split(/(?=^diff --git )/m);
  const kept = [];
  for (const chunk of chunks) {
    const m = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    if (m && (excludeSet.has(m[2]) || excludeSet.has(m[1]))) continue;
    kept.push(chunk);
  }
  return kept.join('');
}

async function computeHarnessIgnoreSet(wtDir, harnessRecords = []) {
  const ignore = new Set();
  for (const rec of harnessRecords) {
    if (!rec?.rel) continue;
    const abs = path.join(wtDir, rec.rel);
    if (rec.deletedByHarness) {
      try {
        await stat(abs);
      } catch {
        ignore.add(rec.rel);
      }
      continue;
    }
    try {
      const curBuf = await readFile(abs);
      const curHash = sha256(curBuf);
      if (curHash === rec.postSetupHash) {
        ignore.add(rec.rel);
      } else if (
        !rec.existed &&
        (rec.rel === 'RTK.md' || rec.rel === '.github/hooks/rtk-rewrite.json')
      ) {
        ignore.add(rec.rel);
      }
    } catch {}
  }
  return ignore;
}

async function synthesizeUntrackedDiff(wtDir, relPath) {
  const abs = path.join(wtDir, relPath);
  try {
    const st = await stat(abs);
    if (!st.isFile()) return { added: 0, patch: '' };
    if (st.size > MAX_UNTRACKED_DIFF_BYTES) {
      return {
        added: 0,
        patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary or large file (${st.size} bytes)\n`
      };
    }
    const buf = await readFile(abs);
    if (buf.includes(0)) {
      return {
        added: 0,
        patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath}\n`
      };
    }
    const text = buf.toString('utf8');
    const rawLines = text.length ? text.replace(/\r\n/g, '\n').split('\n') : [];
    if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const added = rawLines.length;
    const body = rawLines.map((l) => `+${l}`).join('\n');
    const hunkHeader = added ? `@@ -0,0 +1,${added} @@\n${body}\n` : '';
    return {
      added,
      patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n${hunkHeader}`
    };
  } catch {
    return { added: 0, patch: '' };
  }
}

export async function captureLiveWorktreeDiff(
  wtDir,
  gitBin = 'git',
  { ignoreUntracked = new Set(), harnessRecords = [], includePatch = true } = {}
) {
  try {
    const harnessIgnore = await computeHarnessIgnoreSet(wtDir, harnessRecords);
    const cmds = [
      execFileAsync(gitBin, ['-C', wtDir, 'status', '--porcelain=v1', '-uall', '-z'], {
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024
      }),
      execFileAsync(gitBin, ['-C', wtDir, 'diff', '--numstat', 'HEAD'], {
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024
      })
    ];
    if (includePatch) {
      cmds.push(
        execFileAsync(gitBin, ['-C', wtDir, 'diff', 'HEAD'], {
          timeout: 15000,
          maxBuffer: 8 * 1024 * 1024
        })
      );
    }
    const results = await Promise.all(cmds);
    const statusRaw = results[0].stdout;
    const numstatRaw = results[1].stdout;
    const trackedPatchRaw = includePatch ? results[2].stdout : '';

    const numstatMap = new Map();
    for (const line of numstatRaw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const [a, d, ...rest] = parts;
      const p = rest.join('\t');
      numstatMap.set(p, {
        added: /^\d+$/.test(a) ? Number(a) : 0,
        deleted: /^\d+$/.test(d) ? Number(d) : 0
      });
    }

    const entries = statusRaw.split('\0').filter(Boolean);
    const files = [];
    const untrackedToRead = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (xy.startsWith('R') || xy.startsWith('C')) i++; // skip original path in -z format
      if (harnessIgnore.has(filePath)) continue;
      if (xy === '??') {
        if (ignoreUntracked.has(filePath)) continue;
        untrackedToRead.push(filePath);
        continue;
      }
      const statEntry = numstatMap.get(filePath) || { added: 0, deleted: 0 };
      const st = xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : xy.includes('R') ? 'R' : 'M';
      files.push({
        path: filePath,
        status: st,
        added: statEntry.added,
        deleted: statEntry.deleted
      });
    }

    const untrackedPatches = [];
    if (untrackedToRead.length) {
      const synthesized = await Promise.all(
        untrackedToRead.slice(0, 80).map(async (rel) => ({
          rel,
          res: await synthesizeUntrackedDiff(wtDir, rel)
        }))
      );
      for (const { rel, res } of synthesized) {
        files.push({ path: rel, status: 'A', added: res.added, deleted: 0 });
        if (includePatch && res.patch) untrackedPatches.push(res.patch);
      }
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    let added = 0;
    let deleted = 0;
    for (const f of files) {
      added += f.added;
      deleted += f.deleted;
    }

    let patch = '';
    if (includePatch) {
      const cleanTracked = filterPatchExcludeFiles(trackedPatchRaw, harnessIgnore);
      patch = capText(
        [cleanTracked.trimEnd(), ...untrackedPatches].filter(Boolean).join('\n') +
          (cleanTracked || untrackedPatches.length ? '\n' : ''),
        MAX_STORE_BYTES
      );
    }

    return {
      files,
      stats: { files: files.length, added, deleted },
      patch
    };
  } catch {
    return {
      files: [],
      stats: { files: 0, added: 0, deleted: 0 },
      patch: ''
    };
  }
}

export function buildBlindJudgePrompt(experiment, run) {
  // Strictly omit variant_label, agent, model, effort, rtk, instructions, skills, mcp so the judge stays blind.
  const verifySection = experiment.verify_cmd
    ? `Verification command: ${experiment.verify_cmd}\nExit code: ${run.verify_exit_code ?? 'not run'}\nOutput tail:\n${capTail(run.verify_output || '(empty)', MAX_JUDGE_VERIFY_BYTES)}`
    : 'Verification command: (none configured)';

  const traceMetrics =
    run.trace_metrics && typeof run.trace_metrics === 'object'
      ? run.trace_metrics
      : Array.isArray(run.trace) && run.trace.length
        ? analyzeRunTrace(run.trace)
        : null;
  const durSec =
    Number.isFinite(run.duration_ms) && run.duration_ms >= 0
      ? `${(run.duration_ms / 1000).toFixed(1)}s`
      : 'n/a';
  const telemetryLine = [
    `Turns: ${num(run.turns)}`,
    `Tool calls: ${num(run.tool_calls)}`,
    ...(traceMetrics
      ? [
          `Tool errors: ${num(traceMetrics.errorCount)}`,
          `Duplicate calls: ${num(traceMetrics.duplicateCalls)}`
        ]
      : []),
    `Duration: ${durSec}`
  ].join(' | ');

  const finalResp = String(run.final_response ?? '').trim();
  const isOutputOnly =
    !num(run.diff_files) && !String(run.diff_patch || '').trim() && Boolean(finalResp);

  if (isOutputOnly) {
    return [
      'You are an impartial senior engineer grading an automated assistant response to a non-editing prompt.',
      'No repository files were modified; grade strictly on the final response against the task prompt.',
      'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
      '{"correctness":1-5,"completeness":1-5,"cleanliness":1-5,"efficiency":1-5,"overall":1-5,"summary":"1-2 concise sentences","issues":["short issue"]}',
      '',
      'Scoring rubric (1=wrong/unhelpful, 3=acceptable with caveats, 5=accurate, thorough, and concise):',
      '- correctness: factual and technical accuracy, grounded claims.',
      '- completeness: directly addresses every part of the prompt.',
      '- cleanliness: clear, well-structured, concise presentation without filler.',
      '- efficiency: direct execution path with minimal failed or redundant tool calls.',
      '',
      '=== TASK PROMPT ===',
      experiment.prompt,
      '',
      '=== EXECUTION TELEMETRY ===',
      telemetryLine,
      ...(experiment.verify_cmd ? ['', '=== VERIFICATION ===', verifySection] : []),
      '',
      '=== FINAL ASSISTANT RESPONSE ===',
      capText(finalResp, MAX_FINAL_RESPONSE_BYTES)
    ].join('\n');
  }

  return [
    'You are an impartial senior code reviewer grading an automated coding attempt.',
    'Grade strictly on the diff, verification output, and execution telemetry against the task prompt.',
    'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
    '{"correctness":1-5,"completeness":1-5,"cleanliness":1-5,"efficiency":1-5,"overall":1-5,"summary":"1-2 concise sentences","issues":["short issue"]}',
    '',
    'Scoring rubric (1=broken/wrong, 3=acceptable with caveats, 5=clean and complete):',
    '- correctness: logic accuracy, edge-case safety, tests/checks passing.',
    '- completeness: satisfies all requirements in the prompt.',
    '- cleanliness: minimal, readable, idiomatic diff without unrelated edits.',
    '- efficiency: direct path to solution with minimal failed or redundant tool calls.',
    '',
    '=== TASK PROMPT ===',
    experiment.prompt,
    '',
    '=== EXECUTION TELEMETRY ===',
    telemetryLine,
    '',
    '=== VERIFICATION ===',
    verifySection,
    '',
    `=== GIT DIFF (${run.diff_files} files, +${run.diff_added} / -${run.diff_deleted}) ===`,
    capText(run.diff_patch || '(no changes)', MAX_JUDGE_DIFF_BYTES),
    ...(finalResp
      ? ['', '=== FINAL ASSISTANT RESPONSE ===', capText(finalResp, MAX_JUDGE_RESPONSE_BYTES)]
      : [])
  ].join('\n');
}

function clampJudgeScore(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(5, Math.max(1, n)) * 10) / 10;
}

function isFirstAssistantEvent(agent, line) {
  const obj = parseJsonSafe(line, null);
  if (!obj) return false;
  if (agent === 'claude') return obj.type === 'assistant' || obj.type === 'stream_event';
  if (agent === 'copilot') {
    return (
      obj.type === 'assistant.message' ||
      obj.type === 'assistant.message_delta' ||
      obj.type === 'assistant.turn_start'
    );
  }
  if (agent === 'freehand') {
    const kind = obj.kind || obj.type;
    return (
      kind === 'text' || kind === 'assistant' || kind === 'tool_start' || kind === 'model_call'
    );
  }
  return obj.type === 'item.started' || obj.type === 'item.completed';
}

export function parseJudgeResponse(rawText) {
  const text = String(rawText ?? '').trim();
  const tryParse = (s) => {
    const o = parseJsonSafe(s, null);
    if (!o || typeof o !== 'object') return null;
    if (typeof o.result === 'string') return tryParse(o.result);
    if (o.structured_output && typeof o.structured_output === 'object') {
      return o.structured_output;
    }
    if (o.correctness !== undefined || o.overall !== undefined || o.completeness !== undefined) {
      return o;
    }
    return null;
  };

  let parsed = tryParse(text);
  if (!parsed) {
    // Handle NDJSON streams (copilot/codex) where assistant message carries the JSON text.
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const obj = parseJsonSafe(lines[i], null);
      const candidate = extractNdjsonAssistantCandidate(obj);
      if (candidate) {
        parsed =
          typeof candidate === 'object' ? tryParse(JSON.stringify(candidate)) : tryParse(candidate);
        if (parsed) break;
      }
    }
  }
  if (!parsed) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    if (fenced) parsed = tryParse(fenced[1].trim());
  }
  if (!parsed) {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      parsed = tryParse(text.slice(firstBrace, lastBrace + 1));
    }
  }
  if (!parsed) throw new Error('Judge did not return parseable JSON rubric');

  const correctness = clampJudgeScore(parsed.correctness);
  const completeness = clampJudgeScore(parsed.completeness);
  const cleanliness = clampJudgeScore(parsed.cleanliness);
  const efficiency = clampJudgeScore(parsed.efficiency);
  const axes = [correctness, completeness, cleanliness, efficiency].filter((x) => x !== null);
  const overall =
    clampJudgeScore(parsed.overall) ??
    (axes.length ? Math.round((axes.reduce((a, b) => a + b, 0) / axes.length) * 10) / 10 : null);
  if (overall === null) throw new Error('Judge JSON missing numeric scores');

  return {
    correctness: correctness ?? overall,
    completeness: completeness ?? overall,
    cleanliness: cleanliness ?? overall,
    ...(efficiency !== null ? { efficiency } : {}),
    overall,
    summary: String(parsed.summary ?? '')
      .trim()
      .slice(0, 600),
    issues: Array.isArray(parsed.issues)
      ? parsed.issues
          .map((x) => String(x).trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 10)
      : []
  };
}

function extractCliErrorFromStdout(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const obj = parseJsonSafe(lines[i], null);
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'session.error' && obj.data?.message) return String(obj.data.message);
    if (obj.type === 'error' && obj.message) return String(obj.message);
    if (obj.is_error && typeof obj.result === 'string' && obj.result.trim()) {
      return obj.result.trim();
    }
  }
  return '';
}

export async function runReadOnlyPrompt(
  prompt,
  {
    agent = 'copilot',
    model = '',
    jsonSchema = null,
    bins,
    signal,
    killGraceMs = 4000,
    timeoutMs = 180000
  } = {}
) {
  const resolvedBins = resolveBinaries(bins);
  const effectiveModel = normalizeModelForAgent(agent, model);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-ro-'));
  try {
    const env = { ...process.env };
    let bin;
    let args;
    let usageFile = null;

    if (agent === 'claude') {
      bin = resolvedBins.claude;
      args = [
        '-p',
        '--output-format',
        'json',
        '--tools',
        '',
        '--setting-sources',
        'local',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}'
      ];
      if (jsonSchema) args.push('--json-schema', jsonSchema);
      if (effectiveModel) args.push('--model', effectiveModel);
      args.push('--', prompt);
    } else if (agent === 'codex') {
      bin = resolvedBins.codex;
      env.CODEX_HOME = await prepareIsolatedCodexHome(tmp);
      args = [
        'exec',
        '--json',
        '-s',
        'read-only',
        '-c',
        'project_doc_max_bytes=0',
        '-c',
        'mcp_servers={}'
      ];
      if (effectiveModel) args.push('-m', effectiveModel);
      args.push('--', prompt);
    } else if (agent === 'freehand') {
      bin = resolvedBins.freehand;
      env.FREEHAND_HOME = await prepareIsolatedFreehandHome(tmp, 'off');
      args = ['-p', prompt, '--json'];
      if (effectiveModel) args.push('--model', effectiveModel);
    } else {
      bin = resolvedBins.copilot;
      env.COPILOT_HOME = await prepareIsolatedCopilotHome(tmp, 'off');
      env.COPILOT_AUTO_UPDATE = 'false';
      usageFile = path.join(tmp, 'ro-usage.json');
      args = [
        `--prompt=${prompt}`,
        '--output-format',
        'json',
        '--stream',
        'off',
        '--available-tools',
        '',
        '--usage-output-file',
        usageFile,
        '--no-custom-instructions',
        '--no-ask-user',
        '--no-auto-update',
        '--no-remote',
        '--disable-builtin-mcps'
      ];
      if (effectiveModel) args.push('--model', effectiveModel);
    }

    const res = await spawnManaged(bin, args, {
      cwd: tmp,
      env,
      timeoutMs,
      signal,
      killGraceMs,
      maxStdoutBytes: MAX_READONLY_STDOUT_BYTES
    });
    if (res.aborted) throw new Error('Cancelled');
    if (res.timedOut) throw new Error('Timed out');
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || extractCliErrorFromStdout(res.stdout);
      if (!res.stdout.trim() || detail) {
        throw new Error(`CLI exited ${res.exitCode}: ${detail || 'unknown error'}`);
      }
    }

    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    let usage = extractTelemetryFromLines(agent, lines, effectiveModel);
    if (!usage.total) {
      const fb = await readUsageFallback(agent, {
        usageFile,
        isolatedHome: env.COPILOT_HOME || env.CODEX_HOME || null,
        modelHint: effectiveModel
      });
      if (fb) usage = fb;
    }

    return {
      stdout: res.stdout,
      stderr: res.stderr,
      usage
    };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function synthesizeBlindSpec(
  { title = '', description = '', commitMessages = [], diffPatch = '' },
  { agent = 'copilot', model = '', bins, signal, killGraceMs = 4000 } = {}
) {
  const prompt = buildSpecSynthesisPrompt({ title, description, commitMessages, diffPatch });
  const res = await runReadOnlyPrompt(prompt, {
    agent,
    model,
    bins,
    signal,
    killGraceMs,
    timeoutMs: 120000
  });
  let text = String(res.stdout ?? '').trim();
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const obj = parseJsonSafe(lines[i], null);
    const candidate = extractNdjsonAssistantCandidate(obj);
    if (typeof candidate === 'string' && candidate.trim()) {
      text = candidate.trim();
      break;
    }
  }
  return { spec: text.slice(0, 8000), usage: res.usage };
}

export async function runBlindJudge(
  experiment,
  run,
  judgeConfig,
  { bins, signal, killGraceMs = 4000 } = {}
) {
  const judgePrompt = buildBlindJudgePrompt(experiment, run);
  const agent = judgeConfig.agent || 'copilot';
  const model = judgeConfig.model || '';
  const res = await runReadOnlyPrompt(judgePrompt, {
    agent,
    model,
    jsonSchema: JUDGE_JSON_SCHEMA,
    bins,
    signal,
    killGraceMs,
    timeoutMs: 180000
  });

  const rubric = parseJudgeResponse(res.stdout);
  const usage = res.usage;

  return {
    ...rubric,
    judgeAgent: agent,
    judgeModel: usage.model || model || 'default',
    usage: {
      input: usage.input,
      cached: usage.cached,
      output: usage.output,
      total: usage.total,
      estCostUsd: usage.estCostUsd
    },
    judgedAt: new Date().toISOString()
  };
}

async function resolveRepoGitDir(repoDir, gitBin = 'git') {
  const { stdout } = await execFileAsync(
    gitBin,
    ['-C', repoDir, 'rev-parse', '--absolute-git-dir'],
    { timeout: 10000 }
  );
  return stdout.trim();
}

// Materialize a standalone git repo at baseSha so replay agents cannot read parent branches, remotes, or target commits.
async function createIsolatedReplayRepo(
  repoDir,
  baseSha,
  wtDir,
  runTmp,
  gitBin = 'git',
  preOverlay = null
) {
  const repoGitDir = await resolveRepoGitDir(repoDir, gitBin);
  const tmpIndex = path.join(runTmp, 'base.index');
  await mkdir(wtDir, { recursive: true });
  try {
    const indexEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    await execFileAsync(gitBin, ['--git-dir', repoGitDir, 'read-tree', baseSha], {
      timeout: 30000,
      env: indexEnv
    });
    await execFileAsync(
      gitBin,
      ['--git-dir', repoGitDir, '--work-tree', wtDir, 'checkout-index', '-a', '-f'],
      { timeout: 60000, env: indexEnv }
    );
  } finally {
    await rm(tmpIndex, { force: true }).catch(() => {});
  }

  let preOverlayRes = { checkedOut: 0, removed: 0, checkedOutFiles: [] };
  if (
    preOverlay?.targetSha &&
    (preOverlay.testFiles?.length || preOverlay.deletedTestFiles?.length)
  ) {
    preOverlayRes = await overlayPrTestFiles(wtDir, {
      repoDir,
      baseSha,
      targetSha: preOverlay.targetSha,
      testFiles: preOverlay.testFiles,
      deletedTestFiles: preOverlay.deletedTestFiles,
      gitBin
    });
  }

  await execFileAsync(
    gitBin,
    ['-c', 'init.defaultBranch=base', '-c', 'init.templateDir=', 'init', '-q', wtDir],
    { timeout: 15000 }
  );
  await execFileAsync(gitBin, ['-C', wtDir, 'add', '-A', '-f'], { timeout: 60000 });
  await execFileAsync(
    gitBin,
    [
      '-C',
      wtDir,
      '-c',
      'user.name=token-lab',
      '-c',
      'user.email=token-lab@local',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-q',
      '--allow-empty',
      '--no-verify',
      '-m',
      'Base snapshot'
    ],
    { timeout: 60000 }
  );

  return preOverlayRes;
}

function buildTddPrompt(basePrompt, { testFiles = [], verifyCmd = '' } = {}) {
  const lines = [
    basePrompt,
    '',
    '---',
    'TDD mode: the target PR test suite is already checked out in the repository and currently fails.'
  ];
  if (testFiles.length) {
    const shown = testFiles.slice(0, 20).join(', ');
    const more = testFiles.length > 20 ? ` (+${testFiles.length - 20} more)` : '';
    lines.push(`Target test file(s): ${shown}${more}`);
  }
  if (verifyCmd) {
    lines.push(`Verification command: ${verifyCmd}`);
  }
  lines.push(
    'Implement the production code so all tests pass. Do NOT modify, weaken, or delete the target test files (they will be restored before final verification).'
  );
  return lines.join('\n');
}

function buildVerifyRetryPrompt(
  basePrompt,
  {
    verifyCmd = '',
    verifyExitCode = 1,
    verifyOutput = '',
    attempt = 2,
    maxRetries = 3,
    tddTestFiles = []
  } = {}
) {
  const retryNum = Math.max(1, attempt - 1);
  const lines = [
    `The previous attempt in this worktree failed verification (retry ${retryNum}/${maxRetries}).`,
    '',
    `Verification command: ${verifyCmd}`,
    `Exit code: ${verifyExitCode}`,
    'Failure output (tail):',
    '```',
    capTail(verifyOutput || '(empty)', 12000),
    '```',
    '',
    'Your previous edits are already in the working tree. Diagnose the failing tests/errors above and fix the implementation so the verification command passes.'
  ];
  if (tddTestFiles.length) {
    const shown = tddTestFiles.slice(0, 20).join(', ');
    const more = tddTestFiles.length > 20 ? ` (+${tddTestFiles.length - 20} more)` : '';
    lines.push(
      `Do NOT modify, weaken, or delete the target PR test files (they are restored before verification): ${shown}${more}`
    );
  }
  lines.push('', 'Original task:', basePrompt);
  return lines.join('\n');
}

async function listPathsInTree(repoDir, sha, paths, gitBin) {
  if (!sha || !paths.length) return [];
  const { stdout } = await execFileAsync(
    gitBin,
    [
      '--literal-pathspecs',
      '-C',
      repoDir,
      'ls-tree',
      '-r',
      '--name-only',
      '-z',
      sha,
      '--',
      ...paths
    ],
    { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
  );
  return stdout.split('\0').filter(Boolean);
}

async function overlayPrTestFiles(
  wtDir,
  { repoDir = wtDir, baseSha, targetSha, testFiles = [], deletedTestFiles = [], gitBin = 'git' }
) {
  const uniqueTests = [...new Set(testFiles.filter(Boolean))];
  const present = await listPathsInTree(repoDir, targetSha, uniqueTests, gitBin);
  const presentSet = new Set(present);
  if (present.length) {
    if (path.resolve(repoDir) === path.resolve(wtDir)) {
      await execFileAsync(
        gitBin,
        ['--literal-pathspecs', '-C', wtDir, 'checkout', targetSha, '--', ...present],
        { timeout: 30000 }
      );
    } else {
      const repoGitDir = await resolveRepoGitDir(repoDir, gitBin);
      const overlayIndex = path.join(
        path.dirname(wtDir),
        `overlay-${randomUUID().slice(0, 8)}.index`
      );
      try {
        await execFileAsync(
          gitBin,
          [
            '--literal-pathspecs',
            '--git-dir',
            repoGitDir,
            '--work-tree',
            wtDir,
            'checkout',
            targetSha,
            '--',
            ...present
          ],
          { timeout: 30000, env: { ...process.env, GIT_INDEX_FILE: overlayIndex } }
        );
      } finally {
        await rm(overlayIndex, { force: true }).catch(() => {});
      }
    }
  }

  // Also remove test files deleted by the PR (including legacy experiments where deleted
  // paths were stored inside testFiles), verified against baseSha so agent-new files stay safe.
  const absentFromTarget = uniqueTests.filter((f) => !presentSet.has(f));
  const candidateRemovals = [
    ...new Set([...deletedTestFiles.filter(Boolean), ...absentFromTarget])
  ];
  let removed = 0;
  if (candidateRemovals.length && baseSha) {
    const inBase = await listPathsInTree(repoDir, baseSha, candidateRemovals, gitBin);
    const wtRoot = path.resolve(wtDir) + path.sep;
    for (const rel of inBase) {
      const abs = path.resolve(wtDir, rel);
      if (!abs.startsWith(wtRoot)) continue;
      await rm(abs, { force: true });
      removed++;
    }
  }
  return { checkedOut: present.length, removed, checkedOutFiles: present };
}

function formatRunError(err) {
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  const msg = String(err?.message || err || 'Unknown error').trim();
  if (stderr && msg.startsWith('Command failed:')) {
    const firstLine = msg.split(/\r?\n/)[0];
    return `${stderr}\n(${firstLine.slice(0, 240)})`.slice(0, 1000);
  }
  return msg.slice(0, 1000);
}

function normalizeArenaParty(p, fallback) {
  return {
    agent: VALID_AGENTS.has(String(p?.agent || '').toLowerCase())
      ? String(p.agent).toLowerCase()
      : fallback?.agent || 'copilot',
    model: String(p?.model ?? fallback?.model ?? '')
      .trim()
      .slice(0, 120)
  };
}

function liveSummaryOf(live) {
  return {
    runId: live.runId,
    experimentId: live.experimentId,
    variantId: live.variantId,
    variantLabel: live.variantLabel,
    repeatIndex: live.repeatIndex,
    agent: live.agent,
    model: live.model,
    phase: live.phase,
    startedAt: live.startedAt,
    elapsedMs: Math.max(0, Date.now() - live.startedAt),
    counters: { ...live.counters },
    diffStats: { ...live.diffStats },
    filesChanged: live.filesChanged.slice(0, 60),
    latestSummary: live.latestSummary,
    eventCount: live.events.length
  };
}

export async function preflightExperiment(spec, bins = {}) {
  const caps = await detectCapabilities(bins);
  const needed = new Set(spec.variants.map((v) => v.agent));
  if (spec.variants.some((v) => v.rtk !== 'off')) needed.add('rtk');
  if (spec.variants.some((v) => v.graphify === 'on')) needed.add('graphify');
  if (spec.judge?.enabled) needed.add(spec.judge.agent || 'copilot');
  if (spec.arena?.enabled) {
    for (const party of [spec.arena.reviewer1, spec.arena.reviewer2, spec.arena.judge]) {
      needed.add(party?.agent || 'copilot');
    }
  }
  const missing = [...needed].filter((k) => !caps[k]?.available);
  if (missing.length) throw new Error(`Missing required CLI tool(s): ${missing.join(', ')}`);

  const resolvedBins = resolveBinaries(bins);
  for (const v of spec.variants) {
    if (v.baseRef) {
      await resolveBaseCommit(spec.repo, v.baseRef, resolvedBins.git);
    }
  }

  const needsConfig = spec.variants.some(
    (v) =>
      v.instructions === 'working-tree' ||
      v.skills?.useWorkingTree ||
      v.skills?.mode === 'select' ||
      v.mcp === 'select'
  );
  if (!needsConfig) return null;
  const ctx = await inspectConfigContext(spec.repo, { baseRef: spec.baseRef ?? spec.base_ref });
  const skills = new Set(
    ctx.skills
      .flatMap((s) => [s.name, s.dirName])
      .filter(Boolean)
      .map((s) => s.toLowerCase())
  );
  const servers = new Set(['github-mcp-server', ...ctx.mcpServers.map((m) => m.name)]);
  const missingSkills = new Set();
  const missingMcps = new Set();
  for (const v of spec.variants) {
    if (v.skills?.mode === 'select') {
      for (const name of v.skills.enable || []) {
        if (!skills.has(name.toLowerCase())) missingSkills.add(name);
      }
    }
    if (v.mcp === 'select') {
      for (const name of v.mcpServers || []) {
        if (!servers.has(name)) missingMcps.add(name);
      }
    }
  }
  if (missingSkills.size)
    throw new Error(`Selected skill(s) not found on disk: ${[...missingSkills].join(', ')}`);
  if (missingMcps.size)
    throw new Error(`Selected MCP server(s) not configured: ${[...missingMcps].join(', ')}`);
  return ctx;
}

export function requestExperimentCancel(db, id) {
  return (
    db
      .prepare(
        "UPDATE experiments SET cancel_requested=1 WHERE id=? AND status IN ('queued','running')"
      )
      .run(id).changes > 0
  );
}

function preventIdleSleep() {
  const commands = {
    darwin: ['/usr/bin/caffeinate', '-i', '/bin/cat'],
    linux: ['systemd-inhibit', '--what=sleep', '--why=Token Lab experiment', 'cat'],
    win32: [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -Name Power -Namespace TokenLab -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
       if (![TokenLab.Power]::SetThreadExecutionState(2147483649)) { exit 1 }
       [Console]::ReadLine() | Out-Null`
    ]
  };
  const command = commands[process.platform];
  if (!command) return () => {};
  const helper = spawn(command[0], command.slice(1), {
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true
  });
  let released = false;
  helper.once('error', (err) => console.warn(`Cannot prevent idle sleep: ${err.message}`));
  helper.once('exit', () => {
    if (!released) console.warn('Token Lab sleep prevention stopped unexpectedly.');
  });
  return () => {
    released = true;
    helper.stdin.end();
  };
}

export function createExperimentRunner(
  db,
  {
    emit = () => {},
    bins: binOverrides = {},
    killGraceMs = 4000,
    keepAwake = preventIdleSleep
  } = {}
) {
  const bins = resolveBinaries(binOverrides);
  const queue = [];
  const liveRuns = new Map(); // runId -> live run state
  const worktreeLocks = new Map(); // canonical repo path -> mutex
  let active = null; // { experimentId, abortController, promise }
  let closed = false;

  function withWorktreeLock(repo, fn) {
    const key = canonicalRepoPath(repo);
    let lock = worktreeLocks.get(key);
    if (!lock) {
      lock = createMutex();
      worktreeLocks.set(key, lock);
    }
    return lock(fn);
  }

  function createLiveTracker(experiment, runRow, variant) {
    const live = {
      runId: runRow.id,
      experimentId: experiment.id,
      variantId: runRow.variant_id,
      variantLabel: runRow.variant_label,
      repeatIndex: runRow.repeat_index,
      agent: variant.agent || 'copilot',
      model: variant.model || '',
      phase: 'setup',
      startedAt: Date.now(),
      wtDir: '',
      isolatedHome: null,
      sessionId: null,
      sawStdoutUsage: false,
      worktreeReady: false,
      setupUntracked: new Set(),
      harnessRecords: [],
      counters: {
        turns: 0,
        toolCalls: 0,
        input: 0,
        cached: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        estCostUsd: 0,
        credits: null
      },
      priorCounters: {
        turns: 0,
        toolCalls: 0,
        input: 0,
        cached: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        estCostUsd: 0,
        credits: null
      },
      usageTail: {
        files: new Map(),
        input: 0,
        cached: 0,
        output: 0,
        reasoning: 0,
        cost: 0,
        credits: 0,
        hasCredits: false,
        model: ''
      },
      diffStats: { files: 0, added: 0, deleted: 0 },
      filesChanged: [],
      finalResponse: '',
      latestSummary: 'Creating git worktree…',
      events: [],
      nextSeq: 1,
      dirtySeqs: new Set(),
      flushTimer: null,
      diffTimer: null,
      usagePollTimer: null,
      diffScanInFlight: false,
      destroyed: false
    };
    liveRuns.set(runRow.id, live);

    const flush = (force = false) => {
      if (live.destroyed && !force) return;
      if (live.flushTimer) {
        clearTimeout(live.flushTimer);
        live.flushTimer = null;
      }
      const changed = [];
      if (live.dirtySeqs.size) {
        const bySeq = new Map(live.events.map((e) => [e.seq, e]));
        for (const seq of live.dirtySeqs) {
          const item = bySeq.get(seq);
          if (item) changed.push(item);
        }
        live.dirtySeqs.clear();
      }
      emit({
        kind: 'run_activity',
        ...liveSummaryOf(live),
        events: changed
      });
    };

    const scheduleFlush = () => {
      if (live.destroyed || live.flushTimer) return;
      live.flushTimer = setTimeout(() => flush(false), 300);
      live.flushTimer.unref();
    };

    const pushEvent = (entry) => {
      const seq = live.nextSeq++;
      const full = {
        seq,
        ts: Date.now(),
        elapsedMs: Math.max(0, Date.now() - live.startedAt),
        kind: entry.kind || 'phase',
        tool: entry.tool || '',
        callId: entry.callId || null,
        summary: clipText(entry.summary || '', 240),
        detail: entry.detail ? clipBlock(entry.detail) : '',
        output: entry.output ? clipBlock(entry.output) : '',
        status: entry.status || 'ok',
        durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : null,
        filePaths: Array.isArray(entry.filePaths) ? entry.filePaths : [],
        ...(entry.skillName ? { skillName: entry.skillName } : {}),
        ...(entry.mcpServer ? { mcpServer: entry.mcpServer } : {})
      };
      live.events.push(full);
      if (live.events.length > MAX_TRACE_EVENTS) {
        live.events.splice(0, live.events.length - MAX_TRACE_EVENTS);
      }
      live.dirtySeqs.add(seq);
      if (full.summary) {
        live.latestSummary = full.tool ? `${full.tool}: ${full.summary}` : full.summary;
      }
      scheduleFlush();
      return full;
    };

    const setPhase = (phase, message) => {
      live.phase = phase;
      if (message) {
        live.latestSummary = clipText(message, 200);
        pushEvent({ kind: 'phase', tool: phase, summary: message, status: 'ok' });
      }
      flush(false);
    };

    const refreshFileStatsNow = async () => {
      if (live.destroyed || !live.worktreeReady || !live.wtDir || live.diffScanInFlight) return;
      live.diffScanInFlight = true;
      try {
        const res = await captureLiveWorktreeDiff(live.wtDir, bins.git, {
          ignoreUntracked: live.setupUntracked,
          harnessRecords: live.harnessRecords,
          includePatch: false
        });
        if (!live.destroyed) {
          live.diffStats = res.stats;
          live.filesChanged = res.files;
          scheduleFlush();
        }
      } finally {
        live.diffScanInFlight = false;
      }
    };

    const scheduleFileStatRefresh = () => {
      if (live.destroyed || !live.worktreeReady || live.diffTimer) return;
      live.diffTimer = setTimeout(() => {
        live.diffTimer = null;
        void refreshFileStatsNow();
      }, 1500);
      live.diffTimer.unref();
    };

    let usageScanPromise = null;
    const refreshUsageNow = () => {
      if (live.destroyed || live.agent !== 'copilot' || !live.isolatedHome || live.sawStdoutUsage) {
        return Promise.resolve();
      }
      if (usageScanPromise) return usageScanPromise;
      usageScanPromise = (async () => {
        const sessDir = path.join(live.isolatedHome, 'session-state');
        const candidates = new Set();
        if (live.sessionId) {
          candidates.add(path.join(sessDir, live.sessionId, 'events.jsonl'));
        }
        try {
          const entries = await readdir(sessDir, { withFileTypes: true });
          for (const ent of entries) {
            if (ent.isDirectory()) candidates.add(path.join(sessDir, ent.name, 'events.jsonl'));
          }
        } catch {}

        let updated = false;
        const CHUNK_MAX = 2 * 1024 * 1024;
        for (const filePath of candidates) {
          if (live.destroyed || live.sawStdoutUsage) return;
          const st = await stat(filePath).catch(() => null);
          if (!st || !st.isFile()) continue;
          let cur = live.usageTail.files.get(filePath);
          if (!cur) {
            cur = { offset: 0 };
            live.usageTail.files.set(filePath, cur);
          }
          if (st.size <= cur.offset) continue;

          let fh;
          try {
            fh = await open(filePath, 'r');
            while (cur.offset < st.size && !live.destroyed && !live.sawStdoutUsage) {
              const toRead = Math.min(CHUNK_MAX, st.size - cur.offset);
              const buf = Buffer.alloc(toRead);
              const { bytesRead } = await fh.read(buf, 0, toRead, cur.offset);
              if (!bytesRead) break;
              const nl = buf.lastIndexOf(0x0a, bytesRead - 1);
              if (nl === -1) {
                if (bytesRead < CHUNK_MAX) break;
                cur.offset += bytesRead;
                continue;
              }
              cur.offset += nl + 1;
              const text = buf.subarray(0, nl).toString('utf8');
              for (const rawLine of text.split(/\r?\n/)) {
                if (!rawLine || !rawLine.includes('"session.usage_record"')) continue;
                const obj = parseJsonSafe(rawLine, null);
                if (obj?.type !== 'session.usage_record') continue;
                const d = obj.data && typeof obj.data === 'object' ? obj.data : obj;
                const u = d.usage;
                if (!u || typeof u !== 'object') continue;
                const inp = num(u.inputTokens ?? u.input_tokens);
                const out = num(u.outputTokens ?? u.output_tokens);
                if (!inp && !out) continue;
                const cached = Math.min(inp, num(u.cacheReadTokens ?? u.cached_input_tokens));
                const reasoning = Math.min(
                  out,
                  num(u.reasoningTokens ?? u.reasoning_output_tokens)
                );
                const m = u.model || u.responseModel || live.model || 'unknown';
                live.usageTail.input += inp;
                live.usageTail.cached += cached;
                live.usageTail.output += out;
                live.usageTail.reasoning += reasoning;
                live.usageTail.cost += eventCost({
                  model: m,
                  input: inp,
                  cached,
                  output: out,
                  reasoning
                }).cost;
                const cr = extractCopilotCredits(u, d);
                if (cr !== null) {
                  live.usageTail.credits += cr;
                  live.usageTail.hasCredits = true;
                }
                if (m && m !== 'unknown') live.usageTail.model = m;
                updated = true;
              }
            }
          } catch {
            // File may be concurrently created/rotated; retry on next poll.
          } finally {
            await fh?.close().catch(() => {});
          }
        }

        if (updated && !live.destroyed && !live.sawStdoutUsage) {
          const base = live.priorCounters;
          live.counters.input = base.input + live.usageTail.input;
          live.counters.cached = base.cached + live.usageTail.cached;
          live.counters.output = base.output + live.usageTail.output;
          live.counters.reasoning = base.reasoning + live.usageTail.reasoning;
          live.counters.total = live.counters.input + live.counters.output;
          live.counters.estCostUsd = base.estCostUsd + live.usageTail.cost;
          if (live.usageTail.hasCredits || base.credits !== null) {
            live.counters.credits = (base.credits || 0) + live.usageTail.credits;
          }
          if (live.usageTail.model) live.model = live.usageTail.model;
          scheduleFlush();
        }
      })().finally(() => {
        usageScanPromise = null;
      });
      return usageScanPromise;
    };
    live.refreshUsageNow = refreshUsageNow;

    const startUsagePolling = (isolatedHome) => {
      live.isolatedHome = isolatedHome || null;
      if (live.agent !== 'copilot' || !live.isolatedHome || live.usagePollTimer || live.destroyed) {
        return;
      }
      live.usagePollTimer = setInterval(() => {
        void refreshUsageNow();
      }, 1500);
      live.usagePollTimer.unref();
    };

    const stopUsagePolling = () => {
      if (live.usagePollTimer) {
        clearInterval(live.usagePollTimer);
        live.usagePollTimer = null;
      }
    };

    const ingestAgentLine = (line, stream) => {
      if (stream !== 'stdout') {
        const trimmed = String(line ?? '').trim();
        if (trimmed && !trimmed.startsWith('{')) {
          live.latestSummary = clipText(trimmed, 180);
          scheduleFlush();
        }
        return;
      }
      if (
        live.agent === 'copilot' &&
        live.isolatedHome &&
        !live.sawStdoutUsage &&
        (line.includes('"session.usage_checkpoint"') ||
          line.includes('"model.call_finished"') ||
          line.includes('"assistant.turn_end"') ||
          line.includes('"assistant.message"'))
      ) {
        void refreshUsageNow();
      }
      const parsed = parseAgentStreamLine(live.agent, line, live.model || 'unknown');
      if (!parsed) return;
      if (parsed.sessionId && !live.sessionId) live.sessionId = parsed.sessionId;
      if (parsed.model) live.model = parsed.model;
      if (parsed.turnsDelta) live.counters.turns += parsed.turnsDelta;
      if (parsed.usageDelta) {
        const u = parsed.usageDelta;
        live.sawStdoutUsage = true;
        live.counters.input += u.input;
        live.counters.cached += u.cached;
        live.counters.output += u.output;
        live.counters.reasoning += u.reasoning;
        live.counters.total = live.counters.input + live.counters.output;
        live.counters.estCostUsd += eventCost({
          model: u.model || live.model || 'unknown',
          input: u.input,
          cached: u.cached,
          output: u.output,
          reasoning: u.reasoning
        }).cost;
        if (Number.isFinite(u.credits) && u.credits >= 0) {
          live.counters.credits = (live.counters.credits || 0) + u.credits;
        }
      }
      if (parsed.usageTotal) {
        const u = parsed.usageTotal;
        const base = live.priorCounters;
        live.sawStdoutUsage = true;
        live.counters.input = base.input + u.input;
        live.counters.cached = base.cached + u.cached;
        live.counters.output = base.output + u.output;
        live.counters.reasoning = base.reasoning + u.reasoning;
        live.counters.total = live.counters.input + live.counters.output;
        if (u.turns) live.counters.turns = base.turns + u.turns;
        live.counters.estCostUsd =
          base.estCostUsd +
          (u.nativeCost !== null && u.nativeCost !== undefined
            ? u.nativeCost
            : eventCost({
                model: live.model || u.model || 'unknown',
                input: u.input,
                cached: u.cached,
                output: u.output,
                reasoning: u.reasoning
              }).cost);
        if (Number.isFinite(u.credits) && u.credits >= 0) {
          live.counters.credits = (base.credits || 0) + u.credits;
        }
      }

      let sawFileMutation = false;
      for (const ev of parsed.events) {
        if (ev.kind === 'tool_start') {
          live.counters.toolCalls++;
          pushEvent({
            kind: 'tool_call',
            tool: ev.tool,
            callId: ev.callId,
            summary: ev.summary,
            detail: ev.detail,
            status: 'running',
            filePaths: ev.filePaths,
            skillName: ev.skillName,
            mcpServer: ev.mcpServer
          });
          if (ev.mutatesFiles) sawFileMutation = true;
        } else if (ev.kind === 'tool_end') {
          let match = null;
          if (ev.callId) {
            for (let i = live.events.length - 1; i >= 0; i--) {
              if (live.events[i].callId === ev.callId) {
                match = live.events[i];
                break;
              }
            }
          }
          if (!match && ev.tool) {
            for (let i = live.events.length - 1; i >= 0; i--) {
              if (
                live.events[i].kind === 'tool_call' &&
                live.events[i].tool === ev.tool &&
                live.events[i].status === 'running'
              ) {
                match = live.events[i];
                break;
              }
            }
          }
          if (match) {
            match.status = ev.status || 'ok';
            match.durationMs =
              ev.durationMs !== null && ev.durationMs !== undefined
                ? ev.durationMs
                : Math.max(0, Date.now() - match.ts);
            if (ev.output) match.output = ev.output;
            if (ev.filePaths?.length) {
              match.filePaths = [...new Set([...(match.filePaths || []), ...ev.filePaths])];
            }
            live.dirtySeqs.add(match.seq);
            scheduleFlush();
          } else {
            live.counters.toolCalls++;
            pushEvent({
              kind: 'tool_call',
              tool: ev.tool || 'tool',
              callId: ev.callId,
              summary: ev.summary || ev.tool || 'tool call',
              detail: ev.detail || '',
              output: ev.output || '',
              status: ev.status || 'ok',
              durationMs: ev.durationMs,
              filePaths: ev.filePaths
            });
          }
          if (ev.mutatesFiles) sawFileMutation = true;
        } else if (ev.kind === 'message') {
          if (ev.tool !== 'reasoning') {
            const candidate = String(ev.fullText || ev.detail || ev.summary || '').trim();
            if (candidate) live.finalResponse = capText(candidate, MAX_FINAL_RESPONSE_BYTES);
          }
          pushEvent({
            kind: 'message',
            tool: ev.tool || '',
            summary: ev.summary,
            detail: ev.detail,
            status: 'ok'
          });
        }
      }
      if (sawFileMutation) scheduleFileStatRefresh();
      else scheduleFlush();
    };

    const destroy = () => {
      live.destroyed = true;
      live.worktreeReady = false;
      stopUsagePolling();
      if (live.flushTimer) {
        clearTimeout(live.flushTimer);
        live.flushTimer = null;
      }
      if (live.diffTimer) {
        clearTimeout(live.diffTimer);
        live.diffTimer = null;
      }
      liveRuns.delete(runRow.id);
    };

    const beginAttempt = (baseCounters) => {
      live.priorCounters = {
        turns: baseCounters.turns || 0,
        toolCalls: baseCounters.toolCalls || 0,
        input: baseCounters.input || 0,
        cached: baseCounters.cached || 0,
        output: baseCounters.output || 0,
        reasoning: baseCounters.reasoning || 0,
        total: baseCounters.total || 0,
        estCostUsd: baseCounters.estCostUsd || 0,
        credits: baseCounters.credits ?? null
      };
      live.sawStdoutUsage = false;
      live.sessionId = null;
      live.usageTail = {
        files: new Map(),
        input: 0,
        cached: 0,
        output: 0,
        reasoning: 0,
        cost: 0,
        credits: 0,
        hasCredits: false,
        model: ''
      };
    };

    return {
      live,
      pushEvent,
      setPhase,
      ingestAgentLine,
      beginAttempt,
      flush,
      refreshFileStatsNow,
      refreshUsageNow,
      startUsagePolling,
      stopUsagePolling,
      destroy
    };
  }

  async function executeSingleRun(
    experiment,
    runRow,
    abortController,
    verifyGate,
    expConfigCtx = null
  ) {
    const variant = parseJsonSafe(runRow.config_json, {});
    const startedAt = Date.now();
    db.prepare('UPDATE experiment_runs SET status=?, started_at=? WHERE id=?').run(
      'running',
      startedAt,
      runRow.id
    );
    const tracker = createLiveTracker(experiment, runRow, variant);
    emit({
      kind: 'run_started',
      experimentId: experiment.id,
      runId: runRow.id,
      variantLabel: runRow.variant_label,
      repeatIndex: runRow.repeat_index,
      live: liveSummaryOf(tracker.live)
    });

    const runTmp = await mkdtemp(path.join(os.tmpdir(), `token-lab-run-${runRow.id}-`));
    const wtDir = path.join(runTmp, 'worktree');
    const runEnv = { ...process.env, TOKEN_LAB_DATA: path.join(runTmp, 'token-lab-data') };
    tracker.live.wtDir = wtDir;
    let worktreeCreated = false;
    let harnessRecords = [];
    let lastEmit = 0;

    const overlayTests = Array.isArray(experiment.source?.testFiles)
      ? experiment.source.testFiles
      : [];
    const overlayDeleted = Array.isArray(experiment.source?.deletedTestFiles)
      ? experiment.source.deletedTestFiles
      : [];
    const hasPrTests =
      experiment.mode === 'replay' &&
      Boolean(experiment.source?.targetSha) &&
      (overlayTests.length > 0 || overlayDeleted.length > 0);
    const prTestsMode = hasPrTests
      ? pickEnum(experiment.source?.prTests, VALID_PR_TESTS, 'tdd')
      : 'off';
    let preOverlayRes = { checkedOut: 0, removed: 0, checkedOutFiles: [] };

    try {
      let variantBaseSha = experiment.base_sha;
      if (experiment.mode === 'replay') {
        preOverlayRes = await createIsolatedReplayRepo(
          experiment.repo,
          experiment.base_sha,
          wtDir,
          runTmp,
          bins.git,
          prTestsMode === 'tdd'
            ? {
                targetSha: experiment.source.targetSha,
                testFiles: overlayTests,
                deletedTestFiles: overlayDeleted
              }
            : null
        );
        if (preOverlayRes.checkedOut > 0 || preOverlayRes.removed > 0) {
          tracker.pushEvent({
            kind: 'phase',
            tool: 'setup',
            summary: `Pre-loaded ${preOverlayRes.checkedOut + preOverlayRes.removed} PR test file(s) (TDD mode)`,
            status: 'ok'
          });
        }
      } else {
        if (variant.baseRef) {
          variantBaseSha = await resolveBaseCommit(experiment.repo, variant.baseRef, bins.git);
        }
        await withWorktreeLock(experiment.repo, () =>
          execFileAsync(
            bins.git,
            ['-C', experiment.repo, 'worktree', 'add', '--detach', wtDir, variantBaseSha],
            { timeout: 60000 }
          )
        );
        worktreeCreated = true;
      }

      if (experiment.setup_cmd) {
        tracker.setPhase('setup', `Running setup: ${experiment.setup_cmd}`);
        emit({
          kind: 'run_progress',
          experimentId: experiment.id,
          runId: runRow.id,
          phase: 'setup',
          elapsedMs: 0,
          tail: `Running setup: ${experiment.setup_cmd}`
        });
        const setupRes = await spawnManaged('sh', ['-c', experiment.setup_cmd], {
          cwd: wtDir,
          env: runEnv,
          timeoutMs: experiment.timeout_sec * 1000,
          signal: abortController.signal,
          killGraceMs
        });
        if (setupRes.aborted)
          throw Object.assign(new Error('Cancelled during setup'), { cancelled: true });
        if (setupRes.timedOut)
          throw Object.assign(new Error('Setup command timed out'), { timedOut: true });
        if (setupRes.exitCode !== 0) {
          throw new Error(
            `setup_cmd failed (exit ${setupRes.exitCode}): ${capTail(setupRes.stderr || setupRes.stdout, 1000)}`
          );
        }
      }

      const setupUntracked = experiment.setup_cmd
        ? await listUntracked(wtDir, bins.git)
        : new Set();
      tracker.live.setupUntracked = setupUntracked;

      const preOverlayApplied = preOverlayRes.checkedOut > 0 || preOverlayRes.removed > 0;
      const initialPrompt =
        prTestsMode === 'tdd' && preOverlayApplied
          ? buildTddPrompt(experiment.prompt, {
              testFiles: preOverlayRes.checkedOutFiles,
              verifyCmd: experiment.verify_cmd
            })
          : experiment.prompt;

      const maxVerifyRetries = experiment.verify_cmd
        ? clampVerifyRetries(experiment.verify_retries, 3)
        : 0;
      const maxAttempts = 1 + maxVerifyRetries;
      const deadlineMs = Date.now() + experiment.timeout_sec * 1000;
      const afterOverlayExcludes = new Set([...overlayTests, ...overlayDeleted]);

      let durationMs = 0;
      let firstTokenMs = null;
      const telemetry = {
        input: 0,
        cached: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        estCostUsd: 0,
        credits: null,
        turns: 0,
        toolCalls: 0,
        sessionId: null
      };
      let rtkStats = null;
      let diff = { files: 0, added: 0, deleted: 0, changedFiles: [], patch: '' };
      let testOverlayApplied = preOverlayApplied ? 1 : 0;
      let afterOverlayApplied = false;
      let verifyExitCode = null;
      let verifyDurationMs = null;
      let verifyOutput = '';
      let verifyAttempts = 0;
      let configSnapshotMeta = null;
      let agentRes = { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false };

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          agentRes = { exitCode: null, stdout: '', stderr: '', timedOut: true, aborted: false };
          break;
        }

        const attemptTmp = attempt === 1 ? runTmp : path.join(runTmp, `retry-${attempt - 1}`);
        if (attempt > 1) {
          await mkdir(attemptTmp, { recursive: true });
          tracker.beginAttempt(telemetry);
        }

        const applied = await applyVariantHarness(
          wtDir,
          attemptTmp,
          variant,
          bins,
          abortController.signal,
          {
            configSnapshot: expConfigCtx?.snapshot || null,
            discoveredSkills: expConfigCtx?.ctx?.skills || [],
            repoRoot: experiment.repo
          }
        );
        harnessRecords = applied.harnessRecords;
        configSnapshotMeta = {
          ...applied.configSnapshotMeta,
          baseRef: variant.baseRef || experiment.base_ref,
          baseSha: variantBaseSha
        };
        tracker.live.harnessRecords = harnessRecords;
        tracker.live.worktreeReady = true;

        const agentPrompt =
          attempt === 1
            ? initialPrompt
            : buildVerifyRetryPrompt(experiment.prompt, {
                verifyCmd: experiment.verify_cmd,
                verifyExitCode,
                verifyOutput,
                attempt,
                maxRetries: maxVerifyRetries,
                tddTestFiles:
                  prTestsMode === 'tdd' && preOverlayApplied ? preOverlayRes.checkedOutFiles : []
              });

        const inv = await buildAgentInvocation(variant, agentPrompt, {
          wtDir,
          runTmp: attemptTmp,
          customInstrDir: applied.customInstrDir,
          stagedSkillsDir: applied.stagedSkillsDir,
          rawMcpMap: expConfigCtx?.rawMcpMap || null,
          repoRoot: experiment.repo,
          bins
        });

        const stdoutLines = [];
        const t0 = performance.now();
        tracker.startUsagePolling(inv.isolatedHome);
        tracker.setPhase(
          'agent',
          attempt === 1
            ? `Started ${variant.agent}${variant.model ? ` (${variant.model})` : ''}`
            : `Retry ${attempt - 1}/${maxVerifyRetries}: fixing failing tests (${variant.agent}${variant.model ? ` · ${variant.model}` : ''})`
        );

        const idleTimeoutMs =
          experiment.idle_timeout_sec > 0 ? experiment.idle_timeout_sec * 1000 : 0;
        agentRes = await spawnManaged(inv.bin, inv.args, {
          cwd: wtDir,
          env: { ...inv.env, TOKEN_LAB_DATA: runEnv.TOKEN_LAB_DATA },
          timeoutMs: remainingMs,
          idleTimeoutMs,
          signal: abortController.signal,
          killGraceMs,
          onLine: (line, stream) => {
            if (stream === 'stdout') {
              stdoutLines.push(line);
              if (firstTokenMs === null && isFirstAssistantEvent(variant.agent, line)) {
                firstTokenMs = Math.round(performance.now() - t0);
              }
            }
            tracker.ingestAgentLine(line, stream);
            const now = Date.now();
            if (now - lastEmit >= 750) {
              lastEmit = now;
              emit({
                kind: 'run_progress',
                experimentId: experiment.id,
                runId: runRow.id,
                phase: 'agent',
                elapsedMs: durationMs + Math.round(performance.now() - t0),
                tail: tracker.live.latestSummary || line.slice(0, 180)
              });
            }
          }
        });

        durationMs += Math.round(performance.now() - t0);
        tracker.stopUsagePolling();
        await tracker.refreshUsageNow();

        if (variant.agent === 'copilot' && inv.isolatedHome) {
          const hadFailure = Boolean(
            agentRes.timedOut || agentRes.idleTimedOut || agentRes.exitCode !== 0
          );
          const diag = await extractCopilotLogDiagnostics(inv.isolatedHome, {
            includeTailOnEmpty: hadFailure
          });
          if (diag?.lines.length) {
            tracker.pushEvent({
              kind: 'phase',
              tool: 'copilot-log',
              summary:
                diag.matchedCount > 0
                  ? `Copilot log: ${diag.matchedCount} retry/error line(s)`
                  : `Copilot log tail (${diag.lines.length} line(s))`,
              detail: diag.lines.join('\n'),
              status: diag.matchedCount > 0 || hadFailure ? 'error' : 'ok'
            });
          }
        }

        let attemptTel = extractTelemetryFromLines(variant.agent, stdoutLines, variant.model);
        if (!attemptTel.total || (variant.agent === 'copilot' && attemptTel.credits === null)) {
          const fb = await readUsageFallback(variant.agent, {
            usageFile: inv.usageFile,
            isolatedHome: inv.isolatedHome,
            modelHint: variant.model
          });
          if (fb) {
            attemptTel = !attemptTel.total
              ? {
                  ...fb,
                  turns: fb.turns || attemptTel.turns,
                  toolCalls: fb.toolCalls || attemptTel.toolCalls,
                  sessionId: fb.sessionId || attemptTel.sessionId
                }
              : {
                  ...attemptTel,
                  credits: fb.credits ?? attemptTel.credits
                };
          }
        }
        if (attemptTel.credits === null && tracker.live.usageTail.hasCredits) {
          attemptTel.credits = tracker.live.usageTail.credits;
        }
        telemetry.input += attemptTel.input;
        telemetry.cached += attemptTel.cached;
        telemetry.output += attemptTel.output;
        telemetry.reasoning += attemptTel.reasoning;
        telemetry.total += attemptTel.total;
        telemetry.estCostUsd += attemptTel.estCostUsd;
        if (attemptTel.credits !== null && Number.isFinite(attemptTel.credits)) {
          telemetry.credits = (telemetry.credits || 0) + attemptTel.credits;
        }
        telemetry.turns += attemptTel.turns;
        telemetry.toolCalls += attemptTel.toolCalls;
        if (attemptTel.sessionId) telemetry.sessionId = attemptTel.sessionId;

        if (telemetry.total > 0) {
          tracker.live.counters.input = telemetry.input;
          tracker.live.counters.cached = telemetry.cached;
          tracker.live.counters.output = telemetry.output;
          tracker.live.counters.reasoning = telemetry.reasoning;
          tracker.live.counters.total = telemetry.total;
          tracker.live.counters.estCostUsd = telemetry.estCostUsd;
          if (telemetry.credits !== null) tracker.live.counters.credits = telemetry.credits;
          if (telemetry.turns) tracker.live.counters.turns = telemetry.turns;
          if (telemetry.toolCalls) tracker.live.counters.toolCalls = telemetry.toolCalls;
          tracker.flush(false);
        }

        if (variant.rtk !== 'off') {
          rtkStats = await captureRtkStats(wtDir, bins.rtk);
        }

        await restoreHarnessFiles(wtDir, harnessRecords);
        harnessRecords = [];
        tracker.live.harnessRecords = [];
        diff = await captureWorktreeDiff(
          wtDir,
          bins.git,
          setupUntracked,
          afterOverlayApplied ? afterOverlayExcludes : null
        );
        tracker.live.diffStats = { files: diff.files, added: diff.added, deleted: diff.deleted };

        if (agentRes.aborted || agentRes.timedOut || agentRes.exitCode !== 0) break;

        if (prTestsMode === 'tdd' || prTestsMode === 'after') {
          const verb = prTestsMode === 'tdd' || afterOverlayApplied ? 'Restoring' : 'Overlaying';
          tracker.setPhase(
            'verify',
            `${verb} ${overlayTests.length + overlayDeleted.length} PR test file(s)…`
          );
          emit({
            kind: 'run_progress',
            experimentId: experiment.id,
            runId: runRow.id,
            phase: 'verify',
            elapsedMs: durationMs,
            tail: `${verb} ${overlayTests.length + overlayDeleted.length} PR test file(s) before verify…`
          });
          const overlayRes = await overlayPrTestFiles(wtDir, {
            repoDir: experiment.repo,
            baseSha: experiment.base_sha,
            targetSha: experiment.source.targetSha,
            testFiles: overlayTests,
            deletedTestFiles: overlayDeleted,
            gitBin: bins.git
          });
          if (overlayRes.checkedOut > 0 || overlayRes.removed > 0) {
            testOverlayApplied = 1;
            if (prTestsMode === 'after') afterOverlayApplied = true;
          }
        }

        if (!experiment.verify_cmd) break;

        const attemptTag = maxAttempts > 1 ? ` (attempt ${attempt}/${maxAttempts})` : '';
        const runVerify = async () => {
          if (abortController.signal.aborted) return;
          tracker.setPhase('verify', `Verifying${attemptTag}: ${experiment.verify_cmd}`);
          emit({
            kind: 'run_progress',
            experimentId: experiment.id,
            runId: runRow.id,
            phase: 'verify',
            elapsedMs: durationMs,
            tail: `Verifying${attemptTag}: ${experiment.verify_cmd}`
          });
          const vt0 = performance.now();
          const vRes = await spawnManaged('sh', ['-c', experiment.verify_cmd], {
            cwd: wtDir,
            env: runEnv,
            timeoutMs: Math.min(Math.max(1000, deadlineMs - Date.now()), 300000),
            signal: abortController.signal,
            killGraceMs
          });
          verifyDurationMs = Math.round(performance.now() - vt0);
          verifyExitCode = vRes.timedOut ? 124 : (vRes.exitCode ?? 1);
          verifyAttempts++;
          verifyOutput = capTail(
            [vRes.stdout, vRes.stderr].filter(Boolean).join('\n').trim(),
            MAX_STORE_BYTES
          );
          tracker.pushEvent({
            kind: 'phase',
            tool: 'verify',
            summary:
              verifyExitCode === 0
                ? `Verify passed${attemptTag} (${verifyDurationMs}ms)`
                : `Verify failed${attemptTag} (exit ${verifyExitCode})`,
            output: verifyOutput.slice(-1500),
            status: verifyExitCode === 0 ? 'ok' : 'error',
            durationMs: verifyDurationMs
          });
        };
        if (verifyGate) {
          await verifyGate.run(runVerify, () => {
            tracker.setPhase('verify_queued', 'Waiting for verify slot…');
            emit({
              kind: 'run_progress',
              experimentId: experiment.id,
              runId: runRow.id,
              phase: 'verify_queued',
              elapsedMs: durationMs,
              tail: 'Waiting for verify slot…'
            });
          });
        } else {
          await runVerify();
        }

        if (verifyExitCode === 0 || abortController.signal.aborted) break;
      }

      let refChangedFiles = experiment.source?.changedFiles || [];
      if (prTestsMode === 'tdd' && preOverlayApplied && refChangedFiles.length) {
        const preloadedSet = new Set([...overlayTests, ...overlayDeleted]);
        const nonTestRef = refChangedFiles.filter((f) => !preloadedSet.has(f));
        if (nonTestRef.length) refChangedFiles = nonTestRef;
      }
      const diffOverlapPct =
        experiment.mode === 'replay' && refChangedFiles.length
          ? computeFileOverlapPct(diff.changedFiles, refChangedFiles)
          : null;

      const status = agentRes.aborted
        ? 'cancelled'
        : agentRes.timedOut
          ? 'timeout'
          : agentRes.exitCode === 0
            ? 'done'
            : 'failed';
      const fmtDurationSec = (s) => (s % 60 === 0 ? `${s / 60}m` : `${s}s`);
      const errMsg = agentRes.idleTimedOut
        ? `Agent stalled (no output for ${fmtDurationSec(experiment.idle_timeout_sec)})`
        : agentRes.timedOut
          ? `Agent timed out after ${fmtDurationSec(experiment.timeout_sec)}`
          : agentRes.aborted
            ? 'Cancelled'
            : agentRes.exitCode !== 0
              ? capTail(
                  agentRes.stderr.trim() ||
                    extractCliErrorFromStdout(agentRes.stdout) ||
                    `Agent exited with code ${agentRes.exitCode}`,
                  1000
                )
              : '';

      const traceJson = serializeTrace(tracker.live.events);
      const traceMetrics = analyzeRunTrace(tracker.live.events, variant);
      const finalResponse = capText(tracker.live.finalResponse || '', MAX_FINAL_RESPONSE_BYTES);
      db.prepare(
        `UPDATE experiment_runs SET
          status=?, finished_at=?, duration_ms=?, first_token_ms=?,
          input_tokens=?, cached_tokens=?, output_tokens=?, reasoning_tokens=?, total_tokens=?,
          est_cost_usd=?, credits=?, turns=?, tool_calls=?, rtk_stats_json=?,
          verify_exit_code=?, verify_duration_ms=?, verify_attempts=?, verify_output=?,
          diff_files=?, diff_added=?, diff_deleted=?, diff_overlap_pct=?, test_overlay_applied=?, diff_patch=?,
          trace_json=?, final_response=?, config_snapshot_json=?, trace_metrics_json=?,
          session_id=?, worktree_path=?, error=?
         WHERE id=?`
      ).run(
        status,
        Date.now(),
        durationMs,
        firstTokenMs,
        telemetry.input,
        telemetry.cached,
        telemetry.output,
        telemetry.reasoning,
        telemetry.total,
        telemetry.estCostUsd,
        telemetry.credits,
        telemetry.turns,
        telemetry.toolCalls,
        rtkStats ? JSON.stringify(rtkStats) : null,
        verifyExitCode,
        verifyDurationMs,
        verifyAttempts,
        verifyOutput,
        diff.files,
        diff.added,
        diff.deleted,
        diffOverlapPct,
        testOverlayApplied,
        diff.patch,
        traceJson,
        finalResponse,
        configSnapshotMeta ? JSON.stringify(configSnapshotMeta) : null,
        JSON.stringify(traceMetrics),
        telemetry.sessionId,
        experiment.keep_worktrees ? wtDir : '',
        errMsg,
        runRow.id
      );

      if (experiment.judge?.enabled && status === 'done' && !abortController.signal.aborted) {
        tracker.setPhase(
          'judge',
          `Judging with ${experiment.judge.agent}${experiment.judge.model ? ` (${experiment.judge.model})` : ''}…`
        );
        emit({
          kind: 'run_progress',
          experimentId: experiment.id,
          runId: runRow.id,
          phase: 'judge',
          elapsedMs: durationMs,
          tail: `Judging with ${experiment.judge.agent}${experiment.judge.model ? ` (${experiment.judge.model})` : ''}…`
        });
        try {
          const freshRun = getExperimentRun(db, runRow.id);
          const verdict = await runBlindJudge(experiment, freshRun, experiment.judge, {
            bins,
            signal: abortController.signal,
            killGraceMs
          });
          db.prepare('UPDATE experiment_runs SET judge_score=?, judge_json=? WHERE id=?').run(
            verdict.overall,
            JSON.stringify(verdict),
            runRow.id
          );
        } catch (je) {
          db.prepare('UPDATE experiment_runs SET judge_json=? WHERE id=?').run(
            JSON.stringify({ error: je.message }),
            runRow.id
          );
        }
      }

      tracker.flush(true);
      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status });
    } catch (err) {
      const st = err.cancelled ? 'cancelled' : err.timedOut ? 'timeout' : 'failed';
      const errText = formatRunError(err);
      tracker.pushEvent({ kind: 'phase', tool: 'error', summary: errText, status: 'error' });
      db.prepare(
        'UPDATE experiment_runs SET status=?, finished_at=?, trace_json=?, error=? WHERE id=?'
      ).run(st, Date.now(), serializeTrace(tracker.live.events), errText, runRow.id);
      tracker.flush(true);
      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status: st });
    } finally {
      tracker.destroy();
      if (worktreeCreated && !experiment.keep_worktrees) {
        await withWorktreeLock(experiment.repo, () =>
          execFileAsync(bins.git, ['-C', experiment.repo, 'worktree', 'remove', '--force', wtDir], {
            timeout: 30000
          })
        ).catch(() => {});
      }
      if (!experiment.keep_worktrees) {
        await rm(runTmp, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function executeReferenceVerify(experiment, runRow, abortController, verifyGate) {
    const targetSha = experiment.source?.targetSha;
    if (!targetSha || !experiment.verify_cmd) {
      db.prepare('UPDATE experiment_runs SET status=?, finished_at=? WHERE id=?').run(
        'done',
        Date.now(),
        runRow.id
      );
      return;
    }
    db.prepare('UPDATE experiment_runs SET status=?, started_at=? WHERE id=?').run(
      'running',
      Date.now(),
      runRow.id
    );
    const tracker = createLiveTracker(experiment, runRow, { agent: 'original', model: '' });
    emit({
      kind: 'run_started',
      experimentId: experiment.id,
      runId: runRow.id,
      variantLabel: runRow.variant_label,
      repeatIndex: 0,
      live: liveSummaryOf(tracker.live)
    });

    const runTmp = await mkdtemp(path.join(os.tmpdir(), `token-lab-ref-${runRow.id}-`));
    const wtDir = path.join(runTmp, 'worktree');
    const runEnv = { ...process.env, TOKEN_LAB_DATA: path.join(runTmp, 'token-lab-data') };
    tracker.live.wtDir = wtDir;
    let worktreeCreated = false;
    try {
      await withWorktreeLock(experiment.repo, () =>
        execFileAsync(
          bins.git,
          ['-C', experiment.repo, 'worktree', 'add', '--detach', wtDir, targetSha],
          { timeout: 60000 }
        )
      );
      worktreeCreated = true;

      if (experiment.setup_cmd) {
        tracker.setPhase('setup', `Setup on Original PR: ${experiment.setup_cmd}`);
        const setupRes = await spawnManaged('sh', ['-c', experiment.setup_cmd], {
          cwd: wtDir,
          env: runEnv,
          timeoutMs: experiment.timeout_sec * 1000,
          signal: abortController.signal,
          killGraceMs
        });
        if (setupRes.exitCode !== 0) {
          throw new Error(`setup_cmd failed on original (exit ${setupRes.exitCode})`);
        }
      }

      let verifyDurationMs = 0;
      let verifyExitCode = 1;
      let verifyOutput = '';
      const runRefVerify = async () => {
        if (abortController.signal.aborted) return;
        tracker.setPhase('verify', `Verifying Original PR: ${experiment.verify_cmd}`);
        emit({
          kind: 'run_progress',
          experimentId: experiment.id,
          runId: runRow.id,
          phase: 'verify',
          elapsedMs: 0,
          tail: `Verifying Original PR: ${experiment.verify_cmd}`
        });
        const vt0 = performance.now();
        const vRes = await spawnManaged('sh', ['-c', experiment.verify_cmd], {
          cwd: wtDir,
          env: runEnv,
          timeoutMs: Math.min(experiment.timeout_sec * 1000, 300000),
          signal: abortController.signal,
          killGraceMs
        });
        verifyDurationMs = Math.round(performance.now() - vt0);
        verifyExitCode = vRes.timedOut ? 124 : (vRes.exitCode ?? 1);
        verifyOutput = capTail(
          [vRes.stdout, vRes.stderr].filter(Boolean).join('\n').trim(),
          MAX_STORE_BYTES
        );
      };
      if (verifyGate) {
        await verifyGate.run(runRefVerify, () => {
          tracker.setPhase('verify_queued', 'Waiting for verify slot…');
        });
      } else {
        await runRefVerify();
      }
      db.prepare(
        'UPDATE experiment_runs SET status=?, finished_at=?, verify_exit_code=?, verify_duration_ms=?, verify_output=?, trace_json=? WHERE id=?'
      ).run(
        'done',
        Date.now(),
        verifyExitCode,
        verifyDurationMs,
        verifyOutput,
        serializeTrace(tracker.live.events),
        runRow.id
      );
      tracker.flush(true);
      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status: 'done' });
    } catch (err) {
      db.prepare(
        'UPDATE experiment_runs SET status=?, finished_at=?, trace_json=?, error=? WHERE id=?'
      ).run(
        'done',
        Date.now(),
        serializeTrace(tracker.live.events),
        String(err.message || err).slice(0, 1000),
        runRow.id
      );
      tracker.flush(true);
      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status: 'done' });
    } finally {
      tracker.destroy();
      if (worktreeCreated) {
        await withWorktreeLock(experiment.repo, () =>
          execFileAsync(bins.git, ['-C', experiment.repo, 'worktree', 'remove', '--force', wtDir], {
            timeout: 30000
          })
        ).catch(() => {});
      }
      await rm(runTmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function runArena(experimentId, overrideArena = null, signal = null) {
    const exp = getExperiment(db, experimentId);
    if (!exp) throw new Error('Unknown experiment');
    const isAuto = !overrideArena;
    const baseCfg = exp.arena || {};
    const cfg = overrideArena
      ? {
          enabled: true,
          mode: overrideArena.mode === 'quick' ? 'quick' : 'battle',
          runOnPartialPass:
            overrideArena.runOnPartialPass != null
              ? Boolean(overrideArena.runOnPartialPass)
              : Boolean(baseCfg.runOnPartialPass),
          reviewer1: normalizeArenaParty(overrideArena.reviewer1, baseCfg.reviewer1),
          reviewer2: normalizeArenaParty(overrideArena.reviewer2, baseCfg.reviewer2),
          judge: normalizeArenaParty(overrideArena.judge, baseCfg.judge)
        }
      : {
          enabled: true,
          mode: baseCfg.mode === 'quick' ? 'quick' : 'battle',
          runOnPartialPass: Boolean(baseCfg.runOnPartialPass),
          reviewer1: normalizeArenaParty(baseCfg.reviewer1, { agent: 'copilot', model: '' }),
          reviewer2: normalizeArenaParty(baseCfg.reviewer2, { agent: 'copilot', model: '' }),
          judge: normalizeArenaParty(baseCfg.judge, { agent: 'copilot', model: '' })
        };

    const allRuns = db
      .prepare('SELECT * FROM experiment_runs WHERE experiment_id=? ORDER BY order_index ASC')
      .all(experimentId)
      .map(hydrateRunFull);

    const elig = assessArenaEligibility(allRuns, exp);
    const allowPartial = Boolean(overrideArena?.passingOnly || cfg.runOnPartialPass);

    if (!elig.canComparePassing || (elig.failed.length > 0 && !allowPartial)) {
      if (isAuto) {
        const skipped = {
          skipped: true,
          reason: elig.skipReason,
          passingCount: elig.passing.length,
          failedCount: elig.failed.length,
          canComparePartial: elig.canComparePartial,
          skippedAt: new Date().toISOString()
        };
        db.prepare('UPDATE experiments SET arena_result_json=? WHERE id=?').run(
          JSON.stringify(skipped),
          experimentId
        );
        emit({ kind: 'arena_done', experimentId, skipped: true, reason: skipped.reason });
        return skipped;
      }
      throw new Error(
        elig.canComparePartial
          ? `${elig.skipReason} Pass passingOnly: true to compare only passing runs.`
          : `Cannot run Arena: ${elig.skipReason}`
      );
    }

    const caps = await detectCapabilities(bins);
    const needed = new Set([cfg.reviewer1.agent, cfg.reviewer2.agent, cfg.judge.agent]);
    const missing = [...needed].filter((k) => !caps[k]?.available);
    if (missing.length) {
      throw new Error(`Arena CLI tool(s) not installed: ${missing.join(', ')}`);
    }

    db.prepare('UPDATE experiments SET arena_config_json=? WHERE id=?').run(
      JSON.stringify(cfg),
      experimentId
    );

    const contestants = elig.passing;

    const result = await runAdversarialArena({
      experiment: exp,
      runs: contestants,
      arenaConfig: cfg,
      invokePrompt: (prompt, { agent, model, signal: sig }) =>
        runReadOnlyPrompt(prompt, {
          agent,
          model,
          bins,
          signal: sig || signal,
          killGraceMs,
          timeoutMs: 180000
        }),
      emit,
      signal
    });

    if (elig.failed.length > 0) {
      result.excludedFailed = elig.failed.map((r) => r.variant_label);
    }

    db.prepare('UPDATE experiments SET arena_result_json=? WHERE id=?').run(
      JSON.stringify(result),
      experimentId
    );

    // Mirror final Judge scores onto each contestant run row for unified charts/tables
    for (const [label, meta] of Object.entries(result.blindingMap || {})) {
      const sc = result.verdict?.scores?.[label];
      if (!sc || !meta?.runId) continue;
      const runJudge = {
        correctness: sc.correctness,
        completeness: sc.completeness,
        cleanliness: sc.cleanliness,
        overall: sc.overall,
        disqualified: sc.disqualified,
        summary: sc.strengths?.join('; ') || result.verdict.executiveSummary || '',
        issues: sc.issues || [],
        judgeAgent: result.verdict.judgeAgent,
        judgeModel: result.verdict.judgeModel,
        viaArena: true,
        candidateLabel: label,
        judgedAt: result.completedAt
      };
      db.prepare('UPDATE experiment_runs SET judge_score=?, judge_json=? WHERE id=?').run(
        sc.overall,
        JSON.stringify(runJudge),
        meta.runId
      );
    }

    emit({
      kind: 'arena_done',
      experimentId,
      winner: result.verdict?.winner || null,
      outcome: result.verdict?.outcome || 'winner'
    });
    return result;
  }

  const cancelRequested = db.prepare('SELECT cancel_requested FROM experiments WHERE id=?');

  async function runExperiment(experimentId, abortController) {
    const exp = getExperiment(db, experimentId);
    if (!exp) return;

    let expConfigCtx = null;
    try {
      const ctx = await preflightExperiment(exp, bins);
      if (ctx) {
        const snapshot = await snapshotWorkingTreeConfig(ctx.repo, ctx.dirtyFiles, {
          kinds: ['instruction', 'skill']
        });
        const rawMcpMap = exp.variants.some((v) => v.mcp === 'select')
          ? await loadRawMcpServerConfigs(ctx.repo)
          : null;
        expConfigCtx = { ctx, snapshot, rawMcpMap };
      }
    } catch (err) {
      const msg = err.message;
      db.prepare('UPDATE experiments SET status=?, error=?, finished_at=? WHERE id=?').run(
        'error',
        msg,
        Date.now(),
        experimentId
      );
      db.prepare(
        "UPDATE experiment_runs SET status='failed', error=? WHERE experiment_id=? AND status='queued'"
      ).run(msg, experimentId);
      emit({ kind: 'experiment_done', experimentId, status: 'error', error: msg });
      return;
    }

    if (abortController.signal.aborted || cancelRequested.get(experimentId)?.cancel_requested) {
      finishCancelled(experimentId);
      return;
    }
    db.prepare('UPDATE experiments SET status=? WHERE id=?').run('running', experimentId);
    emit({ kind: 'experiment_started', experimentId });

    const queuedRuns = db
      .prepare(
        `SELECT * FROM experiment_runs WHERE experiment_id=? AND status='queued'
         ORDER BY MIN(order_index) OVER (PARTITION BY variant_id), repeat_index, order_index`
      )
      .all(experimentId);

    const verifyLock = createMutex();
    let verifyActiveCount = 0;
    const verifyGate = {
      run(fn, onWait) {
        if (verifyActiveCount > 0 && onWait) onWait();
        verifyActiveCount++;
        return verifyLock(async () => {
          try {
            return await fn();
          } finally {
            verifyActiveCount--;
          }
        });
      }
    };

    const concurrency = Math.min(8, Math.max(1, Number(exp.concurrency || 1)));
    await runPool(
      queuedRuns,
      concurrency,
      async (runRow) => {
        if (abortController.signal.aborted || closed) return;
        if (runRow.is_reference) {
          await executeReferenceVerify(exp, runRow, abortController, verifyGate);
        } else {
          await executeSingleRun(exp, runRow, abortController, verifyGate, expConfigCtx);
        }
      },
      {
        // Cap same agent+model to 1 active run so parallel variants do not collide on one rate-limit bucket.
        keyOf: (runRow) => {
          if (runRow.is_reference) return null;
          const cfg = parseJsonSafe(runRow.config_json, {});
          return `${cfg.agent || 'copilot'}:${cfg.model || 'default'}`;
        }
      }
    );

    if (!abortController.signal.aborted && !closed && exp.arena?.enabled) {
      try {
        await runArena(experimentId, null, abortController.signal);
      } catch (ae) {
        db.prepare('UPDATE experiments SET arena_result_json=? WHERE id=?').run(
          JSON.stringify({ error: String(ae.message || ae).slice(0, 800) }),
          experimentId
        );
        emit({ kind: 'arena_done', experimentId, error: ae.message });
      }
    }

    if (abortController.signal.aborted || closed) {
      finishCancelled(experimentId);
    } else {
      db.prepare('UPDATE experiments SET status=?, finished_at=? WHERE id=?').run(
        'done',
        Date.now(),
        experimentId
      );
      emit({ kind: 'experiment_done', experimentId, status: 'done' });
    }
  }

  function finishCancelled(experimentId) {
    db.prepare(
      "UPDATE experiment_runs SET status='cancelled', finished_at=? WHERE experiment_id=? AND status='queued'"
    ).run(Date.now(), experimentId);
    db.prepare('UPDATE experiments SET status=?, finished_at=? WHERE id=?').run(
      'cancelled',
      Date.now(),
      experimentId
    );
    emit({ kind: 'experiment_done', experimentId, status: 'cancelled' });
  }

  function pump() {
    if (active || closed || !queue.length) return;
    // CLI and dashboard runners share SQLite, not their in-memory queues.
    while (queue.length && cancelRequested.get(queue[0])?.cancel_requested) {
      finishCancelled(queue.shift());
    }
    if (!queue.length) return;
    const experimentId = queue.shift();
    const abortController = new AbortController();
    const poll = setInterval(() => {
      if (cancelRequested.get(experimentId)?.cancel_requested) abortController.abort();
      for (let i = queue.length - 1; i >= 0; i--) {
        if (cancelRequested.get(queue[i])?.cancel_requested) {
          finishCancelled(queue.splice(i, 1)[0]);
        }
      }
    }, 500);
    const release = keepAwake();
    const promise = runExperiment(experimentId, abortController)
      .catch((err) => {
        db.prepare('UPDATE experiments SET status=?, error=?, finished_at=? WHERE id=?').run(
          'error',
          String(err.message || err).slice(0, 1000),
          Date.now(),
          experimentId
        );
        emit({ kind: 'experiment_done', experimentId, status: 'error', error: err.message });
      })
      .finally(() => {
        clearInterval(poll);
        release();
        active = null;
        pump();
      });
    active = { experimentId, abortController, promise };
  }

  function enqueue(experimentId) {
    if (!queue.includes(experimentId) && active?.experimentId !== experimentId) {
      queue.push(experimentId);
    }
    pump();
    return active?.experimentId === experimentId ? active.promise : Promise.resolve();
  }

  async function cancel(experimentId) {
    const idx = queue.indexOf(experimentId);
    if (idx !== -1) {
      queue.splice(idx, 1);
      finishCancelled(experimentId);
      return true;
    }
    if (active?.experimentId === experimentId) {
      active.abortController.abort();
      await active.promise.catch(() => {});
      return true;
    }
    return requestExperimentCancel(db, experimentId);
  }

  async function judgeExperiment(experimentId, overrideJudge = null) {
    const exp = getExperiment(db, experimentId);
    if (!exp) throw new Error('Unknown experiment');
    const cfg = overrideJudge
      ? {
          enabled: true,
          agent: VALID_AGENTS.has(String(overrideJudge.agent || '').toLowerCase())
            ? String(overrideJudge.agent).toLowerCase()
            : exp.judge?.agent || 'copilot',
          model: String(overrideJudge.model ?? exp.judge?.model ?? '').trim()
        }
      : { enabled: true, agent: exp.judge?.agent || 'copilot', model: exp.judge?.model || '' };

    const caps = await detectCapabilities(bins);
    if (!caps[cfg.agent]?.available) throw new Error(`Judge CLI not installed: ${cfg.agent}`);

    db.prepare('UPDATE experiments SET judge_json=? WHERE id=?').run(
      JSON.stringify(cfg),
      experimentId
    );
    const doneRuns = db
      .prepare(
        "SELECT * FROM experiment_runs WHERE experiment_id=? AND status='done' ORDER BY order_index ASC"
      )
      .all(experimentId)
      .map(hydrateRunFull);

    const results = [];
    for (const r of doneRuns) {
      const verdict = await runBlindJudge(exp, r, cfg, { bins, killGraceMs });
      db.prepare('UPDATE experiment_runs SET judge_score=?, judge_json=? WHERE id=?').run(
        verdict.overall,
        JSON.stringify(verdict),
        r.id
      );
      emit({ kind: 'run_judged', experimentId, runId: r.id, score: verdict.overall });
      results.push({ runId: r.id, score: verdict.overall });
    }
    return results;
  }

  async function waitForIdle() {
    const cur = active;
    if (!cur) return;
    await cur.promise.catch(() => {});
    return waitForIdle();
  }

  async function close() {
    closed = true;
    queue.length = 0;
    if (active) {
      active.abortController.abort();
      await active.promise.catch(() => {});
    }
  }

  async function getLiveRun(runId, { includeDiff = true } = {}) {
    const live = liveRuns.get(runId);
    if (!live || live.destroyed) return null;
    if (live.refreshUsageNow) await live.refreshUsageNow();
    let diff = {
      files: live.diffStats.files,
      added: live.diffStats.added,
      deleted: live.diffStats.deleted,
      patch: ''
    };
    let files = live.filesChanged.slice(0, 80);
    if (includeDiff && live.worktreeReady && live.wtDir) {
      const snap = await captureLiveWorktreeDiff(live.wtDir, bins.git, {
        ignoreUntracked: live.setupUntracked,
        harnessRecords: live.harnessRecords,
        includePatch: true
      });
      if (!live.destroyed) {
        live.diffStats = snap.stats;
        live.filesChanged = snap.files;
      }
      files = snap.files;
      diff = {
        files: snap.stats.files,
        added: snap.stats.added,
        deleted: snap.stats.deleted,
        patch: snap.patch
      };
    }
    return {
      live: true,
      ...liveSummaryOf(live),
      events: live.events.slice(),
      files,
      diff
    };
  }

  function listLiveRuns(experimentId = null) {
    const out = [];
    for (const live of liveRuns.values()) {
      if (live.destroyed) continue;
      if (experimentId && live.experimentId !== experimentId) continue;
      out.push(liveSummaryOf(live));
    }
    return out;
  }

  const CAPABILITIES_TTL_MS = 5 * 60 * 1000;
  let capsCache = null;
  let capsCacheAt = 0;
  let capsInFlight = null;

  async function capabilities({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && capsCache && now - capsCacheAt < CAPABILITIES_TTL_MS) {
      return capsCache;
    }
    if (!refresh && capsInFlight) return capsInFlight;
    const p = detectCapabilities(bins, { includeModels: true })
      .then((res) => {
        capsCache = res;
        capsCacheAt = Date.now();
        return res;
      })
      .finally(() => {
        if (capsInFlight === p) capsInFlight = null;
      });
    capsInFlight = p;
    return p;
  }

  return {
    enqueue,
    cancel,
    judgeExperiment,
    runArena,
    synthesizeSpec: (payload, opts = {}) =>
      synthesizeBlindSpec(payload, { ...opts, bins, killGraceMs }),
    getLiveRun,
    listLiveRuns,
    waitForIdle,
    close,
    capabilities,
    activeId: () => active?.experimentId ?? null
  };
}
