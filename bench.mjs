#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createExperimentRecord,
  createExperimentRunner,
  detectCapabilities,
  getExperiment,
  initExperimentSchema,
  listExperiments,
  normalizeExperimentSpec,
  resolveBaseCommit
} from './runner.mjs';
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
  db.exec('PRAGMA journal_mode=WAL;');
  initExperimentSchema(db);
  return db;
}

function printSummary(exp) {
  const sum = computeExperimentSummary(exp, exp.runs);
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

const [, , cmd, arg] = process.argv;

if (!cmd || cmd === '-h' || cmd === '--help') {
  console.log(`Token Lab Benchmark Runner

Usage:
  node bench.mjs run <spec.json>   Run an A/B experiment spec and save results to SQLite
  node bench.mjs list              List saved experiments
  node bench.mjs show <id>         Show comparison matrix for an experiment
  node bench.mjs caps              Show detected local agent CLIs (copilot/claude/codex/freehand/rtk)
`);
  process.exit(0);
}

if (cmd === 'caps') {
  const caps = await detectCapabilities();
  console.table(
    Object.entries(caps).map(([k, v]) => ({
      CLI: k,
      Available: v.available ? 'yes' : 'no',
      Version: v.version || v.error || ''
    }))
  );
  process.exit(0);
}

const db = await openDb();
try {
  if (cmd === 'list') {
    const exps = listExperiments(db);
    if (!exps.length) {
      console.log('No experiments recorded yet.');
    } else {
      console.table(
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
  } else if (cmd === 'show') {
    if (!arg) throw new Error('Usage: node bench.mjs show <experimentId>');
    const exp = getExperiment(db, arg);
    if (!exp) throw new Error(`Unknown experiment: ${arg}`);
    printSummary(exp);
  } else if (cmd === 'run') {
    if (!arg) throw new Error('Usage: node bench.mjs run <spec.json>');
    const raw = JSON.parse(await readFile(arg, 'utf8'));
    const spec = normalizeExperimentSpec(raw);
    const baseSha = await resolveBaseCommit(spec.repo, spec.baseRef);
    const exp = createExperimentRecord(db, spec, baseSha);
    console.log(
      `Created experiment ${exp.id}: "${exp.name}" (${exp.runs.length} runs @ ${baseSha.slice(0, 8)})`
    );

    const runner = createExperimentRunner(db, {
      emit: (ev) => {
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
      console.log('\nCancelling active experiment…');
      void runner.cancel(exp.id);
    };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    await runner.enqueue(exp.id);
    await runner.waitForIdle();
    printSummary(getExperiment(db, exp.id));
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} finally {
  db.close();
}
