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
  getRepoPrefs,
  initExperimentSchema,
  listExperiments,
  normalizeExperimentSpec,
  preflightExperiment,
  requestExperimentCancel,
  resolveBaseCommit
} from './runner.mjs';
import { inspectConfigContext } from './config-context.mjs';
import { checkSpec, experimentSchema } from './experiment-schema.mjs';
import { detectRepoScripts, resolveGitRoot } from './scm.mjs';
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

async function runSpec(file, dryRun) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  checkSpec(raw);
  const spec = normalizeExperimentSpec(raw);
  spec.repo = await resolveGitRoot(spec.repo);
  const baseSha = await resolveBaseCommit(spec.repo, spec.baseRef);
  if (dryRun) {
    const ctx = await preflightExperiment(spec);
    const scheduledRuns = spec.variants.length * spec.repeats;
    const retries = spec.verifyCmd ? spec.verifyRetries : 0;
    return print({
      valid: true,
      name: spec.name,
      repo: spec.repo,
      baseSha,
      variants: spec.variants,
      repeats: spec.repeats,
      concurrency: spec.concurrency,
      scheduledRuns,
      maxAgentAttempts: scheduledRuns * (1 + retries),
      judge: spec.judge,
      arena: spec.arena,
      setupCmd: spec.setupCmd,
      verifyCmd: spec.verifyCmd,
      dirtyFiles: ctx?.dirtyFiles || []
    });
  }

  const db = await openDb();
  try {
    const exp = createExperimentRecord(db, spec, baseSha);
    if (json) console.error(JSON.stringify({ experimentId: exp.id }));
    else
      console.log(
        `Created experiment ${exp.id}: "${exp.name}" (${exp.runs.length} runs @ ${baseSha.slice(0, 8)})`
      );

    const runner = createExperimentRunner(db, {
      emit: (ev) => {
        if (json) return;
        if (ev.kind === 'run_started') {
          console.log(
            `▶ [${ev.variantLabel}] repeat #${ev.repeatIndex + 1} (${ev.runId}) started…`
          );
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

    await runner.enqueue(exp.id);
    await runner.waitForIdle();
    const result = getExperiment(db, exp.id);
    printSummary(result);
    if (result.status !== 'done' || result.runs.some((r) => r.status !== 'done')) {
      process.exitCode = 1;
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
      help: { type: 'boolean', short: 'h' }
    }
  });
  const [cmd, arg] = positionals;
  if (!cmd || values.help) {
    const usage = `Token Lab Benchmark Runner (token-lab or node bench.mjs)

Usage: token-lab <command> [--json]
  inspect [repo]             Discover project config, scripts and saved commands
  caps                       Detect local agent CLIs and RTK (models with --json)
  schema                     Print experiment JSON Schema with examples
  validate <spec.json>       Check configuration and preview run budget
  run <spec.json> [--dry-run]  Run or preview an experiment
  list                       List saved experiments
  status <id>                Show run counts and cancellation state
  results <id>               Show comparison matrix (alias: show)
  cancel <id>                Request cancellation of a queued or running experiment`;
    return json ? print({ usage }) : console.log(usage);
  }
  if (values['dry-run'] && cmd !== 'run') throw new Error('--dry-run requires run');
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
  if (cmd === 'run' || cmd === 'validate') {
    if (!arg) throw new Error(`Usage: token-lab ${cmd} <spec.json>`);
    return runSpec(arg, cmd === 'validate' || values['dry-run']);
  }
  if (!['inspect', 'list', 'status', 'results', 'show', 'cancel'].includes(cmd)) {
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
    if (!arg) throw new Error(`Usage: token-lab ${cmd} <experimentId>`);
    const exp = getExperiment(db, arg);
    if (!exp) throw new Error(`Unknown experiment: ${arg}`);
    if (cmd === 'status') return print(status(exp));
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
