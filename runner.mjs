import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCodex, parseCopilot, walk } from './collector.mjs';
import { eventCost, sumEvents } from './public/analytics.js';

const execFileAsync = promisify(execFile);

const MAX_STORE_BYTES = 256 * 1024;
const MAX_JUDGE_DIFF_BYTES = 48 * 1024;
const MAX_JUDGE_VERIFY_BYTES = 8 * 1024;
const HARNESS_START = '<!-- token-lab-harness:start -->';
const HARNESS_END = '<!-- token-lab-harness:end -->';
const VALID_AGENTS = new Set(['copilot', 'claude', 'codex']);
const VALID_RTK = new Set(['off', 'on', 'ultra']);
const VALID_INSTRUCTIONS = new Set(['none', 'project', 'custom']);
const VALID_MCP = new Set(['off', 'default']);
const VALID_EFFORT = new Set(['default', 'low', 'medium', 'high', 'xhigh']);

const JUDGE_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: ['correctness', 'completeness', 'cleanliness', 'overall', 'summary', 'issues'],
  properties: {
    correctness: { type: 'number', minimum: 1, maximum: 5 },
    completeness: { type: 'number', minimum: 1, maximum: 5 },
    cleanliness: { type: 'number', minimum: 1, maximum: 5 },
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
  timeout_sec INTEGER NOT NULL DEFAULT 600,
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
CREATE INDEX IF NOT EXISTS idx_exp_runs_exp ON experiment_runs(experiment_id, order_index);`);
}

function hydrateExperimentRow(row) {
  if (!row) return null;
  return {
    ...row,
    keep_worktrees: Boolean(row.keep_worktrees),
    variants: parseJsonSafe(row.variants_json, []),
    judge: parseJsonSafe(row.judge_json, { enabled: false })
  };
}

function hydrateRunSummary(row) {
  if (!row) return null;
  return {
    ...row,
    is_baseline: Boolean(row.is_baseline),
    config: parseJsonSafe(row.config_json, {}),
    rtk_stats: parseJsonSafe(row.rtk_stats_json, null),
    judge: parseJsonSafe(row.judge_json, null),
    has_diff: Boolean(row.has_diff),
    has_verify_output: Boolean(row.has_verify_output)
  };
}

function hydrateRunFull(row) {
  if (!row) return null;
  return {
    ...row,
    is_baseline: Boolean(row.is_baseline),
    config: parseJsonSafe(row.config_json, {}),
    rtk_stats: parseJsonSafe(row.rtk_stats_json, null),
    judge: parseJsonSafe(row.judge_json, null),
    has_diff: Boolean(row.diff_patch),
    has_verify_output: Boolean(row.verify_output)
  };
}

const RUN_SUMMARY_COLS = `id,experiment_id,variant_id,variant_label,is_baseline,repeat_index,order_index,config_json,status,started_at,finished_at,duration_ms,first_token_ms,input_tokens,cached_tokens,output_tokens,reasoning_tokens,total_tokens,est_cost_usd,turns,tool_calls,rtk_stats_json,verify_exit_code,verify_duration_ms,diff_files,diff_added,diff_deleted,judge_score,judge_json,human_score,human_notes,session_id,worktree_path,error,(length(diff_patch)>0) AS has_diff,(length(verify_output)>0) AS has_verify_output`;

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

  const variants = raw.variants.map((v, idx) => {
    const agent = String(v?.agent ?? 'copilot')
      .trim()
      .toLowerCase();
    if (!VALID_AGENTS.has(agent)) throw new Error(`Unsupported agent: ${agent}`);
    const model = String(v?.model ?? '')
      .trim()
      .slice(0, 120);
    const effort = pickEnum(v?.effort, VALID_EFFORT, 'default');
    const rtk = pickEnum(v?.rtk, VALID_RTK, 'off');
    const instructions = pickEnum(v?.instructions, VALID_INSTRUCTIONS, 'project');
    const customInstructions =
      instructions === 'custom'
        ? String(v?.customInstructions ?? '')
            .trim()
            .slice(0, 16000)
        : '';
    const mcp = pickEnum(v?.mcp, VALID_MCP, 'off');
    const label =
      String(v?.label ?? '')
        .trim()
        .slice(0, 120) ||
      `${agent}${model ? ` · ${model}` : ''}${rtk !== 'off' ? ` · rtk:${rtk}` : ''}`;
    return {
      id: String(v?.id ?? `v-${idx + 1}`).trim() || `v-${idx + 1}`,
      label,
      isBaseline: Boolean(v?.isBaseline),
      agent,
      model,
      effort,
      rtk,
      instructions,
      customInstructions,
      mcp
    };
  });

  if (!variants.some((v) => v.isBaseline)) variants[0].isBaseline = true;

  const repeats = Math.min(10, Math.max(1, Math.round(Number(raw.repeats ?? 1) || 1)));
  const timeoutSec = Math.min(3600, Math.max(15, Math.round(Number(raw.timeoutSec ?? 600) || 600)));

  const rawJudge = raw.judge && typeof raw.judge === 'object' ? raw.judge : {};
  const judge = {
    enabled: Boolean(rawJudge.enabled),
    agent: pickEnum(rawJudge.agent, VALID_AGENTS, 'copilot'),
    model: String(rawJudge.model ?? '')
      .trim()
      .slice(0, 120)
  };

  return {
    name,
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
    timeoutSec,
    keepWorktrees: Boolean(raw.keepWorktrees),
    variants,
    judge
  };
}

export function buildRunSchedule(variants, repeats = 1) {
  const schedule = [];
  let orderIndex = 0;
  for (let rep = 0; rep < repeats; rep++) {
    const offset = variants.length ? rep % variants.length : 0;
    for (let i = 0; i < variants.length; i++) {
      const v = variants[(i + offset) % variants.length];
      schedule.push({
        variant: v,
        repeatIndex: rep,
        orderIndex: orderIndex++
      });
    }
  }
  return schedule;
}

export function resolveBinaries(overrides = {}) {
  return {
    copilot: overrides.copilot || process.env.TOKEN_LAB_COPILOT_BIN || 'copilot',
    claude: overrides.claude || process.env.TOKEN_LAB_CLAUDE_BIN || 'claude',
    codex: overrides.codex || process.env.TOKEN_LAB_CODEX_BIN || 'codex',
    rtk: overrides.rtk || process.env.TOKEN_LAB_RTK_BIN || 'rtk',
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

export async function detectCapabilities(binOverrides = {}) {
  const bins = resolveBinaries(binOverrides);
  const [copilot, claude, codex, rtk] = await Promise.all([
    probeBinary(bins.copilot),
    probeBinary(bins.claude),
    probeBinary(bins.codex),
    probeBinary(bins.rtk)
  ]);
  return { copilot, claude, codex, rtk };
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

export function createExperimentRecord(db, spec, baseSha) {
  const id = randomUUID().slice(0, 12);
  const now = Date.now();
  db.prepare(
    `INSERT INTO experiments(id,name,repo,base_ref,base_sha,prompt,setup_cmd,verify_cmd,repeats,timeout_sec,keep_worktrees,variants_json,judge_json,status,error,created_at,finished_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
  ).run(
    id,
    spec.name,
    spec.repo,
    spec.baseRef,
    baseSha,
    spec.prompt,
    spec.setupCmd,
    spec.verifyCmd,
    spec.repeats,
    spec.timeoutSec,
    spec.keepWorktrees ? 1 : 0,
    JSON.stringify(spec.variants),
    JSON.stringify(spec.judge),
    'queued',
    '',
    now
  );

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
      item.variant.isBaseline ? 1 : 0,
      item.repeatIndex,
      item.orderIndex,
      JSON.stringify(item.variant),
      'queued'
    );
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
  db.prepare('UPDATE experiments SET repeats=?, status=?, finished_at=NULL WHERE id=?').run(
    nextRep + 1,
    'queued',
    experimentId
  );
  return getExperiment(db, experimentId);
}

export function spawnManaged(
  cmd,
  args,
  { cwd, env, timeoutMs = 600000, signal, onLine, killGraceMs = 4000 } = {}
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
    let aborted = false;
    let settled = false;
    let graceTimer = null;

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

    const feed = (chunk, stream) => {
      const text = chunk.toString('utf8');
      if (stream === 'stdout') {
        if (stdoutBytes < MAX_STORE_BYTES) {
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
        if (stderrBytes < MAX_STORE_BYTES) {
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

async function prepareIsolatedCopilotHome(runTmp, mcpMode) {
  const home = path.join(runTmp, 'copilot-home');
  await mkdir(home, { recursive: true });
  const srcHome = process.env.COPILOT_HOME ?? path.join(os.homedir(), '.copilot');
  for (const fname of ['hosts.json', 'auth.json', 'oauth.json', 'credentials.json']) {
    await copyIfExists(path.join(srcHome, fname), path.join(home, fname));
  }
  try {
    const raw = await readFile(path.join(srcHome, 'config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg && typeof cfg === 'object') {
      // Strip global hooks so RTK "off" baselines never inherit user hooks.
      delete cfg.hooks;
      if (mcpMode === 'off') {
        delete cfg.mcpServers;
        delete cfg.mcp_servers;
      }
      await writeFile(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2));
    }
  } catch {}
  if (mcpMode === 'default') {
    await copyIfExists(path.join(srcHome, 'mcp-config.json'), path.join(home, 'mcp-config.json'));
  }
  return home;
}

async function prepareIsolatedCodexHome(runTmp) {
  const home = path.join(runTmp, 'codex-home');
  await mkdir(home, { recursive: true });
  const srcHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  await copyIfExists(path.join(srcHome, 'auth.json'), path.join(home, 'auth.json'));
  return home;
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

async function applyVariantHarness(wtDir, runTmp, variant, bins, signal) {
  const before = await snapshotFiles(wtDir, RTK_CANDIDATE_FILES);
  const env = { ...process.env };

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
      await mkdir(customInstrDir, { recursive: true });
      await writeFile(path.join(customInstrDir, 'AGENTS.md'), variant.customInstructions, 'utf8');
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

  const after = await snapshotFiles(wtDir, RTK_CANDIDATE_FILES);
  const harnessRecords = [];
  for (const rel of RTK_CANDIDATE_FILES) {
    const b = before.get(rel);
    const a = after.get(rel);
    if (!a.existed) continue;
    if (!b.existed || b.hash !== a.hash) {
      harnessRecords.push({
        rel,
        existed: b.existed,
        originalBytes: b.bytes,
        postSetupHash: a.hash
      });
    }
  }

  return { harnessRecords, customInstrDir };
}

async function restoreHarnessFiles(wtDir, harnessRecords) {
  for (const rec of harnessRecords) {
    const abs = path.join(wtDir, rec.rel);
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
}

export async function buildAgentInvocation(
  variant,
  prompt,
  { wtDir, runTmp, customInstrDir, bins }
) {
  const env = { ...process.env };
  const usageFile = path.join(runTmp, 'usage.json');

  if (variant.agent === 'copilot') {
    const copilotHome = await prepareIsolatedCopilotHome(runTmp, variant.mcp);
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
      '-p',
      prompt,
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
    if (variant.model) args.push('--model', variant.model);
    if (variant.effort && variant.effort !== 'default') {
      args.push('--reasoning-effort', variant.effort);
    }
    if (variant.instructions === 'none') args.push('--no-custom-instructions');
    if (variant.mcp === 'off') args.push('--disable-builtin-mcps');
    return { bin: bins.copilot, args, env, usageFile, isolatedHome: copilotHome };
  }

  if (variant.agent === 'claude') {
    const args = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Bash Edit Read Write Glob Grep',
      '--disallowedTools',
      'Bash(git push:*)'
    ];
    if (variant.model) args.push('--model', variant.model);
    if (variant.effort && variant.effort !== 'default') {
      const claudeEffort = variant.effort === 'xhigh' ? 'high' : variant.effort;
      args.push('--effort', claudeEffort);
    }
    // Never include "user" setting source so ~/.claude/settings.json RTK hooks cannot leak.
    const sources = variant.instructions === 'none' && variant.rtk === 'off' ? 'local' : 'project';
    args.push('--setting-sources', sources);
    if (variant.instructions === 'custom' && variant.customInstructions) {
      args.push('--append-system-prompt', variant.customInstructions);
    }
    if (variant.mcp === 'off') {
      args.push('--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}');
    }
    return { bin: bins.claude, args, env, usageFile: null, isolatedHome: null };
  }

  // Codex CLI
  const codexHome = await prepareIsolatedCodexHome(runTmp);
  env.CODEX_HOME = codexHome;
  const args = ['exec', '--json', '--full-auto', '-C', wtDir];
  if (variant.model) args.push('-m', variant.model);
  if (variant.effort && variant.effort !== 'default') {
    args.push('-c', `model_reasoning_effort=${variant.effort}`);
  }
  if (variant.instructions === 'none') args.push('-c', 'project_doc_max_bytes=0');
  if (variant.mcp === 'off') args.push('-c', 'mcp_servers={}');
  args.push(prompt);
  return { bin: bins.codex, args, env, usageFile: null, isolatedHome: codexHome };
}

export function extractTelemetryFromLines(agent, lines, modelHint = 'unknown') {
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;
  let turns = 0;
  let toolCalls = 0;
  let nativeCost = null;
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
        if (u.model || u.responseModel) resolvedModel = u.model || u.responseModel;
      } else if (obj.type === 'result' && obj.usage) {
        const u = obj.usage;
        input = num(u.inputTokens ?? u.input_tokens);
        cached = Math.min(input, num(u.cacheReadTokens ?? u.cached_input_tokens));
        output = num(u.outputTokens ?? u.output_tokens);
        reasoning = Math.min(output, num(u.reasoningTokens ?? u.reasoning_output_tokens));
      }
    } else if (agent === 'codex') {
      if (obj.thread_id && !sessionId) sessionId = String(obj.thread_id);
      if (obj.type === 'item.completed' && obj.item?.type === 'command_execution') toolCalls++;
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
    turns,
    toolCalls,
    model: resolvedModel,
    sessionId
  };
}

async function readUsageFallback(agent, { usageFile, isolatedHome, modelHint }) {
  if (agent === 'copilot') {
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
          return {
            input: inp,
            cached,
            output: out,
            reasoning,
            total: inp + out,
            estCostUsd: eventCost({ model, input: inp, cached, output: out, reasoning }).cost,
            turns: num(src.turns ?? u.turns),
            toolCalls: num(src.toolCalls ?? u.toolCalls),
            model,
            sessionId: u.sessionId || null
          };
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
          return {
            input: s.input,
            cached: s.cached,
            output: s.output,
            reasoning: s.reasoning,
            total: s.total,
            estCostUsd: s.cost,
            turns: parsed.turns,
            toolCalls: 0,
            model: parsed.events.at(-1)?.model || modelHint || 'unknown',
            sessionId: parsed.id
          };
        }
      }
    }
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

async function captureWorktreeDiff(wtDir, gitBin = 'git', ignoreUntracked = new Set()) {
  try {
    // Mark only agent-created untracked files with intent-to-add so setup_cmd artifacts stay out of the diff.
    const untracked = await listUntracked(wtDir, gitBin);
    const agentNew = [...untracked].filter((f) => !ignoreUntracked.has(f));
    if (agentNew.length) {
      await execFileAsync(gitBin, ['-C', wtDir, 'add', '-N', '--', ...agentNew], {
        timeout: 10000
      });
    }
    const [{ stdout: numstat }, { stdout: patch }] = await Promise.all([
      execFileAsync(gitBin, ['-C', wtDir, 'diff', '--numstat', 'HEAD'], {
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024
      }),
      execFileAsync(gitBin, ['-C', wtDir, 'diff', 'HEAD'], {
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024
      })
    ]);
    let files = 0;
    let added = 0;
    let deleted = 0;
    for (const line of numstat.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [a, d] = line.split('\t');
      files++;
      if (/^\d+$/.test(a)) added += Number(a);
      if (/^\d+$/.test(d)) deleted += Number(d);
    }
    return {
      files,
      added,
      deleted,
      patch: capText(patch, MAX_STORE_BYTES)
    };
  } catch {
    return { files: 0, added: 0, deleted: 0, patch: '' };
  }
}

export function buildBlindJudgePrompt(experiment, run) {
  // Strictly omit variant_label, agent, model, effort, rtk, mcp so the judge stays blind.
  const verifySection = experiment.verify_cmd
    ? `Verification command: ${experiment.verify_cmd}\nExit code: ${run.verify_exit_code ?? 'not run'}\nOutput tail:\n${capTail(run.verify_output || '(empty)', MAX_JUDGE_VERIFY_BYTES)}`
    : 'Verification command: (none configured)';

  return [
    'You are an impartial senior code reviewer grading an automated coding attempt.',
    'Grade strictly on the diff and verification output against the task prompt.',
    'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
    '{"correctness":1-5,"completeness":1-5,"cleanliness":1-5,"overall":1-5,"summary":"1-2 concise sentences","issues":["short issue"]}',
    '',
    'Scoring rubric (1=broken/wrong, 3=acceptable with caveats, 5=clean and complete):',
    '- correctness: logic accuracy, edge-case safety, tests/checks passing.',
    '- completeness: satisfies all requirements in the prompt.',
    '- cleanliness: minimal, readable, idiomatic diff without unrelated edits.',
    '',
    '=== TASK PROMPT ===',
    experiment.prompt,
    '',
    '=== VERIFICATION ===',
    verifySection,
    '',
    `=== GIT DIFF (${run.diff_files} files, +${run.diff_added} / -${run.diff_deleted}) ===`,
    capText(run.diff_patch || '(no changes)', MAX_JUDGE_DIFF_BYTES)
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
      if (!obj) continue;
      const candidate =
        obj.structured_output ||
        obj.result ||
        obj.data?.content ||
        obj.item?.text ||
        (Array.isArray(obj.message?.content)
          ? obj.message.content.map((c) => c?.text || '').join('\n')
          : null);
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
  const axes = [correctness, completeness, cleanliness].filter((x) => x !== null);
  const overall =
    clampJudgeScore(parsed.overall) ??
    (axes.length ? Math.round((axes.reduce((a, b) => a + b, 0) / axes.length) * 10) / 10 : null);
  if (overall === null) throw new Error('Judge JSON missing numeric scores');

  return {
    correctness: correctness ?? overall,
    completeness: completeness ?? overall,
    cleanliness: cleanliness ?? overall,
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

export async function runBlindJudge(
  experiment,
  run,
  judgeConfig,
  { bins, signal, killGraceMs = 4000 } = {}
) {
  const judgePrompt = buildBlindJudgePrompt(experiment, run);
  const agent = judgeConfig.agent || 'copilot';
  const model = judgeConfig.model || '';
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-judge-'));
  try {
    const env = { ...process.env };
    let bin;
    let args;
    let usageFile = null;

    if (agent === 'claude') {
      bin = bins.claude;
      args = [
        '-p',
        judgePrompt,
        '--output-format',
        'json',
        '--tools',
        '',
        '--setting-sources',
        'local',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--json-schema',
        JUDGE_JSON_SCHEMA
      ];
      if (model) args.push('--model', model);
    } else if (agent === 'codex') {
      bin = bins.codex;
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
      if (model) args.push('-m', model);
      args.push(judgePrompt);
    } else {
      bin = bins.copilot;
      env.COPILOT_HOME = await prepareIsolatedCopilotHome(tmp, 'off');
      env.COPILOT_AUTO_UPDATE = 'false';
      usageFile = path.join(tmp, 'judge-usage.json');
      args = [
        '-p',
        judgePrompt,
        '--output-format',
        'json',
        '--usage-output-file',
        usageFile,
        '--no-custom-instructions',
        '--no-ask-user',
        '--no-auto-update',
        '--no-remote',
        '--disable-builtin-mcps'
      ];
      if (model) args.push('--model', model);
    }

    const res = await spawnManaged(bin, args, {
      cwd: tmp,
      env,
      timeoutMs: 180000,
      signal,
      killGraceMs
    });
    if (res.aborted) throw new Error('Judge cancelled');
    if (res.timedOut) throw new Error('Judge timed out');
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      throw new Error(`Judge exited ${res.exitCode}: ${res.stderr.trim()}`);
    }

    const rubric = parseJudgeResponse(res.stdout);
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    let usage = extractTelemetryFromLines(agent, lines, model);
    if (!usage.total) {
      const fb = await readUsageFallback(agent, {
        usageFile,
        isolatedHome: env.COPILOT_HOME || env.CODEX_HOME || null,
        modelHint: model
      });
      if (fb) usage = fb;
    }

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
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export function createExperimentRunner(
  db,
  { emit = () => {}, bins: binOverrides = {}, killGraceMs = 4000 } = {}
) {
  const bins = resolveBinaries(binOverrides);
  const queue = [];
  let active = null; // { experimentId, abortController, promise }
  let closed = false;

  async function executeSingleRun(experiment, runRow, abortController) {
    const variant = parseJsonSafe(runRow.config_json, {});
    const startedAt = Date.now();
    db.prepare('UPDATE experiment_runs SET status=?, started_at=? WHERE id=?').run(
      'running',
      startedAt,
      runRow.id
    );
    emit({
      kind: 'run_started',
      experimentId: experiment.id,
      runId: runRow.id,
      variantLabel: runRow.variant_label,
      repeatIndex: runRow.repeat_index
    });

    const runTmp = await mkdtemp(path.join(os.tmpdir(), `token-lab-run-${runRow.id}-`));
    const wtDir = path.join(runTmp, 'worktree');
    let worktreeCreated = false;
    let harnessRecords = [];
    let lastEmit = 0;

    try {
      await execFileAsync(
        bins.git,
        ['-C', experiment.repo, 'worktree', 'add', '--detach', wtDir, experiment.base_sha],
        { timeout: 60000 }
      );
      worktreeCreated = true;

      if (experiment.setup_cmd) {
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
          env: process.env,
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

      const applied = await applyVariantHarness(
        wtDir,
        runTmp,
        variant,
        bins,
        abortController.signal
      );
      harnessRecords = applied.harnessRecords;

      const inv = await buildAgentInvocation(variant, experiment.prompt, {
        wtDir,
        runTmp,
        customInstrDir: applied.customInstrDir,
        bins
      });

      const stdoutLines = [];
      let firstTokenMs = null;
      const t0 = performance.now();

      const agentRes = await spawnManaged(inv.bin, inv.args, {
        cwd: wtDir,
        env: inv.env,
        timeoutMs: experiment.timeout_sec * 1000,
        signal: abortController.signal,
        killGraceMs,
        onLine: (line, stream) => {
          if (stream === 'stdout') {
            stdoutLines.push(line);
            if (firstTokenMs === null && isFirstAssistantEvent(variant.agent, line)) {
              firstTokenMs = Math.round(performance.now() - t0);
            }
          }
          const now = Date.now();
          if (now - lastEmit >= 750) {
            lastEmit = now;
            emit({
              kind: 'run_progress',
              experimentId: experiment.id,
              runId: runRow.id,
              phase: 'agent',
              elapsedMs: Math.round(performance.now() - t0),
              tail: line.slice(0, 180)
            });
          }
        }
      });

      const durationMs = Math.round(performance.now() - t0);

      let telemetry = extractTelemetryFromLines(variant.agent, stdoutLines, variant.model);
      if (!telemetry.total) {
        const fb = await readUsageFallback(variant.agent, {
          usageFile: inv.usageFile,
          isolatedHome: inv.isolatedHome,
          modelHint: variant.model
        });
        if (fb) {
          telemetry = {
            ...fb,
            turns: fb.turns || telemetry.turns,
            toolCalls: fb.toolCalls || telemetry.toolCalls,
            sessionId: fb.sessionId || telemetry.sessionId
          };
        }
      }

      const rtkStats = variant.rtk !== 'off' ? await captureRtkStats(wtDir, bins.rtk) : null;

      await restoreHarnessFiles(wtDir, harnessRecords);
      const diff = await captureWorktreeDiff(wtDir, bins.git, setupUntracked);

      let verifyExitCode = null;
      let verifyDurationMs = null;
      let verifyOutput = '';
      if (experiment.verify_cmd && !agentRes.aborted && !agentRes.timedOut) {
        emit({
          kind: 'run_progress',
          experimentId: experiment.id,
          runId: runRow.id,
          phase: 'verify',
          elapsedMs: durationMs,
          tail: `Verifying: ${experiment.verify_cmd}`
        });
        const vt0 = performance.now();
        const vRes = await spawnManaged('sh', ['-c', experiment.verify_cmd], {
          cwd: wtDir,
          env: process.env,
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
      }

      const status = agentRes.aborted
        ? 'cancelled'
        : agentRes.timedOut
          ? 'timeout'
          : agentRes.exitCode === 0
            ? 'done'
            : 'failed';
      const errMsg = agentRes.timedOut
        ? `Agent timed out after ${experiment.timeout_sec}s`
        : agentRes.aborted
          ? 'Cancelled'
          : agentRes.exitCode !== 0
            ? capTail(agentRes.stderr || `Agent exited with code ${agentRes.exitCode}`, 1000)
            : '';

      db.prepare(
        `UPDATE experiment_runs SET
          status=?, finished_at=?, duration_ms=?, first_token_ms=?,
          input_tokens=?, cached_tokens=?, output_tokens=?, reasoning_tokens=?, total_tokens=?,
          est_cost_usd=?, turns=?, tool_calls=?, rtk_stats_json=?,
          verify_exit_code=?, verify_duration_ms=?, verify_output=?,
          diff_files=?, diff_added=?, diff_deleted=?, diff_patch=?,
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
        telemetry.turns,
        telemetry.toolCalls,
        rtkStats ? JSON.stringify(rtkStats) : null,
        verifyExitCode,
        verifyDurationMs,
        verifyOutput,
        diff.files,
        diff.added,
        diff.deleted,
        diff.patch,
        telemetry.sessionId,
        experiment.keep_worktrees ? wtDir : '',
        errMsg,
        runRow.id
      );

      if (experiment.judge?.enabled && status === 'done' && !abortController.signal.aborted) {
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

      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status });
    } catch (err) {
      const st = err.cancelled ? 'cancelled' : err.timedOut ? 'timeout' : 'failed';
      db.prepare('UPDATE experiment_runs SET status=?, finished_at=?, error=? WHERE id=?').run(
        st,
        Date.now(),
        String(err.message || err).slice(0, 1000),
        runRow.id
      );
      emit({ kind: 'run_done', experimentId: experiment.id, runId: runRow.id, status: st });
    } finally {
      if (worktreeCreated && !experiment.keep_worktrees) {
        await execFileAsync(
          bins.git,
          ['-C', experiment.repo, 'worktree', 'remove', '--force', wtDir],
          {
            timeout: 30000
          }
        ).catch(() => {});
      }
      if (!experiment.keep_worktrees) {
        await rm(runTmp, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function runExperiment(experimentId, abortController) {
    const exp = getExperiment(db, experimentId);
    if (!exp) return;

    // Preflight: ensure every needed binary is installed before creating worktrees.
    const caps = await detectCapabilities(bins);
    const needed = new Set(exp.variants.map((v) => v.agent));
    if (exp.variants.some((v) => v.rtk !== 'off')) needed.add('rtk');
    if (exp.judge?.enabled) needed.add(exp.judge.agent || 'copilot');
    const missing = [...needed].filter((k) => !caps[k]?.available);
    if (missing.length) {
      const msg = `Missing required CLI tool(s): ${missing.join(', ')}`;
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

    db.prepare('UPDATE experiments SET status=? WHERE id=?').run('running', experimentId);
    emit({ kind: 'experiment_started', experimentId });

    const queuedRuns = db
      .prepare(
        "SELECT * FROM experiment_runs WHERE experiment_id=? AND status='queued' ORDER BY order_index ASC"
      )
      .all(experimentId);

    for (const runRow of queuedRuns) {
      if (abortController.signal.aborted || closed) break;
      await executeSingleRun(exp, runRow, abortController);
    }

    if (abortController.signal.aborted || closed) {
      db.prepare(
        "UPDATE experiment_runs SET status='cancelled', finished_at=? WHERE experiment_id=? AND status='queued'"
      ).run(Date.now(), experimentId);
      db.prepare('UPDATE experiments SET status=?, finished_at=? WHERE id=?').run(
        'cancelled',
        Date.now(),
        experimentId
      );
      emit({ kind: 'experiment_done', experimentId, status: 'cancelled' });
    } else {
      db.prepare('UPDATE experiments SET status=?, finished_at=? WHERE id=?').run(
        'done',
        Date.now(),
        experimentId
      );
      emit({ kind: 'experiment_done', experimentId, status: 'done' });
    }
  }

  function pump() {
    if (active || closed || !queue.length) return;
    const experimentId = queue.shift();
    const abortController = new AbortController();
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
      db.prepare(
        "UPDATE experiment_runs SET status='cancelled', finished_at=? WHERE experiment_id=? AND status='queued'"
      ).run(Date.now(), experimentId);
      db.prepare('UPDATE experiments SET status=?, finished_at=? WHERE id=?').run(
        'cancelled',
        Date.now(),
        experimentId
      );
      emit({ kind: 'experiment_done', experimentId, status: 'cancelled' });
      return true;
    }
    if (active?.experimentId === experimentId) {
      active.abortController.abort();
      await active.promise.catch(() => {});
      return true;
    }
    return false;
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

  return {
    enqueue,
    cancel,
    judgeExperiment,
    waitForIdle,
    close,
    capabilities: () => detectCapabilities(bins),
    activeId: () => active?.experimentId ?? null
  };
}
