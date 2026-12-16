#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  createExperimentRecord,
  createExperimentRunner,
  detectCapabilities,
  getExperiment,
  getExperimentRun,
  getRepoPrefs,
  initExperimentSchema,
  listExperiments,
  normalizeExperimentSpec,
  preflightExperiment,
  requestExperimentCancel,
  resolveBaseCommit,
  startExperimentRecord,
  updateExperimentRecord
} from './runner.mjs';
import { inspectConfigContext } from './config-context.mjs';
import { checkSpec, experimentSchema } from './experiment-schema.mjs';
import { detectRepoScripts, inspectTarget, resolveGitRoot } from './scm.mjs';
import { computeExperimentSummary } from './public/analytics.js';

const fmtDur = (ms) => {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms}ms`;
  const s = (ms / 1000).toFixed(1);
  return `${s}s`;
};

const fmtDelta = (pct) => {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
};

async function openDb() {
  const dataDir = process.env.TOKEN_LAB_DATA ?? path.join(os.homedir(), '.token-lab');
  await mkdir(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'usage.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  initExperimentSchema(db);
  return db;
}

const json = process.argv.slice(2).includes('--json');

function print(value) {
  console.log(JSON.stringify(value, null, json ? 0 : 2));
}

function status(exp) {
  return {
    id: exp.id,
    name: exp.name,
    repo: exp.repo,
    baseSha: exp.base_sha,
    status: exp.status,
    error: exp.error || null,
    cancelRequested: Boolean(exp.cancel_requested),
    totalRuns: exp.runs.length,
    counts: Object.fromEntries(
      Object.entries(Object.groupBy(exp.runs, (r) => r.status)).map(([key, rows]) => [
        key,
        rows.length
      ])
    )
  };
}

function statusDetail(exp) {
  const verifyConfigured = Boolean(exp.verify_cmd);
  const runs = exp.runs.map((r) => ({
    id: r.id,
    variantId: r.variant_id,
    variantLabel: r.variant_label,
    repeatIndex: r.repeat_index,
    status: r.status,
    startedAt: r.started_at || null,
    finishedAt: r.finished_at || null,
    durationMs: r.duration_ms ?? null,
    totalTokens: r.total_tokens || 0,
    estCostUsd: r.est_cost_usd ?? null,
    verifyExitCode: r.verify_exit_code ?? null,
    verifyAttempts: r.verify_attempts || 0,
    diffFiles: r.diff_files || 0,
    error: r.error || null
  }));
  const passedRuns = runs.filter(
    (r) => r.status === 'done' && (!verifyConfigured || r.verifyExitCode === 0)
  ).length;
  const failedVerifyRuns = verifyConfigured
    ? runs.filter((r) => r.status === 'done' && r.verifyExitCode !== null && r.verifyExitCode !== 0)
        .length
    : 0;
  const erroredRuns = runs.filter(
    (r) => r.status === 'failed' || r.status === 'timeout' || r.status === 'error'
  ).length;
  return {
    ...status(exp),
    createdAt: exp.created_at || null,
    finishedAt: exp.finished_at || null,
    setupCmd: exp.setup_cmd || '',
    verifyCmd: exp.verify_cmd || '',
    verifyRetries: exp.verify_retries,
    passedRuns,
    failedVerifyRuns,
    erroredRuns,
    runs
  };
}

function clipText(str, maxChars, { tail = false, full = false } = {}) {
  const text = String(str ?? '');
  if (!text || full || text.length <= maxChars) return text;
  return tail
    ? `…[truncated ${text.length - maxChars} chars]\n${text.slice(-maxChars)}`
    : `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars]`;
}

function formatRunDebug(
  run,
  exp,
  { includeDiff = false, includeTrace = false, full = false } = {}
) {
  const trace = Array.isArray(run.trace) ? run.trace : [];
  const errorEvents = trace.filter((ev) => ev?.status === 'error' || ev?.kind === 'phase');
  return {
    runId: run.id,
    experimentId: run.experiment_id,
    experimentName: exp?.name || null,
    variantId: run.variant_id,
    variantLabel: run.variant_label,
    repeatIndex: run.repeat_index,
    status: run.status,
    error: run.error || null,
    durationMs: run.duration_ms ?? null,
    turns: run.turns || 0,
    toolCalls: run.tool_calls || 0,
    totalTokens: run.total_tokens || 0,
    estCostUsd: run.est_cost_usd ?? null,
    credits: run.credits ?? null,
    setupCmd: exp?.setup_cmd || '',
    verifyCmd: exp?.verify_cmd || '',
    verifyRetries: exp?.verify_retries,
    verifyExitCode: run.verify_exit_code ?? null,
    verifyAttempts: run.verify_attempts || 0,
    verifyDurationMs: run.verify_duration_ms ?? null,
    verifyOutput: clipText(run.verify_output, 8000, { tail: true, full }),
    config: run.config || {},
    configSnapshot: run.config_snapshot || null,
    traceMetrics: run.trace_metrics || null,
    errorEvents: full ? errorEvents : errorEvents.slice(-30),
    ...(includeTrace ? { trace } : { recentTrace: trace.slice(-15) }),
    diffSummary: {
      files: run.diff_files || 0,
      added: run.diff_added || 0,
      deleted: run.diff_deleted || 0
    },
    ...(includeDiff ? { diffPatch: clipText(run.diff_patch, 16000, { full }) } : {}),
    finalResponse: clipText(run.final_response, 4000, { full }),
    worktreePath: run.worktree_path || null,
    sessionId: run.session_id || null
  };
}

function printRunDebugText(info) {
  console.log(
    `\nRun ${info.runId} [${info.variantLabel} #${info.repeatIndex + 1}] — ${info.status}` +
      (info.verifyExitCode !== null ? ` (verify exit ${info.verifyExitCode})` : '') +
      (info.durationMs != null ? ` · ${fmtDur(info.durationMs)}` : '')
  );
  if (info.error) console.log(`  Error: ${info.error}`);
  if (info.verifyOutput) console.log(`  Verify output:\n${info.verifyOutput}`);
  if (info.errorEvents.length) {
    console.log('  Phases / error events:');
    for (const ev of info.errorEvents) {
      console.log(`    - [${ev.status || ev.kind}] ${ev.tool || ev.kind}: ${ev.summary || ''}`);
    }
  }
  if (info.diffPatch) console.log(`  Diff:\n${info.diffPatch}`);
}

function printSummary(exp) {
  const sum = computeExperimentSummary(exp, exp.runs);
  if (json) {
    print({
      ...status(exp),
      verificationConfigured: Boolean(exp.verify_cmd),
      baselineId: sum.baselineId,
      completedRuns: sum.completedRuns,
      passedRuns: sum.passedRuns,
      variants: sum.variants.map((v) => ({
        variantId: v.variantId,
        label: v.label,
        agent: v.config.agent,
        model: v.config.model,
        isBaseline: v.isEffectiveBaseline,
        totalRuns: v.totalRuns,
        completedRuns: v.completedRuns,
        passedRuns: v.passedRuns,
        passRate: v.passRate,
        medianTokens: v.medianTokens,
        tokensPerSuccess: v.tokensPerSuccess,
        deltaTokensPerSuccessPct: v.deltaTokensPerSuccessPct,
        medianDurationMs: v.medianDurationMs,
        medianCostUsd: v.medianCostUsd,
        costPerSuccess: v.costPerSuccess,
        medianCredits: v.medianCredits,
        creditsPerSuccess: v.creditsPerSuccess,
        judgeScore: v.judgeScore,
        runs: v.runs.map((r) => ({
          id: r.id,
          status: r.status,
          verifyExitCode: r.verify_exit_code,
          error: r.error || null
        }))
      }))
    });
    return;
  }
  console.log(`\nExperiment: ${exp.name} (${exp.id}) [${exp.status}]`);
  console.log(`Repo: ${exp.repo} @ ${exp.base_ref} (${exp.base_sha.slice(0, 8)})`);
  const rows = sum.variants.map((v) => ({
    Variant: v.label + (v.isEffectiveBaseline ? ' *' : ''),
    Pass: `${v.passedRuns}/${v.completedRuns}`,
    'Med Dur': fmtDur(v.medianDurationMs),
    'Dur Δ': v.isEffectiveBaseline ? 'base' : fmtDelta(v.deltaDurationPct),
    'Med Tok': v.medianTokens !== null ? Math.round(v.medianTokens).toLocaleString() : '—',
    'Tok/Pass': v.tokensPerSuccess !== null ? Math.round(v.tokensPerSuccess).toLocaleString() : '—',
    'Tok Δ': v.isEffectiveBaseline ? 'base' : fmtDelta(v.deltaTokensPerSuccessPct),
    'Est $': v.medianCostUsd !== null ? `$${v.medianCostUsd.toFixed(3)}` : '—',
    'RTK Saved':
      v.rtkSavedTokens !== null
        ? `${Math.round(v.rtkSavedTokens).toLocaleString()} (${(v.rtkSavedPct || 0).toFixed(0)}%)`
        : '—',
    Judge: v.judgeScore !== null ? `${v.judgeScore.toFixed(1)}/5` : '—'
  }));
  console.table(rows);
}

async function loadValidatedSpec(file) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  checkSpec(raw);
  if (raw.mode === 'replay' && raw.source && !raw.source.diffPatch) {
    const inspected = await inspectTarget(raw.repo, {
      kind: raw.source.kind === 'pr' ? 'pr' : 'branch',
      prId: raw.source.prId,
      branch: raw.source.sourceBranch,
      baseBranch: raw.source.targetBranch || raw.baseRef
    });
    raw.baseRef = raw.baseRef || inspected.baseSha;
    raw.source = {
      ...raw.source,
      provider: inspected.provider,
      prId: inspected.pr?.id || raw.source.prId || '',
      prUrl: inspected.pr?.url || raw.source.prUrl || '',
      prTitle: inspected.pr?.title || raw.source.prTitle || '',
      sourceBranch: inspected.sourceBranch,
      targetBranch: inspected.targetBranch,
      targetSha: inspected.targetSha,
      changedFiles: inspected.changedFiles,
      testFiles: inspected.testFiles,
      deletedTestFiles: inspected.deletedTestFiles,
      diffFiles: inspected.diffFiles,
      diffAdded: inspected.diffAdded,
      diffDeleted: inspected.diffDeleted,
      diffPatch: inspected.diffPatch
    };
  }
  const spec = normalizeExperimentSpec(raw);
  spec.repo = await resolveGitRoot(spec.repo);
  const baseSha = await resolveBaseCommit(spec.repo, spec.baseRef);
  return { spec, baseSha };
}

const PARALLEL_CONCURRENCY_WARNING =
  'Parallel agents (concurrency > 1) can trigger API rate limits, upstream stalls, and noisier timing.';
const NO_RETRIES_WARNING =
  'Verification retries disabled. Agents get no chance to fix failed checks.';

function buildPlan(spec, baseSha, ctx) {
  const scheduledRuns = spec.variants.length * spec.repeats;
  const retries = spec.verifyCmd ? spec.verifyRetries : 0;
  const warnings = spec.concurrency > 1 ? [PARALLEL_CONCURRENCY_WARNING] : [];
  if (spec.verifyCmd && retries === 0) {
    warnings.push(NO_RETRIES_WARNING);
  }
  return {
    valid: true,
    name: spec.name,
    repo: spec.repo,
    baseSha,
    variants: spec.variants,
    repeats: spec.repeats,
    concurrency: spec.concurrency,
    idleTimeoutSec: spec.idleTimeoutSec,
    scheduledRuns,
    maxAgentAttempts: scheduledRuns * (1 + retries),
    judge: spec.judge,
    arena: spec.arena,
    setupCmd: spec.setupCmd,
    verifyCmd: spec.verifyCmd,
    verifyRetries: spec.verifyRetries,
    dirtyFiles: ctx?.dirtyFiles || [],
    ...(warnings.length ? { warnings } : {})
  };
}

async function executeExperiment(db, exp) {
  const disabled = exp.verify_cmd && exp.verify_retries === 0;
  if (json)
    console.error(
      JSON.stringify({
        experimentId: exp.id,
        ...(disabled ? { warnings: [NO_RETRIES_WARNING] } : {})
      })
    );
  else {
    console.log(
      `Running experiment ${exp.id}: "${exp.name}" (${exp.runs.length} runs @ ${exp.base_sha.slice(0, 8)})`
    );
    if ((exp.concurrency || 1) > 1) console.warn(`Warning: ${PARALLEL_CONCURRENCY_WARNING}`);
    if (disabled) console.warn(`Warning: ${NO_RETRIES_WARNING}`);
  }

  const runner = createExperimentRunner(db, {
    emit: (ev) => {
      if (json) return;
      if (ev.kind === 'run_started') {
        console.log(`▶ [${ev.variantLabel}] repeat #${ev.repeatIndex + 1} (${ev.runId}) started…`);
      } else if (ev.kind === 'run_done') {
        console.log(`✓ run ${ev.runId} -> ${ev.status}`);
      } else if (ev.kind === 'experiment_done') {
        console.log(
          `Experiment ${ev.experimentId} finished: ${ev.status}${ev.error ? ` (${ev.error})` : ''}`
        );
      }
    }
  });

  const onSig = () => {
    if (!json) console.log('\nCancelling active experiment…');
    void runner.cancel(exp.id);
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  try {
    await runner.enqueue(exp.id);
    await runner.waitForIdle();
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
  const result = getExperiment(db, exp.id);
  printSummary(result);
  if (result.status !== 'done' || result.runs.some((r) => r.status !== 'done')) {
    process.exitCode = 1;
  }
}

async function runSpec(file, dryRun) {
  const { spec, baseSha } = await loadValidatedSpec(file);
  if (dryRun) {
    const ctx = await preflightExperiment(spec);
    return print(buildPlan(spec, baseSha, ctx));
  }

  const db = await openDb();
  try {
    const exp = createExperimentRecord(db, spec, baseSha);
    await executeExperiment(db, exp);
  } finally {
    db.close();
  }
}

async function createDraft(file) {
  const { spec, baseSha } = await loadValidatedSpec(file);
  const ctx = await preflightExperiment(spec);
  const plan = buildPlan(spec, baseSha, ctx);
  const db = await openDb();
  try {
    const exp = createExperimentRecord(db, spec, baseSha, { status: 'draft' });
    if (json) {
      return print({
        id: exp.id,
        status: exp.status,
        ...plan,
        runs: exp.runs.map((r) => ({
          id: r.id,
          variantId: r.variant_id,
          variantLabel: r.variant_label,
          repeatIndex: r.repeat_index,
          status: r.status
        }))
      });
    }
    console.log(
      `Saved draft experiment ${exp.id}: "${exp.name}" (${exp.runs.length} runs @ ${baseSha.slice(0, 8)})`
    );
    if (plan.warnings?.length) {
      for (const w of plan.warnings) console.warn(`Warning: ${w}`);
    }
    console.log(`Visible in Token Lab UI. Start later with: token-lab start ${exp.id}`);
  } finally {
    db.close();
  }
}

async function updateDraft(id, file) {
  const { spec, baseSha } = await loadValidatedSpec(file);
  const ctx = await preflightExperiment(spec);
  const plan = buildPlan(spec, baseSha, ctx);
  const db = await openDb();
  try {
    const existing = getExperiment(db, id);
    if (!existing) throw new Error(`Unknown experiment: ${id}`);
    if (existing.status === 'running' || existing.status === 'queued') {
      throw new Error(`Cannot update ${existing.status} experiment: ${id}; cancel it first`);
    }
    const exp = updateExperimentRecord(db, id, spec, baseSha, { rerun: false });
    if (json) {
      return print({
        id: exp.id,
        status: exp.status,
        ...plan,
        runs: exp.runs.map((r) => ({
          id: r.id,
          variantId: r.variant_id,
          variantLabel: r.variant_label,
          repeatIndex: r.repeat_index,
          status: r.status
        }))
      });
    }
    console.log(
      `Updated experiment ${exp.id} [${exp.status}]: "${exp.name}" (${exp.runs.length} runs @ ${baseSha.slice(0, 8)})`
    );
    if (plan.warnings?.length) {
      for (const w of plan.warnings) console.warn(`Warning: ${w}`);
    }
  } finally {
    db.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      reset: { type: 'boolean' },
      all: { type: 'boolean' },
      diff: { type: 'boolean' },
      trace: { type: 'boolean' },
      full: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const [cmd, arg, arg2] = positionals;
  if (!cmd || values.help) {
    const usage = `Token Lab Benchmark Runner (token-lab or node bench.mjs)

Usage: token-lab <command> [--json]
  inspect [repo]               Discover project config, scripts and saved commands
  caps                         Detect local agent CLIs and RTK (models with --json)
  schema                       Print experiment JSON Schema with examples
  validate <spec.json>         Check configuration and preview run budget
  create <spec.json>           Validate and save as a draft experiment (shows in Token Lab)
  update <id> <spec.json>      Update a draft or inactive experiment's configuration
  start <id> [--reset]         Start a saved draft experiment (or --reset to re-run)
  run <spec.json> [--dry-run]  Create and run (or preview) an experiment immediately
  list                         List saved experiments
  status <id>                  Show experiment and per-run progress
  debug <expId|runId>          Inspect errors, verify output, trace, and diff [--all --diff --trace --full]
  results <id>                 Show comparison matrix (alias: show)
  cancel <id>                  Request cancellation of a queued or running experiment`;
    return json ? print({ usage }) : console.log(usage);
  }
  if (values['dry-run'] && cmd !== 'run') throw new Error('--dry-run requires run');
  if (values.reset && cmd !== 'start') throw new Error('--reset requires start');
  if ((values.all || values.diff || values.trace || values.full) && cmd !== 'debug') {
    throw new Error('--all, --diff, --trace, and --full require debug');
  }
  if (cmd === 'update') {
    if (positionals.length !== 3) throw new Error('Usage: token-lab update <id> <spec.json>');
    return updateDraft(arg, arg2);
  }
  if (positionals.length > 2 || (arg && ['caps', 'schema', 'list'].includes(cmd))) {
    throw new Error(`Unexpected argument for ${cmd}`);
  }
  if (cmd === 'schema') return print(experimentSchema);
  if (cmd === 'caps') {
    const caps = await detectCapabilities({}, { includeModels: json });
    if (json) return print(caps);
    return console.table(
      Object.entries(caps).map(([k, v]) => ({
        CLI: k,
        Available: v.available ? 'yes' : 'no',
        Version: v.version || v.error || ''
      }))
    );
  }
  if (cmd === 'create') {
    if (!arg) throw new Error('Usage: token-lab create <spec.json>');
    return createDraft(arg);
  }
  if (cmd === 'run' || cmd === 'validate') {
    if (!arg) throw new Error(`Usage: token-lab ${cmd} <spec.json>`);
    return runSpec(arg, cmd === 'validate' || values['dry-run']);
  }
  if (!['inspect', 'list', 'start', 'status', 'debug', 'results', 'show', 'cancel'].includes(cmd)) {
    throw new Error(`Unknown command: ${cmd}`);
  }
  const db = await openDb();
  try {
    if (cmd === 'inspect') {
      const repo = await resolveGitRoot(arg || '.');
      const [ctx, scripts, baseSha] = await Promise.all([
        inspectConfigContext(repo),
        detectRepoScripts(repo),
        resolveBaseCommit(repo)
      ]);
      return print({
        ...ctx,
        baseSha,
        skills: ctx.skills.map(({ name, source, dirty }) => ({ name, source, dirty })),
        prefs: getRepoPrefs(db, repo),
        packageManager: scripts.packageManager,
        scripts: scripts.scripts.map(({ runCmd, isTest, isPlaywright }) => ({
          runCmd,
          isTest,
          isPlaywright
        }))
      });
    }
    if (cmd === 'list') {
      const exps = listExperiments(db);
      if (json) return print(exps.map(status));
      if (!exps.length) return console.log('No experiments recorded yet.');
      return console.table(
        exps.map((e) => ({
          ID: e.id,
          Name: e.name,
          Status: e.status,
          Variants: e.variants.length,
          Runs: e.runs.length,
          Created: new Date(e.created_at).toLocaleString()
        }))
      );
    }
    if (!arg) {
      throw new Error(
        `Usage: token-lab ${cmd} <${cmd === 'debug' ? 'experimentId|runId' : 'experimentId'}>`
      );
    }
    if (cmd === 'debug') {
      const fullRun = getExperimentRun(db, arg);
      if (fullRun) {
        const parent = getExperiment(db, fullRun.experiment_id);
        const info = formatRunDebug(fullRun, parent, {
          includeDiff: true,
          includeTrace: Boolean(values.trace),
          full: Boolean(values.full)
        });
        return json ? print(info) : printRunDebugText(info);
      }
      const exp = getExperiment(db, arg);
      if (!exp) throw new Error(`Unknown experiment or run: ${arg}`);
      const problemRuns = exp.runs.filter(
        (r) => r.status !== 'done' || r.error || (exp.verify_cmd && r.verify_exit_code !== 0)
      );
      const selected = values.all || !problemRuns.length ? exp.runs : problemRuns;
      const runs = selected.map((r) =>
        formatRunDebug(getExperimentRun(db, r.id), exp, {
          includeDiff: Boolean(values.diff),
          includeTrace: Boolean(values.trace),
          full: Boolean(values.full)
        })
      );
      const payload = {
        id: exp.id,
        name: exp.name,
        repo: exp.repo,
        baseSha: exp.base_sha,
        status: exp.status,
        error: exp.error || null,
        setupCmd: exp.setup_cmd || '',
        verifyCmd: exp.verify_cmd || '',
        arenaError: exp.arena_result?.error || null,
        totalRuns: exp.runs.length,
        shownRuns: runs.length,
        runs
      };
      if (json) return print(payload);
      console.log(`Experiment ${exp.id}: "${exp.name}" [${exp.status}]`);
      if (exp.error) console.log(`Experiment error: ${exp.error}`);
      if (payload.arenaError) console.log(`Arena error: ${payload.arenaError}`);
      for (const info of runs) printRunDebugText(info);
      return;
    }
    const exp = getExperiment(db, arg);
    if (!exp) throw new Error(`Unknown experiment: ${arg}`);
    if (cmd === 'start') {
      const started = startExperimentRecord(db, arg, { reset: Boolean(values.reset) });
      await executeExperiment(db, started);
      return;
    }
    if (cmd === 'status') {
      const detail = statusDetail(exp);
      if (json) return print(detail);
      console.log(`\nExperiment: ${exp.name} (${exp.id}) [${exp.status}]`);
      if (exp.error) console.log(`Error: ${exp.error}`);
      console.table(
        detail.runs.map((r) => ({
          Run: r.id,
          Variant: `${r.variantLabel} #${r.repeatIndex + 1}`,
          Status: r.status,
          Verify:
            r.verifyExitCode === null
              ? '—'
              : r.verifyExitCode === 0
                ? 'PASS'
                : `FAIL (${r.verifyExitCode})`,
          Dur: fmtDur(r.durationMs),
          Tokens: r.totalTokens ? r.totalTokens.toLocaleString() : '—',
          Error: r.error || ''
        }))
      );
      return;
    }
    if (cmd === 'cancel') {
      if (!requestExperimentCancel(db, arg)) throw new Error(`Experiment not active: ${arg}`);
      return print({ id: arg, cancelRequested: true });
    }
    printSummary(exp);
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (err) {
  if (json) print({ error: err.message });
  else console.error(err.message);
  process.exitCode = 1;
}
