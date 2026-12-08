import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  appendRepeatRound,
  buildBlindJudgePrompt,
  buildRunSchedule,
  createExperimentRecord,
  createExperimentRunner,
  getExperiment,
  getExperimentRun,
  initExperimentSchema,
  normalizeExperimentSpec,
  parseJudgeResponse,
  rateExperimentRun,
  resolveBaseCommit
} from '../runner.mjs';
import { createApp } from '../server.mjs';

const execFileAsync = promisify(execFile);

async function initTempRepo(baseDir) {
  const repo = path.join(baseDir, 'repo');
  await execFileAsync('git', ['init', repo]);
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  await writeFile(path.join(repo, 'app.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
  await writeFile(
    path.join(repo, 'check.mjs'),
    "import { add } from './app.js'; if (add(2, 3) !== 5) process.exit(1); console.log('PASS');\n",
    'utf8'
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'init']);
  return repo;
}

async function writeStub(dir, name, jsBody) {
  const file = path.join(dir, name);
  await writeFile(file, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8');
  await chmod(file, 0o755);
  return file;
}

test('full A/B runner isolates RTK/MCP/instructions, strips harness diff, verifies, judges blindly, cleans worktrees', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-runner-test-'));
  const db = new DatabaseSync(path.join(tmp, 'test.sqlite'));
  initExperimentSchema(db);

  try {
    const repo = await initTempRepo(tmp);
    const traceFile = path.join(tmp, 'invocations.jsonl');

    const fakeRtk = await writeStub(
      tmp,
      'fake-rtk',
      `
      import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('rtk 0.99.0-test'); process.exit(0); }
      appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ bin: 'rtk', cwd: process.cwd(), args }) + '\\n');
      if (args[0] === 'init' && args.includes('--copilot')) {
        mkdirSync(path.join(process.cwd(), '.github/hooks'), { recursive: true });
        writeFileSync(path.join(process.cwd(), '.github/hooks/rtk-rewrite.json'), '{"version":1}\\n');
        writeFileSync(path.join(process.cwd(), '.github/copilot-instructions.md'), '# RTK copilot\\n');
        process.exit(0);
      }
      if (args[0] === 'init' && args.includes('--auto-patch')) {
        mkdirSync(path.join(process.cwd(), '.claude'), { recursive: true });
        writeFileSync(path.join(process.cwd(), '.claude/settings.json'), '{"hooks":{}}\\n');
        writeFileSync(path.join(process.cwd(), 'RTK.md'), '# RTK claude\\n');
        process.exit(0);
      }
      if (args[0] === 'gain') {
        console.log(JSON.stringify({ summary: { total_commands: 5, input_tokens: 20000, output_tokens: 5000, saved_tokens: 15000, savings_pct: 75 } }));
        process.exit(0);
      }
      process.exit(0);
      `
    );

    const fakeCopilot = await writeStub(
      tmp,
      'fake-copilot',
      `
      import { writeFileSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0-test'); process.exit(0); }
      const pIdx = args.indexOf('-p');
      const prompt = pIdx !== -1 ? args[pIdx + 1] : '';
      const uIdx = args.indexOf('--usage-output-file');
      const usageFile = uIdx !== -1 ? args[uIdx + 1] : null;
      const isJudge = prompt.includes('impartial senior code reviewer');
      appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
        bin: 'copilot',
        isJudge,
        args,
        prompt: isJudge ? prompt : undefined,
        allowAll: process.env.COPILOT_ALLOW_ALL || null,
        customDir: process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS || null,
        hasSetupMarker: existsSync(path.join(process.cwd(), '.setup-done')),
        hasRtkHook: existsSync(path.join(process.cwd(), '.github/hooks/rtk-rewrite.json'))
      }) + '\\n');
      if (isJudge) {
        if (usageFile) writeFileSync(usageFile, JSON.stringify({ inputTokens: 800, cacheReadTokens: 0, outputTokens: 120, model: 'judge-model' }));
        console.log(JSON.stringify({ type: 'assistant.message', data: { content: JSON.stringify({ correctness: 5, completeness: 4, cleanliness: 5, overall: 4.7, summary: 'Clean fix.', issues: [] }) } }));
        process.exit(0);
      }
      // Fix app.js
      writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
      const withRtk = process.env.COPILOT_ALLOW_ALL === 'true';
      if (usageFile) {
        writeFileSync(usageFile, JSON.stringify({
          inputTokens: withRtk ? 40000 : 70000,
          cacheReadTokens: 20000,
          outputTokens: 3000,
          reasoningTokens: 500,
          turns: 2,
          toolCalls: 4,
          model: 'gpt-5.4'
        }));
      }
      console.log(JSON.stringify({ type: 'assistant.turn_start' }));
      console.log(JSON.stringify({ type: 'tool.execution_start' }));
      console.log(JSON.stringify({ type: 'assistant.turn_end' }));
      process.exit(0);
      `
    );

    const fakeClaude = await writeStub(
      tmp,
      'fake-claude',
      `
      import { writeFileSync, appendFileSync, existsSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('claude 2.0-test'); process.exit(0); }
      appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
        bin: 'claude',
        args,
        hasRtkMd: existsSync(path.join(process.cwd(), 'RTK.md'))
      }) + '\\n');
      writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
      writeFileSync(path.join(process.cwd(), 'helper.js'), 'export const ok = true;\\n');
      console.log(JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', name: 'Edit' }, { type: 'tool_use', name: 'Write' }] } }));
      console.log(JSON.stringify({
        type: 'result',
        session_id: 'cl-sess-1',
        num_turns: 3,
        total_cost_usd: 0.12,
        usage: { input_tokens: 10000, cache_read_input_tokens: 25000, cache_creation_input_tokens: 5000, output_tokens: 2000 }
      }));
      process.exit(0);
      `
    );

    const spec = normalizeExperimentSpec({
      name: 'Fix add()',
      repo,
      baseRef: 'HEAD',
      prompt: 'Fix add(a, b) in app.js so it adds instead of subtracts.',
      setupCmd: 'touch .setup-done',
      verifyCmd: 'node check.mjs',
      repeats: 1,
      timeoutSec: 30,
      variants: [
        {
          id: 'v-base',
          label: 'Copilot Baseline',
          isBaseline: true,
          agent: 'copilot',
          model: 'gpt-5.4',
          effort: 'medium',
          rtk: 'off',
          instructions: 'none',
          mcp: 'off'
        },
        {
          id: 'v-rtk',
          label: 'Copilot RTK Ultra',
          agent: 'copilot',
          model: 'gpt-5.4',
          effort: 'low',
          rtk: 'ultra',
          instructions: 'custom',
          customInstructions: 'Be concise.',
          mcp: 'off'
        },
        {
          id: 'v-claude',
          label: 'Claude Sonnet RTK',
          agent: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          rtk: 'on',
          instructions: 'project',
          mcp: 'off'
        }
      ],
      judge: { enabled: true, agent: 'copilot', model: 'judge-model' }
    });

    const baseSha = await resolveBaseCommit(spec.repo, spec.baseRef);
    const exp = createExperimentRecord(db, spec, baseSha);
    const events = [];
    const runner = createExperimentRunner(db, {
      emit: (e) => events.push(e.kind),
      bins: { copilot: fakeCopilot, claude: fakeClaude, rtk: fakeRtk },
      killGraceMs: 200
    });

    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const doneExp = getExperiment(db, exp.id);
    assert.equal(doneExp.status, 'done');
    assert.equal(doneExp.runs.length, 3);
    assert.ok(events.includes('experiment_started'));
    assert.ok(events.includes('experiment_done'));

    const rBase = getExperimentRun(db, doneExp.runs[0].id);
    const rRtk = getExperimentRun(db, doneExp.runs[1].id);
    const rClaude = getExperimentRun(db, doneExp.runs[2].id);

    // Copilot baseline: 70k in + 3k out, verify passed, judged cleanly
    assert.equal(rBase.status, 'done');
    assert.equal(rBase.total_tokens, 73000);
    assert.equal(rBase.verify_exit_code, 0);
    assert.match(rBase.verify_output, /PASS/);
    assert.equal(rBase.rtk_stats, null);
    assert.equal(rBase.judge_score, 4.7);
    assert.equal(rBase.judge.usage.total, 920);
    assert.equal(rBase.diff_files, 1);

    // Copilot RTK Ultra: harness files excluded from diff, RTK stats captured
    assert.equal(rRtk.status, 'done');
    assert.equal(rRtk.total_tokens, 43000);
    assert.equal(rRtk.rtk_stats.savedTokens, 15000);
    assert.equal(rRtk.rtk_stats.savingsPct, 75);
    assert.equal(rRtk.diff_files, 1);
    assert.doesNotMatch(rRtk.diff_patch, /rtk-rewrite\.json/);
    assert.doesNotMatch(rRtk.diff_patch, /copilot-instructions\.md/);

    // Claude RTK: normalized input = 10k + 25k + 5k = 40k, cached = 25k, total = 42k, new untracked helper.js captured in diff, RTK.md stripped
    assert.equal(rClaude.status, 'done');
    assert.equal(rClaude.input_tokens, 40000);
    assert.equal(rClaude.cached_tokens, 25000);
    assert.equal(rClaude.output_tokens, 2000);
    assert.equal(rClaude.total_tokens, 42000);
    assert.equal(rClaude.est_cost_usd, 0.12);
    assert.equal(rClaude.tool_calls, 2);
    assert.equal(rClaude.diff_files, 2);
    assert.match(rClaude.diff_patch, /helper\.js/);
    assert.doesNotMatch(rClaude.diff_patch, /RTK\.md/);

    // Verify CLI invocations & strict blind judge (no variant label/RTK leak)
    const traces = (await readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const baseCall = traces.find((t) => t.bin === 'copilot' && !t.isJudge && t.allowAll === null);
    assert.ok(baseCall);
    assert.ok(baseCall.args.includes('--no-custom-instructions'));
    assert.ok(baseCall.args.includes('--disable-builtin-mcps'));
    assert.equal(baseCall.hasSetupMarker, true);
    assert.equal(baseCall.hasRtkHook, false);

    const rtkCall = traces.find((t) => t.bin === 'copilot' && !t.isJudge && t.allowAll === 'true');
    assert.ok(rtkCall);
    assert.equal(rtkCall.hasRtkHook, true);
    assert.ok(rtkCall.customDir);

    const claudeCall = traces.find((t) => t.bin === 'claude');
    assert.ok(claudeCall);
    assert.ok(claudeCall.args.includes('--strict-mcp-config'));
    assert.ok(claudeCall.args.includes('--setting-sources'));
    assert.equal(claudeCall.hasRtkMd, true);

    const judgeCalls = traces.filter((t) => t.isJudge);
    assert.equal(judgeCalls.length, 3);
    for (const jc of judgeCalls) {
      assert.doesNotMatch(jc.prompt, /Copilot RTK Ultra/);
      assert.doesNotMatch(jc.prompt, /Claude Sonnet RTK/);
      assert.ok(!jc.args.includes('--allow-all-tools'));
    }

    // Human rating + appendRepeatRound
    const rated = rateExperimentRun(db, rRtk.id, { humanScore: 5, humanNotes: 'Fastest & crisp' });
    assert.equal(rated.human_score, 5);
    assert.equal(rated.human_notes, 'Fastest & crisp');

    const extended = appendRepeatRound(db, exp.id);
    assert.equal(extended.runs.length, 6);
    assert.equal(extended.repeats, 2);

    // Ensure all temporary worktrees were cleaned up
    const { stdout: wtList } = await execFileAsync('git', [
      '-C',
      repo,
      'worktree',
      'list',
      '--porcelain'
    ]);
    const worktreeCount = wtList.split('\n').filter((l) => l.startsWith('worktree ')).length;
    assert.equal(worktreeCount, 1);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('cancellation aborts active process group, cancels queued runs and removes temp worktrees', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cancel-test-'));
  const db = new DatabaseSync(path.join(tmp, 'test.sqlite'));
  initExperimentSchema(db);

  try {
    const repo = await initTempRepo(tmp);
    const slowAgent = await writeStub(
      tmp,
      'slow-copilot',
      `
      if (process.argv.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      setTimeout(() => process.exit(0), 20000);
      `
    );

    const spec = normalizeExperimentSpec({
      name: 'Cancel test',
      repo,
      prompt: 'Do slow work',
      variants: [
        { id: 'v1', label: 'A', agent: 'copilot' },
        { id: 'v2', label: 'B', agent: 'copilot' }
      ]
    });
    const exp = createExperimentRecord(db, spec, await resolveBaseCommit(repo));

    const runner = createExperimentRunner(db, {
      bins: { copilot: slowAgent },
      killGraceMs: 100
    });

    const p = runner.enqueue(exp.id);
    await new Promise((r) => setTimeout(r, 250));
    const ok = await runner.cancel(exp.id);
    assert.equal(ok, true);
    await p;

    const after = getExperiment(db, exp.id);
    assert.equal(after.status, 'cancelled');
    assert.equal(after.runs[0].status, 'cancelled');
    assert.equal(after.runs[1].status, 'cancelled');

    const { stdout: wtList } = await execFileAsync('git', [
      '-C',
      repo,
      'worktree',
      'list',
      '--porcelain'
    ]);
    assert.equal(wtList.split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('preflight fails fast on missing binary and schedule rotates across repeats', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-preflight-test-'));
  const db = new DatabaseSync(path.join(tmp, 'test.sqlite'));
  initExperimentSchema(db);

  try {
    const repo = await initTempRepo(tmp);
    const spec = normalizeExperimentSpec({
      name: 'Missing codex',
      repo,
      prompt: 'test',
      repeats: 2,
      variants: [
        { id: 'a', label: 'A', agent: 'codex' },
        { id: 'b', label: 'B', agent: 'codex' }
      ]
    });
    const schedule = buildRunSchedule(spec.variants, 2);
    assert.deepEqual(
      schedule.map((x) => `${x.repeatIndex}:${x.variant.id}`),
      ['0:a', '0:b', '1:b', '1:a']
    );

    const exp = createExperimentRecord(db, spec, await resolveBaseCommit(repo));
    const runner = createExperimentRunner(db, {
      bins: { codex: '/nonexistent/codex-bin-xyz' }
    });
    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const after = getExperiment(db, exp.id);
    assert.equal(after.status, 'error');
    assert.match(after.error, /Missing required CLI tool.*codex/);
    assert.ok(after.runs.every((r) => r.status === 'failed'));

    // Also validate blind judge prompt & response parser directly.
    const jp = buildBlindJudgePrompt(
      { prompt: 'Add x', verify_cmd: 'pnpm test' },
      {
        verify_exit_code: 0,
        verify_output: 'ok',
        diff_files: 1,
        diff_added: 2,
        diff_deleted: 0,
        diff_patch: '+x'
      }
    );
    assert.match(jp, /Add x/);
    const parsed = parseJudgeResponse(
      '```json\n{"correctness":4,"completeness":5,"cleanliness":4,"overall":4.3,"summary":"Good","issues":[]}\n```'
    );
    assert.equal(parsed.overall, 4.3);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('server exposes /api/experiments REST endpoints, streams SSE progress, rates and deletes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-exp-api-'));
  const repo = await initTempRepo(tmp);
  const fakeCopilot = await writeStub(
    tmp,
    'api-copilot',
    `
    import { writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0-api'); process.exit(0); }
    const uIdx = args.indexOf('--usage-output-file');
    const uFile = uIdx !== -1 ? args[uIdx + 1] : null;
    if (args.includes('-p') && args[args.indexOf('-p') + 1].includes('impartial senior')) {
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: JSON.stringify({ correctness: 5, completeness: 5, cleanliness: 5, overall: 5, summary: 'Great', issues: [] }) } }));
      process.exit(0);
    }
    writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
    if (uFile) writeFileSync(uFile, JSON.stringify({ inputTokens: 12000, cacheReadTokens: 4000, outputTokens: 800, model: 'gpt-5.4', turns: 1 }));
    process.exit(0);
    `
  );

  const app = await createApp({
    dataDir: path.join(tmp, 'data'),
    sources: [],
    runnerBins: {
      copilot: fakeCopilot,
      claude: '/nonexistent/x',
      codex: '/nonexistent/y',
      rtk: '/nonexistent/z'
    },
    killGraceMs: 100
  });

  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;

    const capsRes = await fetch(`${base}/api/experiments/capabilities`);
    assert.equal(capsRes.status, 200);
    const caps = await capsRes.json();
    assert.equal(caps.copilot.available, true);
    assert.equal(caps.codex.available, false);

    // Subscribe to SSE and wait for ready before starting experiment
    const sseKinds = [];
    let resolveReady;
    const sseReady = new Promise((r) => {
      resolveReady = r;
    });
    const sseDone = new Promise((resolve) => {
      const req = http.get(`${base}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const blocks = buf.split('\n\n');
          buf = blocks.pop();
          for (const b of blocks) {
            if (b.includes('event: ready')) resolveReady();
            if (!b.includes('event: experiment')) continue;
            const m = /data: (.+)/.exec(b);
            if (m) {
              const ev = JSON.parse(m[1]);
              sseKinds.push(ev.kind);
              if (ev.error) sseKinds.push(`ERR:${ev.error}`);
              if (ev.kind === 'experiment_done') {
                req.destroy();
                resolve();
              }
            }
          }
        });
      });
      req.on('error', () => {
        resolveReady();
        resolve();
      });
    });

    await sseReady;
    const createRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'API Smoke',
        repo,
        prompt: 'Fix add()',
        verifyCmd: 'node check.mjs',
        variants: [{ id: 'base', label: 'Base', agent: 'copilot', model: 'gpt-5.4' }]
      })
    });
    assert.equal(createRes.status, 201);
    const { experiment } = await createRes.json();

    await sseDone;
    await app.runner.waitForIdle();
    assert.ok(sseKinds.includes('run_started'), `sseKinds=${JSON.stringify(sseKinds)}`);
    assert.ok(sseKinds.includes('experiment_done'), `sseKinds=${JSON.stringify(sseKinds)}`);

    const listRes = await fetch(`${base}/api/experiments`);
    const listData = await listRes.json();
    assert.equal(listData.experiments.length, 1);
    assert.equal(listData.experiments[0].status, 'done');
    assert.equal(listData.experiments[0].runs[0].diff_patch, undefined);
    assert.equal(listData.experiments[0].runs[0].has_diff, true);

    const runId = listData.experiments[0].runs[0].id;
    const runRes = await fetch(`${base}/api/experiments/runs/${runId}`);
    const { run } = await runRes.json();
    assert.match(run.diff_patch, /\+export const add = \(a, b\) => a \+ b;/);

    const rateRes = await fetch(`${base}/api/experiments/runs/${runId}/rate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ humanScore: 5, humanNotes: 'Exact fix' })
    });
    assert.equal(rateRes.status, 200);
    assert.equal((await rateRes.json()).run.human_score, 5);

    const judgeRes = await fetch(`${base}/api/experiments/${experiment.id}/judge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'copilot', model: 'gpt-5.4' })
    });
    assert.equal(judgeRes.status, 200);
    assert.equal((await judgeRes.json()).results[0].score, 5);

    const delRes = await fetch(`${base}/api/experiments/${experiment.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const listAfter = await (await fetch(`${base}/api/experiments`)).json();
    assert.equal(listAfter.experiments.length, 0);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
