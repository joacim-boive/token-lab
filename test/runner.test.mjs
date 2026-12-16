import { after as afterSuite, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  appendRepeatRound,
  applyVariantHarness,
  buildAgentInvocation,
  buildBlindJudgePrompt,
  buildRunSchedule,
  createExperimentRecord,
  createExperimentRunner,
  detectCapabilities,
  extractCopilotLogDiagnostics,
  extractTelemetryFromLines,
  getExperiment,
  getExperimentRun,
  initExperimentSchema,
  normalizeExperimentSpec,
  normalizeModelForAgent,
  parseAgentStreamLine,
  parseFreehandModels,
  parseCopilotConfigModels,
  parseJsoncSafe,
  parseJudgeResponse,
  rateExperimentRun,
  resolveBaseCommit,
  restoreHarnessFiles,
  runPool,
  runReadOnlyPrompt,
  spawnManaged
} from '../runner.mjs';
import { extractJsonObject } from '../arena.mjs';
import { assessArenaEligibility } from '../public/analytics.js';
import { createApp } from '../server.mjs';

const execFileAsync = promisify(execFile);

// Collect worktrees kept by default, including those created by CLI subprocesses.
const previousTmp = process.env.TMPDIR;
const testTmp = await mkdtemp(path.join(os.tmpdir(), 'lab-'));
process.env.TMPDIR = testTmp;
afterSuite(async () => {
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(testTmp, { recursive: true, force: true });
});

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

test('agent CLI inspects, previews and compares HEAD vs local instructions from another repo', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cli-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const repo = await initTempRepo(tmp);
  await writeFile(path.join(repo, 'AGENTS.md'), 'Fix addition');
  const bin = await writeStub(
    tmp,
    'copilot',
    `
    import { existsSync, writeFileSync } from 'node:fs';
    if (process.argv.includes('--version')) { console.log('stub 1'); process.exit(0); }
    const local = existsSync('AGENTS.md');
    if (local) writeFileSync('app.js', 'export const add = (a, b) => a + b;');
    console.log(JSON.stringify({ type: 'session.usage_record', data: {
      usage: { inputTokens: 200, outputTokens: 50, model: 'stub' }
    } }));
  `
  );
  const env = {
    ...process.env,
    HOME: tmp,
    COPILOT_HOME: path.join(tmp, 'home'),
    TOKEN_LAB_DATA: tmp,
    TOKEN_LAB_COPILOT_BIN: bin,
    TOKEN_LAB_CLAUDE_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_CODEX_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_FREEHAND_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_RTK_BIN: path.join(tmp, 'missing')
  };
  const cli = async (...args) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.resolve(import.meta.dirname, '../bench.mjs'), ...args, '--json'],
      { cwd: repo, env }
    );
    return JSON.parse(stdout);
  };
  const ctx = await cli('inspect', '.');
  assert.equal(ctx.baseSha, await resolveBaseCommit(repo));
  assert.equal(ctx.dirtyFiles[0].relPath, 'AGENTS.md');
  const spec = (await cli('schema')).examples[0];
  assert.equal(spec.verifyRetries, 3);
  spec.verifyRetries = 0;
  const file = path.join(tmp, 'spec.json');
  spec.verifyCmd = 'node check.mjs';
  await writeFile(file, JSON.stringify({ ...spec, repeats: 11 }));
  await assert.rejects(cli('run', file), (err) => {
    assert.match(JSON.parse(err.stdout).error, /repeats/);
    return err.code === 1;
  });
  await writeFile(file, JSON.stringify(spec));
  const plan = await cli('validate', file);
  assert.equal(plan.maxAgentAttempts, 2);
  assert.match(plan.warnings.join(' '), /Verification retries disabled/);
  assert.deepEqual(await cli('run', file, '--dry-run'), plan);
  assert.deepEqual(await cli('list'), []);
  const result = await cli('run', file);
  assert.equal(result.status, 'done');
  assert.equal(result.baseSha, ctx.baseSha);
  assert.deepEqual(
    result.variants.map((v) => v.passedRuns),
    [0, 1]
  );
  assert.equal(result.variants[1].tokensPerSuccess, 250);
  assert.deepEqual(await cli('results', result.id), result);
  assert.deepEqual((await cli('status', result.id)).counts, { done: 2 });
  assert.equal((await cli('inspect')).prefs.verifyCmd, spec.verifyCmd);
});

test('CLI cancellation reaches a runner in another process via the shared database', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cli-cancel-'));
  const db = new DatabaseSync(path.join(tmp, 'usage.sqlite'));
  initExperimentSchema(db);
  const repo = await initTempRepo(tmp);
  const bin = await writeStub(
    tmp,
    'slow',
    `
    if (process.argv.includes('--version')) process.exit(0);
    setTimeout(() => process.exit(0), 10000);
  `
  );
  const spec = normalizeExperimentSpec({ name: 'Stop', repo, prompt: 'Wait', variants: [{}] });
  const exp = createExperimentRecord(db, spec, await resolveBaseCommit(repo));
  const started = Promise.withResolvers();
  const release = t.mock.fn();
  const keepAwake = t.mock.fn(() => release);
  const runner = createExperimentRunner(db, {
    keepAwake,
    bins: { copilot: bin },
    emit: (ev) => {
      if (ev.kind === 'run_started') started.resolve();
    }
  });
  t.after(async () => {
    await runner.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const done = runner.enqueue(exp.id);
  await Promise.race([started.promise, done]);
  assert.equal(keepAwake.mock.callCount(), 1);
  assert.equal(release.mock.callCount(), 0);
  const { stdout } = await execFileAsync(
    process.execPath,
    ['bench.mjs', 'cancel', exp.id, '--json'],
    {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, TOKEN_LAB_DATA: tmp }
    }
  );
  assert.equal(JSON.parse(stdout).cancelRequested, true);
  await done;
  assert.equal(release.mock.callCount(), 1);
  assert.equal(getExperiment(db, exp.id).status, 'cancelled');
  assert.equal(appendRepeatRound(db, exp.id).cancel_requested, 0);
});

test('CLI creates draft, updates, starts, reports per-run status, and debugs errors and verify failures', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cli-draft-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const repo = await initTempRepo(tmp);
  const bin = await writeStub(
    tmp,
    'copilot',
    `
    import { writeFileSync } from 'node:fs';
    if (process.argv.includes('--version')) { console.log('stub 1'); process.exit(0); }
    const modelIdx = process.argv.indexOf('--model');
    const model = modelIdx !== -1 ? process.argv[modelIdx + 1] : '';
    if (model === 'good') {
      writeFileSync('app.js', 'export const add = (a, b) => a + b;\\n');
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'Fixed add()' } }));
      console.log(JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: 120, outputTokens: 30, model: 'good' } } }));
      process.exit(0);
    }
    if (model === 'crash') {
      console.log(JSON.stringify({ type: 'session.error', data: { message: 'Model "crash" unavailable' } }));
      process.exit(1);
    }
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'Left bug untouched' } }));
    console.log(JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: 100, outputTokens: 20, model: 'bad' } } }));
  `
  );
  const env = {
    ...process.env,
    HOME: tmp,
    COPILOT_HOME: path.join(tmp, 'home'),
    TOKEN_LAB_DATA: tmp,
    TOKEN_LAB_COPILOT_BIN: bin,
    TOKEN_LAB_CLAUDE_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_CODEX_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_FREEHAND_BIN: path.join(tmp, 'missing'),
    TOKEN_LAB_RTK_BIN: path.join(tmp, 'missing')
  };
  const benchPath = path.resolve(import.meta.dirname, '../bench.mjs');
  const cli = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [benchPath, ...args, '--json'], {
      cwd: repo,
      env
    });
    return JSON.parse(stdout);
  };

  const verifyCmd =
    "node -e \"import('./app.js').then(({add})=>{if(add(2,3)!==5){console.error('Expected 5 got '+add(2,3));process.exit(1)}})\"";
  const specFile = path.join(tmp, 'draft.json');
  await writeFile(
    specFile,
    JSON.stringify({
      name: 'Draft A/B',
      repo: '.',
      prompt: 'Fix add()',
      verifyCmd,
      verifyRetries: 0,
      variants: [
        { label: 'Bad', model: 'bad', isBaseline: true },
        { label: 'Good', model: 'good' }
      ]
    })
  );

  // 1. create saves draft without running
  const draft = await cli('create', specFile);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.scheduledRuns, 2);
  assert.equal(draft.runs.length, 2);
  assert.equal((await cli('list'))[0].status, 'draft');

  // 2. update edits draft in place and rebuilds runs
  await writeFile(
    specFile,
    JSON.stringify({
      name: 'Draft A/B/Crash',
      repo: '.',
      prompt: 'Fix add()',
      verifyCmd,
      verifyRetries: 0,
      variants: [
        { label: 'Bad', model: 'bad', isBaseline: true },
        { label: 'Good', model: 'good' },
        { label: 'Crash', model: 'crash' }
      ]
    })
  );
  const updated = await cli('update', draft.id, specFile);
  assert.equal(updated.id, draft.id);
  assert.equal(updated.status, 'draft');
  assert.equal(updated.runs.length, 3);

  // 3. start executes draft; exit code 1 because Crash run fails
  let startOut;
  await assert.rejects(cli('start', draft.id), (err) => {
    startOut = JSON.parse(err.stdout);
    return err.code === 1;
  });
  assert.equal(startOut.status, 'done');

  // 4. status reports per-run progress, pass/fail/error counts
  const st = await cli('status', draft.id);
  assert.equal(st.passedRuns, 1);
  assert.equal(st.failedVerifyRuns, 1);
  assert.equal(st.erroredRuns, 1);
  assert.equal(st.runs.length, 3);
  const badRun = st.runs.find((r) => r.variantLabel === 'Bad');
  const goodRun = st.runs.find((r) => r.variantLabel === 'Good');
  const crashRun = st.runs.find((r) => r.variantLabel === 'Crash');
  assert.equal(goodRun.verifyExitCode, 0);
  assert.notEqual(badRun.verifyExitCode, 0);
  assert.equal(crashRun.status, 'failed');

  // 5. start without --reset rejects completed experiment
  await assert.rejects(cli('start', draft.id), (err) => {
    assert.match(JSON.parse(err.stdout).error, /not a draft/);
    return err.code === 1;
  });

  // 6. debug on experiment ID returns only failing/errored runs by default, and supports run ID with diff + trace
  const expDbg = await cli('debug', draft.id);
  assert.equal(expDbg.shownRuns, 2);
  const badDbg = expDbg.runs.find((r) => r.runId === badRun.id);
  const crashDbg = expDbg.runs.find((r) => r.runId === crashRun.id);
  assert.match(badDbg.verifyOutput, /Assertion|ERR|Expected|fail/i);
  assert.match(crashDbg.error, /Model "crash" unavailable/);
  assert.ok(crashDbg.errorEvents.length > 0);

  const goodDbg = await cli('debug', goodRun.id, '--trace');
  assert.equal(goodDbg.runId, goodRun.id);
  assert.match(goodDbg.diffPatch, /a \+ b/);
  assert.ok(Array.isArray(goodDbg.trace));
  assert.equal(goodDbg.finalResponse, 'Fixed add()');

  // 7. update to fix failing variant + start --reset re-runs cleanly
  await writeFile(
    specFile,
    JSON.stringify({
      name: 'Draft Fixed',
      repo: '.',
      prompt: 'Fix add()',
      verifyCmd,
      verifyRetries: 0,
      variants: [{ label: 'Good', model: 'good', isBaseline: true }]
    })
  );
  await cli('update', draft.id, specFile);
  const resetRes = await cli('start', draft.id, '--reset');
  assert.equal(resetRes.status, 'done');
  assert.equal(resetRes.passedRuns, 1);
});

test('HTTP draft/start API and SSE external_sync immediately push CLI-created drafts to connected clients', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-draft-sse-'));
  const dataDir = path.join(tmp, 'data');
  const repo = await initTempRepo(tmp);
  const bin = await writeStub(
    tmp,
    'copilot',
    `
    import { writeFileSync } from 'node:fs';
    if (process.argv.includes('--version')) { console.log('stub 1'); process.exit(0); }
    writeFileSync('app.js', 'export const add = (a, b) => a + b;\\n');
    console.log(JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: 80, outputTokens: 20, model: 'stub' } } }));
  `
  );
  const app = await createApp({
    dataDir,
    sources: [],
    watchPublic: false,
    dbSyncIntervalMs: 50,
    runnerBins: {
      copilot: bin,
      claude: '/nonexistent/x',
      codex: '/nonexistent/y',
      rtk: '/nonexistent/z'
    }
  });
  t.after(async () => {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // 1. Open SSE stream and create a draft externally via CLI -> must push external_sync without page refresh
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${base}/api/events`, { signal: sseAbort.signal });
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = '';
  const waitForExternalSync = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE closed before external_sync');
      sseBuf += dec.decode(value, { stream: true });
      if (sseBuf.includes('event: experiment') && sseBuf.includes('"external_sync"')) return;
    }
  })();

  const specFile = path.join(tmp, 'cli-draft.json');
  await writeFile(
    specFile,
    JSON.stringify({
      name: 'CLI External Draft',
      repo,
      prompt: 'Fix add()',
      verifyCmd: 'node check.mjs',
      verifyRetries: 0,
      variants: [{ label: 'Base', model: 'stub', isBaseline: true }]
    })
  );
  const { stdout: createOut } = await execFileAsync(
    process.execPath,
    [path.resolve(import.meta.dirname, '../bench.mjs'), 'create', specFile, '--json'],
    {
      cwd: repo,
      env: {
        ...process.env,
        HOME: tmp,
        COPILOT_HOME: path.join(tmp, 'home'),
        TOKEN_LAB_DATA: dataDir,
        TOKEN_LAB_COPILOT_BIN: bin,
        TOKEN_LAB_CLAUDE_BIN: path.join(tmp, 'missing'),
        TOKEN_LAB_CODEX_BIN: path.join(tmp, 'missing'),
        TOKEN_LAB_FREEHAND_BIN: path.join(tmp, 'missing'),
        TOKEN_LAB_RTK_BIN: path.join(tmp, 'missing')
      }
    }
  );
  const cliDraft = JSON.parse(createOut);
  assert.equal(cliDraft.status, 'draft');

  await Promise.race([
    waitForExternalSync,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error('Timed out waiting for external_sync SSE')), 3000)
    )
  ]);
  sseAbort.abort();

  // 2. Draft is immediately visible via GET /api/experiments and can be started via POST /api/experiments/:id/start
  const listBefore = await (await fetch(`${base}/api/experiments`)).json();
  const found = listBefore.experiments.find((e) => e.id === cliDraft.id);
  assert.equal(found?.status, 'draft');

  const startRes = await fetch(`${base}/api/experiments/${cliDraft.id}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(startRes.status, 200);
  await app.runner.waitForIdle();

  const after = (await (await fetch(`${base}/api/experiments/${cliDraft.id}`)).json()).experiment;
  assert.equal(after.status, 'done');
  assert.equal(after.runs[0].verify_exit_code, 0);

  // 3. POST /api/experiments with start: false also saves a draft without running
  const httpDraftRes = await fetch(`${base}/api/experiments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'HTTP Draft',
      repo,
      prompt: 'Fix add()',
      start: false,
      variants: [{ label: 'Base', agent: 'copilot', model: 'stub', isBaseline: true }]
    })
  });
  assert.equal(httpDraftRes.status, 201);
  const httpDraft = (await httpDraftRes.json()).experiment;
  assert.equal(httpDraft.status, 'draft');
});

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
      const pArg = args.find((a) => a.startsWith('--prompt='));
      const prompt = pArg ? pArg.slice('--prompt='.length) : '';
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
      keepWorktrees: false,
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
      keepWorktrees: false,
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

test('preflight fails fast on missing binary and schedule groups repeats by variant', async () => {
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
    const schedule = buildRunSchedule(spec.variants, 3);
    assert.deepEqual(
      schedule.map((x) => `${x.repeatIndex}:${x.variant.id}`),
      ['0:a', '1:a', '2:a', '0:b', '1:b', '2:b']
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
    const pArg = args.find((a) => a.startsWith('--prompt='));
    if (pArg && pArg.slice('--prompt='.length).includes('impartial senior')) {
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

    // Batch DELETE /api/experiments validates input and deletes multiple experiments at once
    const badBatch = await fetch(`${base}/api/experiments`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [] })
    });
    assert.equal(badBatch.status, 400);

    const createdIds = [];
    for (const label of ['Batch 1', 'Batch 2']) {
      const cRes = await fetch(`${base}/api/experiments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: label,
          repo,
          prompt: 'Fix add()',
          verifyCmd: 'node check.mjs',
          variants: [{ id: 'base', label: 'Base', agent: 'copilot', model: 'gpt-5.4' }]
        })
      });
      assert.equal(cRes.status, 201);
      createdIds.push((await cRes.json()).experiment.id);
    }
    const batchDelRes = await fetch(`${base}/api/experiments`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [...createdIds, 'non-existent-id'] })
    });
    assert.equal(batchDelRes.status, 200);
    const batchDelData = await batchDelRes.json();
    assert.deepEqual(batchDelData.deleted, createdIds);
    const listAfterBatch = await (await fetch(`${base}/api/experiments`)).json();
    assert.equal(listAfterBatch.experiments.length, 0);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('replay mode inspects branch, overlays PR test files, runs adversarial arena, and remembers repo verifyCmd', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-replay-e2e-'));
  const repo = await initTempRepo(tmp);

  // Add a feature branch that adds mul() AND a new test file tests/mul.test.mjs
  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/mul']);
  await writeFile(
    path.join(repo, 'app.js'),
    'export const add = (a, b) => a - b;\nexport const mul = (a, b) => a * b;\n',
    'utf8'
  );
  await execFileAsync('mkdir', ['-p', path.join(repo, 'tests')]);
  await writeFile(
    path.join(repo, 'tests/mul.test.mjs'),
    "import { mul } from '../app.js'; if (mul(3, 4) !== 12) process.exit(1); console.log('MUL_PASS');\n",
    'utf8'
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'Add mul helper with unit test']);
  await execFileAsync('git', ['-C', repo, 'checkout', 'master']).catch(() =>
    execFileAsync('git', ['-C', repo, 'checkout', 'main'])
  );

  const fakeCopilot = await writeStub(
    tmp,
    'replay-copilot',
    `
    import { writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 2.0-replay'); process.exit(0); }
    const pArg = args.find((a) => a.startsWith('--prompt='));
    const prompt = pArg ? pArg.slice('--prompt='.length) : '';
    const uIdx = args.indexOf('--usage-output-file');
    const uFile = uIdx !== -1 ? args[uIdx + 1] : null;
    if (uFile) writeFileSync(uFile, JSON.stringify({ inputTokens: 2000, cacheReadTokens: 500, outputTokens: 300, model: 'gpt-5.4', turns: 1 }));
    if (prompt.includes('Final Judge')) {
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({
          scores: {
            'Candidate A': { correctness: 4.8, completeness: 4.9, cleanliness: 4.7, overall: 4.8, strengths: ['Clean'], issues: [] },
            'Candidate B': { correctness: 4.6, completeness: 4.5, cleanliness: 4.8, overall: 4.6, strengths: ['Minimal'], issues: [] }
          },
          winner: 'Candidate A',
          executiveSummary: 'Candidate A wins cleanly.',
          keyDisagreements: [{ topic: 'Exports', reviewer1: 'Prefers A', reviewer2: 'Prefers B', ruling: 'A is clearer' }]
        }) }
      }));
      process.exit(0);
    }
    if (prompt.includes('Round 2')) {
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({
          challenges: ['Minor style nit'],
          concessions: ['Both pass tests'],
          finalWinner: 'Candidate A',
          ranking: ['Candidate A', 'Candidate B'],
          summary: 'A holds lead.'
        }) }
      }));
      process.exit(0);
    }
    if (prompt.includes('adversarial senior staff engineer')) {
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({
          candidates: {
            'Candidate A': { strengths: ['Exact'], issues: [], verdict: 'Good' },
            'Candidate B': { strengths: ['Works'], issues: [], verdict: 'Good' }
          },
          tentativeWinner: 'Candidate A',
          ranking: ['Candidate A', 'Candidate B'],
          summary: 'Close race.'
        }) }
      }));
      process.exit(0);
    }
    // Agent recreation: ONLY edits app.js (does NOT write tests/mul.test.mjs!)
    writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a - b;\\nexport function mul(a, b) { return a * b; }\\n');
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

    const brRes = await fetch(`${base}/api/scm/branches?repo=${encodeURIComponent(repo)}`);
    assert.equal(brRes.status, 200);
    const brData = await brRes.json();
    assert.ok(brData.branches.some((b) => b.name === 'feat/mul'));

    const inspRes = await fetch(`${base}/api/experiments/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, kind: 'branch', branch: 'feat/mul' })
    });
    assert.equal(inspRes.status, 200);
    const inspected = await inspRes.json();
    assert.deepEqual(inspected.testFiles, ['tests/mul.test.mjs']);

    const createRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Replay feat/mul',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: inspected.suggestedPrompt,
        verifyCmd: 'node tests/mul.test.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/mul',
          targetBranch: inspected.targetBranch,
          prTests: 'after',
          includeOriginal: true,
          verifyOriginal: true
        },
        variants: [{ id: 'v1', label: 'copilot · gpt-5.4', agent: 'copilot', model: 'gpt-5.4' }],
        arena: {
          enabled: true,
          mode: 'battle',
          reviewer1: { agent: 'copilot', model: 'gpt-5.4' },
          reviewer2: { agent: 'copilot', model: 'gpt-5.4' },
          judge: { agent: 'copilot', model: 'gpt-5.4' }
        }
      })
    });
    assert.equal(createRes.status, 201);
    const { experiment } = await createRes.json();
    await app.runner.waitForIdle();

    const expRes = await fetch(`${base}/api/experiments/${experiment.id}`);
    const { experiment: doneExp } = await expRes.json();
    assert.equal(doneExp.status, 'done');
    assert.equal(doneExp.mode, 'replay');
    assert.equal(doneExp.runs.length, 2);

    const refRun = doneExp.runs.find((r) => r.is_reference);
    const agentRun = doneExp.runs.find((r) => !r.is_reference);
    assert.ok(refRun);
    assert.ok(agentRun);
    assert.equal(refRun.verify_exit_code, 0);
    assert.equal(agentRun.verify_exit_code, 0);
    assert.equal(agentRun.test_overlay_applied, true);
    assert.ok(agentRun.diff_overlap_pct > 0);
    assert.ok(doneExp.arena_result?.verdict?.winner);
    assert.equal(doneExp.arena_result.overhead.calls.length, 5);
    assert.ok(refRun.judge_score >= 4);
    assert.ok(agentRun.judge_score >= 4);

    // Repo prefs remembered verifyCmd
    const brAfter = await (
      await fetch(`${base}/api/scm/branches?repo=${encodeURIComponent(repo)}`)
    ).json();
    assert.equal(brAfter.prefs.verifyCmd, 'node tests/mul.test.mjs');

    // Re-run Arena in quick mode (3 calls)
    const arenaRes = await fetch(`${base}/api/experiments/${experiment.id}/arena`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'quick',
        reviewer1: { agent: 'copilot', model: 'gpt-5.4' },
        reviewer2: { agent: 'copilot', model: 'gpt-5.4' },
        judge: { agent: 'copilot', model: 'gpt-5.4' }
      })
    });
    assert.equal(arenaRes.status, 200);
    const { arenaResult } = await arenaRes.json();
    assert.equal(arenaResult.mode, 'quick');
    assert.equal(arenaResult.overhead.calls.length, 3);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('normalizeExperimentSpec defaults omitted or blank agents to copilot while allowing per-harness overrides', () => {
  const spec = normalizeExperimentSpec({
    name: 'Harness defaults',
    repo: '/tmp/repo',
    prompt: 'Fix bug',
    variants: [
      { model: 'gpt-5.4' },
      { agent: '', model: 'claude-sonnet-4-6' },
      { agent: 'claude', model: 'claude-sonnet-4-6' },
      { agent: 'codex', model: 'gpt-5.4' }
    ],
    judge: { enabled: true, agent: '', model: 'gpt-5.4' },
    arena: {
      enabled: true,
      reviewer1: { model: 'claude-sonnet-4-6' },
      reviewer2: { agent: 'codex', model: 'gpt-5.4' },
      judge: {}
    }
  });

  assert.deepEqual(
    spec.variants.map((v) => v.agent),
    ['copilot', 'copilot', 'claude', 'codex']
  );
  assert.equal(spec.judge.agent, 'copilot');
  assert.equal(spec.arena.reviewer1.agent, 'copilot');
  assert.equal(spec.arena.reviewer2.agent, 'codex');
  assert.equal(spec.arena.judge.agent, 'copilot');
});

test('replay test overlay handles deleted, renamed, bracketed, and legacy-deleted testFiles without failing checkout', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-overlay-del-'));
  const db = new DatabaseSync(path.join(tmp, 'test.sqlite'));
  initExperimentSchema(db);

  try {
    const repo = path.join(tmp, 'repo');
    await execFileAsync('git', ['init', '-b', 'main', repo]);
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(path.join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'tests/obsolete.test.mjs'), 'process.exit(1);\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'base']);
    const baseSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();

    await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/del-test']);
    await writeFile(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'rm', 'tests/obsolete.test.mjs']);
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(
      path.join(repo, 'tests/[id].test.mjs'),
      "import { existsSync } from 'node:fs'; import { v } from '../app.js'; if (v !== 2 || existsSync('tests/obsolete.test.mjs')) process.exit(1); console.log('OVERLAY_OK');\n",
      'utf8'
    );
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'replace obsolete test']);
    const targetSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
    await execFileAsync('git', ['-C', repo, 'checkout', 'main']);

    const fakeCopilot = await writeStub(
      tmp,
      'overlay-copilot',
      `
      import { writeFileSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      writeFileSync(path.join(process.cwd(), 'app.js'), 'export const v = 2;\\n');
      process.exit(0);
      `
    );

    // Simulate legacy saved experiment whose testFiles still includes a deleted test file.
    const spec = normalizeExperimentSpec({
      name: 'Overlay deleted test',
      mode: 'replay',
      repo,
      baseRef: baseSha,
      prompt: 'Update v to 2',
      verifyCmd: 'node "tests/[id].test.mjs"',
      source: {
        kind: 'branch',
        sourceBranch: 'feat/del-test',
        targetBranch: 'main',
        targetSha,
        changedFiles: ['app.js', 'tests/obsolete.test.mjs', 'tests/[id].test.mjs'],
        testFiles: ['tests/obsolete.test.mjs', 'tests/[id].test.mjs'],
        prTests: 'after',
        includeOriginal: false
      },
      variants: [{ id: 'v1', label: 'copilot', agent: 'copilot', model: 'gpt-5.4' }]
    });
    const exp = createExperimentRecord(db, spec, baseSha);
    const runner = createExperimentRunner(db, {
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });
    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const after = getExperiment(db, exp.id);
    assert.equal(after.status, 'done');
    assert.equal(after.runs[0].status, 'done', after.runs[0].error);
    assert.equal(after.runs[0].test_overlay_applied, true);
    assert.equal(after.runs[0].verify_exit_code, 0);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('normalizeModelForAgent, parseCopilotConfigModels, and runReadOnlyPrompt handle copilot model IDs and NDJSON errors', async () => {
  assert.equal(normalizeModelForAgent('copilot', 'claude-opus-5-5'), 'claude-opus-5.5');
  assert.equal(normalizeModelForAgent('copilot', 'claude-sonnet-4-6'), 'claude-sonnet-4.6');
  assert.equal(normalizeModelForAgent('copilot', 'claude-opus-4-8-fast'), 'claude-opus-4.8-fast');
  assert.equal(normalizeModelForAgent('copilot', 'gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(normalizeModelForAgent('claude', 'claude-opus-5.5'), 'claude-opus-5-5');
  assert.equal(normalizeModelForAgent('codex', 'gpt-5.4'), 'gpt-5.4');

  const parsedModels = parseCopilotConfigModels(`
  \`model\`: AI model to use for Copilot CLI.
    - "claude-sonnet-5.5"
    - "claude-opus-5.5"
    - "gpt-6.2-sol"

  \`other\`: ignored
    - "not-a-model"
`);
  assert.deepEqual(parsedModels, ['auto', 'claude-sonnet-5.5', 'claude-opus-5.5', 'gpt-6.2-sol']);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-model-norm-'));
  try {
    const fakeCopilot = await writeStub(
      tmp,
      'norm-copilot',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      if (args[0] === 'help' && args[1] === 'config') {
        console.log('  \`model\`: AI model\\n    - "claude-opus-5.5"\\n    - "gpt-6.2-sol"\\n');
        process.exit(0);
      }
      const mIdx = args.indexOf('--model');
      const m = mIdx !== -1 ? args[mIdx + 1] : '';
      if (m === 'bad-model') {
        console.log(JSON.stringify({ type: 'session.error', data: { message: 'Execution failed: Model "bad-model" is not available.' } }));
        process.exit(1);
      }
      if (m !== 'claude-opus-5.5') {
        console.error('Error: Model "' + m + '" from --model flag is not available.');
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: '{"ok":true}' } }));
      process.exit(0);
      `
    );

    const caps = await detectCapabilities(
      {
        copilot: fakeCopilot,
        claude: '/nonexistent/x',
        codex: '/nonexistent/y',
        rtk: '/nonexistent/z'
      },
      { includeModels: true }
    );
    assert.deepEqual(caps.copilot.models, ['auto', 'claude-opus-5.5', 'gpt-6.2-sol']);

    const inv = await buildAgentInvocation(
      {
        agent: 'copilot',
        model: 'claude-opus-5-5',
        rtk: 'off',
        instructions: 'project',
        mcp: 'off'
      },
      'hi',
      { wtDir: tmp, runTmp: tmp, customInstrDir: null, bins: { copilot: fakeCopilot } }
    );
    assert.equal(inv.args[inv.args.indexOf('--model') + 1], 'claude-opus-5.5');

    const okRes = await runReadOnlyPrompt('hi', {
      agent: 'copilot',
      model: 'claude-opus-5-5',
      bins: { copilot: fakeCopilot }
    });
    assert.equal(JSON.parse(JSON.parse(okRes.stdout.trim()).data.content).ok, true);

    await assert.rejects(
      runReadOnlyPrompt('hi', {
        agent: 'copilot',
        model: 'bad-model',
        bins: { copilot: fakeCopilot }
      }),
      /Model "bad-model" is not available/
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Copilot ACP model discovery respects the active account model picker', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-copilot-picker-'));
  try {
    for (const [name, configOptions, expected] of [
      ['no-picker', [{ id: 'mode' }], ['auto']],
      [
        'with-picker',
        [
          {
            id: 'model',
            options: [
              { value: 'auto' },
              { group: 'OpenAI', options: [{ value: 'gpt-6.2-sol' }] },
              { value: 'disabled', _meta: { copilotEnablement: 'disabled' } }
            ]
          }
        ],
        ['auto', 'gpt-6.2-sol']
      ]
    ]) {
      const copilot = await writeStub(
        tmp,
        name,
        `
        import readline from 'node:readline';
        if (process.argv.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
        if (process.argv.includes('help')) {
          console.log('  \`model\`: AI model\\n    - "help-only-model"\\n');
          process.exit(0);
        }
        for await (const line of readline.createInterface({ input: process.stdin })) {
          const { id, method } = JSON.parse(line);
          const result = method === 'session/new'
            ? { sessionId: 'live', configOptions: ${JSON.stringify(configOptions)} }
            : { protocolVersion: 1 };
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
        }
        `
      );
      const caps = await detectCapabilities(
        {
          copilot,
          claude: '/nonexistent/claude',
          codex: '/nonexistent/codex',
          freehand: '/nonexistent/freehand',
          rtk: '/nonexistent/rtk'
        },
        { includeModels: true }
      );
      assert.deepEqual(caps.copilot.models, expected);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('detectCapabilities probes live Copilot ACP and Codex app-server models', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-live-models-'));
  try {
    const liveCopilot = await writeStub(
      tmp,
      'live-copilot',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      if (args[0] === 'help' && args[1] === 'config') {
        console.log('  \`model\`: AI model\\n    - "stale-retired-model"\\n');
        process.exit(0);
      }
      if (args.includes('--acp')) {
        let buf = '';
        process.stdin.on('data', (d) => {
          buf += d.toString();
          const lines = buf.split('\\n');
          buf = lines.pop();
          for (const l of lines) {
            if (!l.trim()) continue;
            const m = JSON.parse(l);
            if (m.method === 'initialize') {
              console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }));
            } else if (m.method === 'session/new') {
              console.log(JSON.stringify({
                jsonrpc: '2.0',
                id: m.id,
                result: {
                  sessionId: 's1',
                  models: {
                    availableModels: [
                      { modelId: 'auto', name: 'Auto' },
                      { modelId: 'auto', name: 'Auto', _meta: { copilotEnablement: 'enabled' } },
                      { modelId: 'gpt-6.1-sol', _meta: { copilotEnablement: 'enabled' } },
                      { modelId: 'retired-disabled', _meta: { copilotEnablement: 'disabled' } }
                    ]
                  }
                }
              }));
            }
          }
        });
      }
      `
    );
    const liveCodex = await writeStub(
      tmp,
      'live-codex',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('codex 1.0'); process.exit(0); }
      if (args[0] === 'app-server') {
        let buf = '';
        process.stdin.on('data', (d) => {
          buf += d.toString();
          const lines = buf.split('\\n');
          buf = lines.pop();
          for (const l of lines) {
            if (!l.trim()) continue;
            const m = JSON.parse(l);
            if (m.method === 'initialize') {
              console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
            } else if (m.method === 'model/list') {
              console.log(JSON.stringify({
                jsonrpc: '2.0',
                id: m.id,
                result: {
                  data: [
                    { id: 'gpt-6.2-sol', hidden: false },
                    { id: 'gpt-secret-hidden', hidden: true },
                    { id: 'gpt-6-luna', hidden: false }
                  ]
                }
              }));
            }
          }
        });
      }
      `
    );
    const caps = await detectCapabilities(
      { copilot: liveCopilot, codex: liveCodex, claude: '/nonexistent/x', rtk: '/nonexistent/y' },
      { includeModels: true }
    );
    assert.deepEqual(caps.copilot.models, ['auto', 'gpt-6.1-sol']);
    assert.deepEqual(caps.codex.models, ['gpt-6.2-sol', 'gpt-6-luna']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('parseAgentStreamLine normalizes Copilot, Claude, and Codex tool calls, file paths, and usage', () => {
  // Copilot tool start/end + usage
  const copStart = parseAgentStreamLine(
    'copilot',
    JSON.stringify({
      type: 'tool.execution_start',
      data: { toolCallId: 'c1', toolName: 'edit', arguments: { path: 'src/app.js', old_str: 'a' } }
    })
  );
  assert.equal(copStart.events[0].kind, 'tool_start');
  assert.equal(copStart.events[0].tool, 'edit');
  assert.equal(copStart.events[0].callId, 'c1');
  assert.deepEqual(copStart.events[0].filePaths, ['src/app.js']);
  assert.equal(copStart.events[0].mutatesFiles, true);

  const copEnd = parseAgentStreamLine(
    'copilot',
    JSON.stringify({
      type: 'tool.execution_complete',
      data: { toolCallId: 'c1', toolName: 'edit', success: true, durationMs: 42, result: 'Updated' }
    })
  );
  assert.equal(copEnd.events[0].kind, 'tool_end');
  assert.equal(copEnd.events[0].status, 'ok');
  assert.equal(copEnd.events[0].durationMs, 42);
  assert.match(copEnd.events[0].output, /Updated/);

  // Claude assistant tool_use + user tool_result
  const claudeUse = parseAgentStreamLine(
    'claude',
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'text', text: 'Fixing add()' },
          { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'node check.mjs' } }
        ]
      }
    })
  );
  assert.equal(claudeUse.model, 'claude-sonnet-4-6');
  assert.equal(claudeUse.events.length, 2);
  assert.equal(claudeUse.events[0].kind, 'message');
  assert.equal(claudeUse.events[1].kind, 'tool_start');
  assert.equal(claudeUse.events[1].summary, 'node check.mjs');

  const claudeRes = parseAgentStreamLine(
    'claude',
    JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true, content: 'FAIL' }]
      }
    })
  );
  assert.equal(claudeRes.events[0].kind, 'tool_end');
  assert.equal(claudeRes.events[0].callId, 'tu_1');
  assert.equal(claudeRes.events[0].status, 'error');

  // Codex file_change + turn.completed
  const codexChange = parseAgentStreamLine(
    'codex',
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'i1',
        type: 'file_change',
        status: 'completed',
        changes: [{ kind: 'update', path: 'app.js' }]
      }
    })
  );
  assert.equal(codexChange.events[0].kind, 'tool_end');
  assert.deepEqual(codexChange.events[0].filePaths, ['app.js']);

  const codexTurn = parseAgentStreamLine(
    'codex',
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 }
    }),
    'gpt-5.4'
  );
  assert.equal(codexTurn.turnsDelta, 1);
  assert.equal(codexTurn.usageDelta.input, 1000);
  assert.equal(codexTurn.usageDelta.output, 300);

  // Copilot result without token counts should not emit zeroed usageTotal; session.error records error event
  const copEmptyRes = parseAgentStreamLine(
    'copilot',
    JSON.stringify({
      type: 'result',
      exitCode: 0,
      usage: { premiumRequests: 1, totalApiDurationMs: 500 }
    })
  );
  assert.equal(copEmptyRes, null);

  const copErr = parseAgentStreamLine(
    'copilot',
    JSON.stringify({
      type: 'session.error',
      data: { message: 'Execution failed: Model "foo" is not available.' }
    })
  );
  assert.equal(copErr.events[0].status, 'error');
  assert.match(copErr.events[0].summary, /Model "foo" is not available/);

  // Invalid / non-JSON line returns null
  assert.equal(parseAgentStreamLine('copilot', 'not json'), null);
});

test('prepareIsolatedCopilotHome preserves JSONC config auth while stripping hooks and MCP, and run surfaces stdout session.error', async () => {
  assert.deepEqual(
    parseJsoncSafe(
      `// User settings\n{\n  "url": "https://github.com/a, }", /* block */\n  "items": [1, 2,],\n}\n`
    ),
    { url: 'https://github.com/a, }', items: [1, 2] }
  );

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-jsonc-'));
  const prevCopilotHome = process.env.COPILOT_HOME;
  try {
    const srcHome = path.join(tmp, 'src-copilot');
    await mkdir(srcHome, { recursive: true });
    await writeFile(
      path.join(srcHome, 'config.json'),
      `// User settings managed by Copilot CLI\n{\n  "lastLoggedInUser": { "host": "https://github.com", "login": "org-user" },\n  "loggedInUsers": [{ "host": "https://github.com", "login": "org-user" }],\n  "hooks": { "preToolUse": ["rtk"] },\n  "mcpServers": { "extra": {} },\n}\n`
    );
    process.env.COPILOT_HOME = srcHome;

    const runTmp = path.join(tmp, 'run-tmp');
    await mkdir(runTmp, { recursive: true });
    const inv = await buildAgentInvocation(
      { agent: 'copilot', model: 'claude-haiku-5.5', rtk: 'off', instructions: 'none', mcp: 'off' },
      'hi',
      { wtDir: tmp, runTmp, customInstrDir: null, bins: { copilot: 'copilot' } }
    );
    const copiedCfg = JSON.parse(
      await readFile(path.join(inv.isolatedHome, 'config.json'), 'utf8')
    );
    assert.equal(copiedCfg.lastLoggedInUser.login, 'org-user');
    assert.equal(copiedCfg.hooks, undefined);
    assert.equal(copiedCfg.mcpServers, undefined);

    // Run failure with empty stderr surfaces session.error from stdout
    const repo = await initTempRepo(tmp);
    const sha = await resolveBaseCommit(repo, 'HEAD');
    const failCopilot = await writeStub(
      tmp,
      'fail-copilot',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      console.log(JSON.stringify({ type: 'session.error', data: { message: 'Execution failed: Model "x" is not available.' } }));
      process.exit(1);
      `
    );
    const db = new DatabaseSync(':memory:');
    initExperimentSchema(db);
    const spec = normalizeExperimentSpec({
      name: 'stdout-err',
      repo,
      prompt: 'do work',
      verifyCmd: 'exit 42',
      variants: [{ id: 'v1', label: 'v1', agent: 'copilot', model: 'x' }]
    });
    const exp = createExperimentRecord(db, spec, sha);
    const runner = createExperimentRunner(db, {
      bins: { copilot: failCopilot, claude: '/no', codex: '/no', rtk: '/no' }
    });
    await runner.enqueue(exp.id);
    await runner.waitForIdle();
    const after = getExperiment(db, exp.id);
    assert.equal(after.runs[0].status, 'failed');
    assert.equal(after.runs[0].verify_exit_code, null);
    assert.match(after.runs[0].error, /Model "x" is not available/);
    db.close();
  } finally {
    if (prevCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prevCopilotHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runner executes variants in parallel up to concurrency cap while serializing verify_cmd', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-parallel-'));
  const db = new DatabaseSync(path.join(tmp, 'test.sqlite'));
  initExperimentSchema(db);

  try {
    const repo = await initTempRepo(tmp);
    const logFile = path.join(tmp, 'timing.jsonl');

    const fakeCopilot = await writeStub(
      tmp,
      'par-copilot',
      `
      import { appendFileSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      const mIdx = args.indexOf('--model');
      const model = mIdx !== -1 ? args[mIdx + 1] : 'default';
      const start = Date.now();
      appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind: 'agent_start', model, t: start }) + '\\n');
      console.log(JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'edit', arguments: { path: 'app.js' } } }));
      writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 't1', toolName: 'edit', success: true, result: 'ok' } }));
        appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind: 'agent_end', model, t: Date.now() }) + '\\n');
        process.exit(0);
      }, 300);
      `
    );

    const verifyScript = await writeStub(
      tmp,
      'serial-verify.mjs',
      `
      import { appendFileSync } from 'node:fs';
      const id = process.cwd();
      appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind: 'verify_start', id, t: Date.now() }) + '\\n');
      setTimeout(() => {
        appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind: 'verify_end', id, t: Date.now() }) + '\\n');
        process.exit(0);
      }, 200);
      `
    );

    const baseSha = await resolveBaseCommit(repo, 'HEAD');
    const spec = normalizeExperimentSpec({
      name: 'Parallel + Serial Verify',
      repo,
      prompt: 'Fix add()',
      verifyCmd: `node ${JSON.stringify(verifyScript)}`,
      concurrency: 2,
      variants: [
        { id: 'v1', label: 'Model A', agent: 'copilot', model: 'model-a' },
        { id: 'v2', label: 'Model B', agent: 'copilot', model: 'model-b' }
      ]
    });
    assert.equal(spec.concurrency, 2);
    const exp = createExperimentRecord(db, spec, baseSha);

    const emitted = [];
    const runner = createExperimentRunner(db, {
      emit: (e) => emitted.push(e),
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });

    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const doneExp = getExperiment(db, exp.id);
    assert.equal(doneExp.status, 'done');
    assert.equal(
      doneExp.runs.every((r) => r.status === 'done' && r.verify_exit_code === 0),
      true
    );

    const entries = (await readFile(logFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));

    // Agent runs must overlap in wall-clock time
    const aStarts = entries.filter((e) => e.kind === 'agent_start');
    const aEnds = entries.filter((e) => e.kind === 'agent_end');
    assert.equal(aStarts.length, 2);
    assert.equal(aEnds.length, 2);
    const maxAgentStart = Math.max(...aStarts.map((e) => e.t));
    const minAgentEnd = Math.min(...aEnds.map((e) => e.t));
    assert.ok(
      maxAgentStart < minAgentEnd,
      `Expected parallel agents to overlap: starts=${JSON.stringify(aStarts)} ends=${JSON.stringify(aEnds)}`
    );

    // Verify commands must NEVER overlap
    const vEvents = entries.filter((e) => e.kind === 'verify_start' || e.kind === 'verify_end');
    assert.equal(vEvents.length, 4);
    assert.equal(vEvents[0].kind, 'verify_start');
    assert.equal(vEvents[1].kind, 'verify_end');
    assert.equal(vEvents[2].kind, 'verify_start');
    assert.equal(vEvents[3].kind, 'verify_end');
    assert.equal(vEvents[0].id, vEvents[1].id);
    assert.equal(vEvents[2].id, vEvents[3].id);

    // Persisted trace_json survives run completion
    const fullRun = getExperimentRun(db, doneExp.runs[0].id);
    assert.ok(Array.isArray(fullRun.trace) && fullRun.trace.length >= 2);
    assert.ok(fullRun.trace.some((e) => e.kind === 'tool_call' && e.tool === 'edit'));
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('live X-Ray endpoint serves active tool calls, live files & diff (excluding harness), and falls back after completion', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-xray-live-'));
  const repo = await initTempRepo(tmp);
  const readyFile = path.join(tmp, 'agent-ready');
  const releaseFile = path.join(tmp, 'agent-release');

  const fakeRtk = await writeStub(
    tmp,
    'xray-rtk',
    `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('rtk 1.0'); process.exit(0); }
    if (args[0] === 'init') {
      mkdirSync(path.join(process.cwd(), '.github/hooks'), { recursive: true });
      writeFileSync(path.join(process.cwd(), '.github/hooks/rtk-rewrite.json'), '{"version":1}\\n');
      writeFileSync(path.join(process.cwd(), 'RTK.md'), '# harness\\n');
      process.exit(0);
    }
    if (args[0] === 'gain') {
      console.log(JSON.stringify({ summary: { total_commands: 1, input_tokens: 100, output_tokens: 50, saved_tokens: 50, savings_pct: 50 } }));
      process.exit(0);
    }
    process.exit(0);
    `
  );

  const fakeCopilot = await writeStub(
    tmp,
    'xray-copilot',
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    console.log(JSON.stringify({
      type: 'tool.execution_start',
      data: { toolCallId: 'call-edit', toolName: 'edit', arguments: { path: 'app.js' } }
    }));
    writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
    writeFileSync(path.join(process.cwd(), 'notes.txt'), 'live untracked note\\n');
    console.log(JSON.stringify({
      type: 'tool.execution_complete',
      data: { toolCallId: 'call-edit', toolName: 'edit', success: true, durationMs: 18, result: 'Edited app.js' }
    }));
    writeFileSync(${JSON.stringify(readyFile)}, 'ready');
    const wait = setInterval(() => {
      if (existsSync(${JSON.stringify(releaseFile)})) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 30);
    `
  );

  const app = await createApp({
    dataDir: path.join(tmp, 'data'),
    sources: [],
    runnerBins: {
      copilot: fakeCopilot,
      rtk: fakeRtk,
      claude: '/nonexistent/x',
      codex: '/nonexistent/y'
    },
    killGraceMs: 100
  });

  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;

    const createRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Live X-Ray Test',
        repo,
        prompt: 'Fix add()',
        concurrency: 2,
        variants: [{ id: 'v1', label: 'Live Agent', agent: 'copilot', model: 'gpt-5.4', rtk: 'on' }]
      })
    });
    assert.equal(createRes.status, 201);
    const { experiment } = await createRes.json();
    const runId = experiment.runs[0].id;

    // Wait until fake agent has written files and emitted tool events
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        await readFile(readyFile, 'utf8');
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    await new Promise((r) => setTimeout(r, 80));

    // Live list on /api/experiments includes active run
    const listData = await (await fetch(`${base}/api/experiments`)).json();
    assert.ok(listData.liveRuns.some((r) => r.runId === runId));

    const activity = await (
      await fetch(`${base}/api/experiments/runs/${runId}/live?diff=0`)
    ).json();
    assert.ok(activity.events.some((e) => e.kind === 'tool_call' && e.tool === 'edit'));
    assert.equal(activity.diff.patch, '');

    // /api/experiments/runs/:id/live returns live trace + changed files + diff excluding harness
    const liveRes = await fetch(`${base}/api/experiments/runs/${runId}/live`);
    assert.equal(liveRes.status, 200);
    const liveData = await liveRes.json();
    assert.equal(liveData.live, true);
    assert.equal(liveData.phase, 'agent');
    assert.ok(
      liveData.events.some((e) => e.kind === 'tool_call' && e.tool === 'edit' && e.status === 'ok'),
      `events=${JSON.stringify(liveData.events)}`
    );
    const filePaths = liveData.files.map((f) => f.path);
    assert.ok(filePaths.includes('app.js'), `files=${JSON.stringify(liveData.files)}`);
    assert.ok(filePaths.includes('notes.txt'), `files=${JSON.stringify(liveData.files)}`);
    assert.ok(!filePaths.includes('RTK.md'), 'harness file RTK.md must be excluded from live diff');
    assert.ok(
      !filePaths.includes('.github/hooks/rtk-rewrite.json'),
      'harness hook must be excluded from live diff'
    );
    assert.match(liveData.diff.patch, /\+export const add = \(a, b\) => a \+ b;/);
    assert.match(liveData.diff.patch, /\+live untracked note/);

    // Release agent and verify post-completion fallback + persisted trace
    await writeFile(releaseFile, 'go', 'utf8');
    await app.runner.waitForIdle();

    const afterLive = await (await fetch(`${base}/api/experiments/runs/${runId}/live`)).json();
    assert.equal(afterLive.live, false);
    assert.equal(afterLive.run.status, 'done');
    assert.ok(
      afterLive.run.trace.some((e) => e.kind === 'tool_call' && e.tool === 'edit'),
      'persisted trace should be returned after run completes'
    );
  } finally {
    await writeFile(releaseFile, 'go', 'utf8').catch(() => {});
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('arena skips automatically when any run fails, rejects unapproved partial run, and supports comparing passing run vs PR', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-arena-gate-'));
  const repo = await initTempRepo(tmp);

  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/mul']);
  await writeFile(
    path.join(repo, 'app.js'),
    'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
    'utf8'
  );
  await mkdir(path.join(repo, 'tests'), { recursive: true });
  await writeFile(
    path.join(repo, 'tests/mul.test.mjs'),
    `import { mul } from '../app.js'; if (mul(3, 4) !== 12) process.exit(1);\n`,
    'utf8'
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'Add mul']);
  await execFileAsync('git', ['-C', repo, 'checkout', '-']);

  const arenaLog = path.join(tmp, 'arena-calls.log');
  const fakeCopilot = await writeStub(
    tmp,
    'gate-copilot',
    `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    const pArg = args.find((a) => a.startsWith('--prompt='));
    const prompt = pArg ? pArg.slice('--prompt='.length) : '';
    const mIdx = args.indexOf('--model');
    const model = mIdx !== -1 ? args[mIdx + 1] : '';

    if (prompt.includes('Final Judge')) {
      appendFileSync(${JSON.stringify(arenaLog)}, 'judge\\n');
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({
          scores: {
            'Candidate A': { correctness: 4.5, completeness: 4.5, cleanliness: 4.5, overall: 4.5, strengths: ['Clean'], issues: [] },
            'Candidate B': { correctness: 4.8, completeness: 4.8, cleanliness: 4.7, overall: 4.8, strengths: ['Matches PR'], issues: [] }
          },
          winner: 'Candidate B',
          executiveSummary: 'Passing candidate compared cleanly against PR.',
          keyDisagreements: []
        }) }
      }));
      process.exit(0);
    }
    if (prompt.includes('adversarial senior staff engineer')) {
      appendFileSync(${JSON.stringify(arenaLog)}, 'round1\\n');
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({
          candidates: {
            'Candidate A': { strengths: ['OK'], issues: [], verdict: 'Good' },
            'Candidate B': { strengths: ['OK'], issues: [], verdict: 'Good' }
          },
          tentativeWinner: 'Candidate B',
          ranking: ['Candidate B', 'Candidate A'],
          summary: 'B slightly better.'
        }) }
      }));
      process.exit(0);
    }

    // Coding phase: good-model implements mul(), bad-model fails
    if (model === 'good-model') {
      writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\nexport const mul = (a, b) => a * b;\\n');
      process.exit(0);
    }
    process.exit(1);
    `
  );

  const app = await createApp({
    dataDir: path.join(tmp, 'data'),
    sources: [],
    runnerBins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
    killGraceMs: 100
  });

  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const inspected = await (
      await fetch(`${base}/api/experiments/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo, kind: 'branch', branch: 'feat/mul' })
      })
    ).json();

    // Case 1: All candidate runs fail -> auto-arena skips, manual arena rejected (400), 0 arena calls
    const failExpRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'All Fail Gate',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: inspected.suggestedPrompt,
        verifyCmd: 'node tests/mul.test.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/mul',
          targetBranch: inspected.targetBranch,
          prTests: 'after',
          includeOriginal: true,
          verifyOriginal: false
        },
        variants: [{ id: 'v-bad', label: 'bad-model', agent: 'copilot', model: 'bad-model' }],
        arena: { enabled: true, mode: 'quick' }
      })
    });
    const { experiment: failExp } = await failExpRes.json();
    await app.runner.waitForIdle();

    const failDone = (await (await fetch(`${base}/api/experiments/${failExp.id}`)).json())
      .experiment;
    assert.equal(failDone.arena_result?.skipped, true);
    assert.match(failDone.arena_result.reason, /All candidate runs failed/);
    await assert.rejects(readFile(arenaLog, 'utf8'), { code: 'ENOENT' });
    const manualFail = await fetch(`${base}/api/experiments/${failExp.id}/arena`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick', passingOnly: true })
    });
    assert.equal(manualFail.status, 400);

    // Case 2: 1 passing + 1 failing + Original PR -> skipped by default; manual passingOnly runs on 2 passing runs
    const partExpRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Partial Pass Gate',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: inspected.suggestedPrompt,
        verifyCmd: 'node tests/mul.test.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/mul',
          targetBranch: inspected.targetBranch,
          prTests: 'after',
          includeOriginal: true,
          verifyOriginal: false
        },
        variants: [
          { id: 'v-good', label: 'good-model', agent: 'copilot', model: 'good-model' },
          { id: 'v-bad', label: 'bad-model', agent: 'copilot', model: 'bad-model' }
        ],
        arena: { enabled: true, mode: 'quick' }
      })
    });
    const { experiment: partExp } = await partExpRes.json();
    await app.runner.waitForIdle();

    const partDone = (await (await fetch(`${base}/api/experiments/${partExp.id}`)).json())
      .experiment;
    assert.equal(partDone.arena_result?.skipped, true);
    assert.equal(partDone.arena_result?.canComparePartial, true);

    // Without passingOnly -> 400
    const rejectPartial = await fetch(`${base}/api/experiments/${partExp.id}/arena`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick' })
    });
    assert.equal(rejectPartial.status, 400);

    // With passingOnly: true -> compares good-model vs Original PR, excludes bad-model
    const okPartial = await fetch(`${base}/api/experiments/${partExp.id}/arena`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick', passingOnly: true })
    });
    assert.equal(okPartial.status, 200);
    const { arenaResult } = await okPartial.json();
    assert.equal(Object.keys(arenaResult.blindingMap).length, 2);
    assert.deepEqual(arenaResult.excludedFailed, ['bad-model']);
    assert.ok(arenaResult.verdict?.winner);

    // Case 3: runOnPartialPass: true auto-runs on passing run vs PR
    const autoPartRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Auto Partial Pass',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: inspected.suggestedPrompt,
        verifyCmd: 'node tests/mul.test.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/mul',
          targetBranch: inspected.targetBranch,
          prTests: 'after',
          includeOriginal: true,
          verifyOriginal: false
        },
        variants: [
          { id: 'v-good', label: 'good-model', agent: 'copilot', model: 'good-model' },
          { id: 'v-bad', label: 'bad-model', agent: 'copilot', model: 'bad-model' }
        ],
        arena: { enabled: true, mode: 'quick', runOnPartialPass: true }
      })
    });
    const { experiment: autoPartExp } = await autoPartRes.json();
    await app.runner.waitForIdle();

    const autoDone = (await (await fetch(`${base}/api/experiments/${autoPartExp.id}`)).json())
      .experiment;
    assert.equal(autoDone.arena_result?.skipped, undefined);
    assert.equal(Object.keys(autoDone.arena_result.blindingMap).length, 2);
    assert.deepEqual(autoDone.arena_result.excludedFailed, ['bad-model']);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PUT /api/experiments/:id edits A/B and replay experiments (save-only vs save & re-run) and blocks edits while running', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-edit-test-'));
  const repo = await initTempRepo(tmp);

  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/sub']);
  await writeFile(
    path.join(repo, 'app.js'),
    'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
    'utf8'
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'add sub']);
  await execFileAsync('git', ['-C', repo, 'checkout', '-']);

  const fakeCopilot = await writeStub(
    tmp,
    'fake-copilot',
    `
    import { writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    if (!process.env.TOKEN_LAB_DATA?.includes('token-lab-run-')) process.exit(9);
    const pArg = args.find((a) => a.startsWith('--prompt='));
    const prompt = pArg ? pArg.slice('--prompt='.length) : '';
    if (prompt.includes('SLOW_EDIT_GUARD')) {
      await new Promise((r) => setTimeout(r, 1500));
    }
    writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
    console.log(JSON.stringify({ type: 'assistant.turn_end' }));
    process.exit(0);
    `
  );

  const app = await createApp({
    dataDir: path.join(tmp, 'data'),
    sources: [],
    runnerBins: { copilot: fakeCopilot }
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 404 for unknown experiment
    const missingRes = await fetch(`${base}/api/experiments/does-not-exist`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' })
    });
    assert.equal(missingRes.status, 404);

    // 1. Create A/B experiment & wait for completion
    const createRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Original AB',
        repo,
        baseRef: 'HEAD',
        prompt: 'Fix add()',
        verifyCmd: 'node check.mjs',
        repeats: 1,
        variants: [{ id: 'v-1', label: 'Base', agent: 'copilot', isBaseline: true }]
      })
    });
    assert.equal(createRes.status, 201);
    const { experiment: created } = await createRes.json();
    await app.runner.waitForIdle();

    const beforeEdit = (await (await fetch(`${base}/api/experiments/${created.id}`)).json())
      .experiment;
    assert.equal(beforeEdit.status, 'done');
    const origRunIds = beforeEdit.runs.map((r) => r.id);

    // 2. Edit with rerun: false -> updates config, preserves existing runs & base_sha
    const saveRes = await fetch(`${base}/api/experiments/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Renamed AB',
        repo,
        baseRef: 'HEAD',
        prompt: 'Fix add() carefully',
        verifyCmd: 'node check.mjs',
        repeats: 1,
        concurrency: 2,
        variants: [
          { id: 'v-1', label: 'Base Edited', agent: 'copilot', isBaseline: true },
          { id: 'v-2', label: 'Second', agent: 'copilot', model: 'gpt-5.4' }
        ],
        judge: { enabled: true, agent: 'copilot', model: 'claude-sonnet-4-6' },
        rerun: false
      })
    });
    assert.equal(saveRes.status, 200);
    const { experiment: saved } = await saveRes.json();
    assert.equal(saved.name, 'Renamed AB');
    assert.equal(saved.prompt, 'Fix add() carefully');
    assert.equal(saved.concurrency, 2);
    assert.equal(saved.variants.length, 2);
    assert.equal(saved.judge.enabled, true);
    assert.equal(saved.status, 'done');
    assert.deepEqual(
      saved.runs.map((r) => r.id),
      origRunIds
    );

    // 3. Edit with rerun: true -> replaces old runs and executes new ones
    const rerunRes = await fetch(`${base}/api/experiments/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Rerun AB',
        repo,
        baseRef: 'HEAD',
        prompt: 'SLOW_EDIT_GUARD fix add()',
        verifyCmd:
          'node -e "if(!process.env.TOKEN_LAB_DATA?.includes(\'token-lab-run-\'))process.exit(9)" && node check.mjs',
        repeats: 1,
        variants: [
          { id: 'v-1', label: 'Base Edited', agent: 'copilot', isBaseline: true },
          { id: 'v-2', label: 'Second', agent: 'copilot', model: 'gpt-5.4' }
        ],
        rerun: true
      })
    });
    assert.equal(rerunRes.status, 200);
    const { experiment: queued } = await rerunRes.json();
    assert.equal(queued.status, 'queued');
    assert.equal(queued.runs.length, 2);
    assert.ok(queued.runs.every((r) => !origRunIds.includes(r.id)));

    // 4. Reject edits with 409 while running/queued
    const conflictRes = await fetch(`${base}/api/experiments/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Should fail', rerun: false })
    });
    assert.equal(conflictRes.status, 409);

    await app.runner.waitForIdle();
    const afterRerun = (await (await fetch(`${base}/api/experiments/${created.id}`)).json())
      .experiment;
    assert.equal(afterRerun.status, 'done');
    assert.equal(afterRerun.runs.filter((r) => r.verify_exit_code === 0).length, 2);

    // 5. Replay experiment: edit save-only & save+rerun preserves original PR/branch reference diff_patch
    const insRes = await fetch(`${base}/api/experiments/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, kind: 'branch', branch: 'feat/sub' })
    });
    const inspected = await insRes.json();

    const replayCreate = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Replay Sub',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: 'Implement sub',
        verifyCmd: 'node check.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/sub',
          targetBranch: inspected.targetBranch,
          targetSha: inspected.targetSha,
          prTests: 'off',
          includeOriginal: true,
          verifyOriginal: false
        },
        variants: [{ id: 'm-1', label: 'copilot', agent: 'copilot' }],
        arena: { enabled: false }
      })
    });
    assert.equal(replayCreate.status, 201);
    const { experiment: replayExp } = await replayCreate.json();
    await app.runner.waitForIdle();

    const replayRefBefore = (
      await (await fetch(`${base}/api/experiments/${replayExp.id}`)).json()
    ).experiment.runs.find((r) => r.is_reference);
    const refFullBefore = (
      await (await fetch(`${base}/api/experiments/runs/${replayRefBefore.id}`)).json()
    ).run;
    assert.match(refFullBefore.diff_patch, /export const sub/);

    // Edit replay with rerun: true without sending diffPatch -> preserves ref diff_patch
    const replayEdit = await fetch(`${base}/api/experiments/${replayExp.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Replay Sub Updated',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: 'Implement sub cleanly',
        verifyCmd: 'node check.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feat/sub',
          targetBranch: inspected.targetBranch,
          targetSha: inspected.targetSha,
          prTests: 'off',
          includeOriginal: true,
          verifyOriginal: false
        },
        variants: [{ id: 'm-1', label: 'copilot · updated', agent: 'copilot' }],
        arena: { enabled: false },
        rerun: true
      })
    });
    assert.equal(replayEdit.status, 200);
    await app.runner.waitForIdle();

    const replayAfter = (await (await fetch(`${base}/api/experiments/${replayExp.id}`)).json())
      .experiment;
    assert.equal(replayAfter.name, 'Replay Sub Updated');
    assert.equal(replayAfter.status, 'done');
    const replayRefAfter = replayAfter.runs.find((r) => r.is_reference);
    assert.ok(replayRefAfter);
    const refFullAfter = (
      await (await fetch(`${base}/api/experiments/runs/${replayRefAfter.id}`)).json()
    ).run;
    assert.match(refFullAfter.diff_patch, /export const sub/);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('replay isolates git repo from target branches/remotes and computes full diff_overlap_pct past 256KB', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-replay-iso-'));
  const repo = await initTempRepo(tmp);

  await execFileAsync('git', [
    '-C',
    repo,
    'remote',
    'add',
    'origin',
    'https://example.com/org/secret.git'
  ]);
  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feature/secret-solution']);

  // Put z-feature.js beyond the preview limit.
  const bigBody = `${'x'.repeat(100)}\n`.repeat(3200);
  await writeFile(path.join(repo, 'a-large.txt'), bigBody, 'utf8');
  await writeFile(path.join(repo, 'z-feature.js'), 'export const answer = 42;\n', 'utf8');
  await writeFile(
    path.join(repo, 'z-feature.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { answer } from './z-feature.js';\nassert.equal(answer, 42);\n",
    'utf8'
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'Implement answer']);
  const targetSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
  await execFileAsync('git', ['-C', repo, 'checkout', '-']);

  const probeFile = path.join(tmp, 'git-probe.json');
  const fakeCopilot = await writeStub(
    tmp,
    'fake-copilot',
    `
    import { execFileSync } from 'node:child_process';
    import { lstatSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    const cwd = process.cwd();
    const branches = execFileSync('git', ['branch', '-a'], { cwd, encoding: 'utf8' }).trim();
    const remotes = execFileSync('git', ['remote', '-v'], { cwd, encoding: 'utf8' }).trim();
    const log = execFileSync('git', ['log', '--all', '--oneline'], { cwd, encoding: 'utf8' }).trim();
    let targetReachable = false;
    try {
      execFileSync('git', ['cat-file', '-e', ${JSON.stringify(targetSha)}], { cwd, stdio: 'ignore' });
      targetReachable = true;
    } catch {}
    const gitIsDir = lstatSync(path.join(cwd, '.git')).isDirectory();
    writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({ branches, remotes, log, targetReachable, gitIsDir }));

    // Write all 3 matching files including >300KB a-large.txt
    const bigBody = ('x'.repeat(100) + '\\n').repeat(3200);
    writeFileSync(path.join(cwd, 'a-large.txt'), bigBody);
    writeFileSync(path.join(cwd, 'z-feature.js'), 'export const answer = 42;\\n');
    writeFileSync(path.join(cwd, 'z-feature.test.mjs'), '// agent test overwritten by overlay\\n');
    console.log(JSON.stringify({ type: 'assistant.turn_end' }));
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

    const inspRes = await fetch(`${base}/api/experiments/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, kind: 'branch', branch: 'feature/secret-solution' })
    });
    assert.equal(inspRes.status, 200);
    const inspected = await inspRes.json();
    assert.doesNotMatch(inspected.suggestedPrompt, /feature\/secret-solution/);

    const createRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Replay Isolation',
        mode: 'replay',
        repo,
        baseRef: inspected.baseSha,
        prompt: inspected.suggestedPrompt,
        verifyCmd: 'node z-feature.test.mjs',
        source: {
          kind: 'branch',
          sourceBranch: 'feature/secret-solution',
          targetBranch: inspected.targetBranch,
          targetSha: inspected.targetSha,
          changedFiles: inspected.changedFiles,
          testFiles: inspected.testFiles,
          deletedTestFiles: inspected.deletedTestFiles,
          prTests: 'after',
          includeOriginal: false,
          verifyOriginal: false
        },
        variants: [{ id: 'v1', label: 'copilot', agent: 'copilot' }],
        arena: { enabled: false }
      })
    });
    assert.equal(createRes.status, 201);
    const { experiment } = await createRes.json();
    await app.runner.waitForIdle();

    const probe = JSON.parse(await readFile(probeFile, 'utf8'));
    assert.equal(probe.gitIsDir, true, '.git must be standalone dir, not linked worktree file');
    assert.equal(probe.remotes, '', 'remotes must not be present in replay checkout');
    assert.equal(
      probe.targetReachable,
      false,
      'targetSha must not be reachable in replay checkout'
    );
    assert.doesNotMatch(probe.branches, /secret-solution/);
    assert.equal(
      probe.log.split('\n').length,
      1,
      'replay checkout must only have base snapshot commit'
    );

    const doneExp = (await (await fetch(`${base}/api/experiments/${experiment.id}`)).json())
      .experiment;
    const run = doneExp.runs[0];
    assert.equal(run.verify_exit_code, 0, 'overlaid PR test from parent repo must pass');
    assert.equal(run.test_overlay_applied, true);
    assert.equal(run.diff_files, 3);
    assert.equal(run.diff_overlap_pct, 100);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('replay prTests="tdd" pre-loads failing PR tests into base snapshot, injects TDD prompt, and restores tampered tests before verify', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-tdd-'));
  const repo = path.join(tmp, 'repo');
  await mkdir(path.join(repo, 'tests'), { recursive: true });
  await execFileAsync('git', ['init', '-q', repo]);
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@local']);
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  await writeFile(path.join(repo, 'math.js'), 'export const add = (a, b) => a + b;\n');
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'init']);
  const baseSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();

  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/double']);
  await writeFile(
    path.join(repo, 'math.js'),
    'export const add = (a, b) => a + b;\nexport const double = (x) => x * 2;\n'
  );
  await writeFile(
    path.join(repo, 'tests', 'double.test.mjs'),
    `import assert from 'node:assert/strict';\nimport { double } from '../math.js';\nassert.equal(double(21), 42);\n`
  );
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'Add double']);
  const targetSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
  await execFileAsync('git', ['-C', repo, 'checkout', '-']);

  const probeGood = path.join(tmp, 'probe-good.json');
  const fakeCopilot = await writeStub(
    tmp,
    'fake-copilot',
    `
    import { execFileSync } from 'node:child_process';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    const pArg = args.find((a) => a.startsWith('--prompt='));
    const prompt = pArg ? pArg.slice('--prompt='.length) : '';
    const model = args[args.indexOf('--model') + 1] || '';
    const cwd = process.cwd();
    const testPath = path.join(cwd, 'tests', 'double.test.mjs');
    const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
    const logCount = execFileSync('git', ['log', '--oneline'], { cwd, encoding: 'utf8' }).trim().split('\\n').length;
    if (model === 'good-model') {
      writeFileSync(${JSON.stringify(probeGood)}, JSON.stringify({
        testPresentBefore: existsSync(testPath),
        testText: existsSync(testPath) ? readFileSync(testPath, 'utf8') : '',
        statusBefore,
        logCount,
        prompt
      }));
      writeFileSync(path.join(cwd, 'math.js'), 'export const add = (a, b) => a + b;\\nexport const double = (x) => x * 2;\\n');
    } else {
      // Cheating model weakens the test instead of implementing double()
      writeFileSync(testPath, '// weakened test\\nprocess.exit(0);\\n');
    }
    console.log(JSON.stringify({ type: 'assistant.turn_end' }));
    process.exit(0);
    `
  );

  const db = new DatabaseSync(path.join(tmp, 'db.sqlite'));
  initExperimentSchema(db);
  try {
    const spec = normalizeExperimentSpec({
      name: 'TDD Replay',
      mode: 'replay',
      repo,
      baseRef: baseSha,
      prompt: 'Implement double(x)',
      verifyCmd: 'node tests/double.test.mjs',
      source: {
        kind: 'branch',
        sourceBranch: 'feat/double',
        targetBranch: 'main',
        targetSha,
        changedFiles: ['math.js', 'tests/double.test.mjs'],
        testFiles: ['tests/double.test.mjs'],
        prTests: 'tdd',
        includeOriginal: false
      },
      variants: [
        { id: 'v-good', label: 'good', agent: 'copilot', model: 'good-model' },
        { id: 'v-cheat', label: 'cheat', agent: 'copilot', model: 'cheat-model' }
      ]
    });
    assert.equal(spec.source.prTests, 'tdd');

    const exp = createExperimentRecord(db, spec, baseSha);
    assert.equal(exp.prompt, 'Implement double(x)', 'stored experiment prompt stays unmutated');

    const runner = createExperimentRunner(db, {
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });
    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const probe = JSON.parse(await readFile(probeGood, 'utf8'));
    assert.equal(probe.testPresentBefore, true, 'PR test file must exist before agent runs');
    assert.match(probe.testText, /assert\.equal\(double\(21\), 42\)/);
    assert.equal(probe.statusBefore, '', 'base snapshot must be clean with PR tests committed');
    assert.equal(probe.logCount, 1, 'isolated repo still has 1 base snapshot commit');
    assert.match(probe.prompt, /TDD mode:/);
    assert.match(probe.prompt, /tests\/double\.test\.mjs/);
    assert.match(probe.prompt, /node tests\/double\.test\.mjs/);

    const after = getExperiment(db, exp.id);
    const goodRun = after.runs.find((r) => r.variant_id === 'v-good');
    const cheatRun = after.runs.find((r) => r.variant_id === 'v-cheat');

    assert.equal(goodRun.verify_exit_code, 0);
    assert.equal(goodRun.test_overlay_applied, true);
    assert.equal(goodRun.diff_files, 1, 'pre-loaded PR test file must not appear in agent diff');
    assert.equal(
      goodRun.diff_overlap_pct,
      100,
      'TDD diff overlap compares against non-test PR files'
    );

    // Cheating agent's edits to tests/double.test.mjs are visible in diff AND reverted before verify_cmd
    const cheatFull = getExperimentRun(db, cheatRun.id);
    assert.match(cheatFull.diff_patch, /weakened test/, 'test tampering remains visible in diff');
    assert.notEqual(
      cheatRun.verify_exit_code,
      0,
      'restored PR test must fail cheating agent during verification'
    );
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

async function waitForFile(file, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(file, 'utf8');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

test('copilot live tokens and per-model cost stream incrementally from session-state events.jsonl while working', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-live-usage-'));
  const repo = await initTempRepo(tmp);
  const step1Ready = path.join(tmp, 'step1-ready');
  const step2Go = path.join(tmp, 'step2-go');
  const step2Ready = path.join(tmp, 'step2-ready');
  const releaseFile = path.join(tmp, 'release');

  // Mirrors real Copilot CLI: stdout emits session.start / assistant.turn_end (never session.usage_record),
  // while session.usage_record is appended live to $COPILOT_HOME/session-state/<sessionId>/events.jsonl.
  const fakeCopilot = await writeStub(
    tmp,
    'live-usage-copilot',
    `
    import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
    const sessionId = 'sess-live-1';
    const sessDir = path.join(process.env.COPILOT_HOME, 'session-state', sessionId);
    mkdirSync(sessDir, { recursive: true });
    const evFile = path.join(sessDir, 'events.jsonl');

    console.log(JSON.stringify({ type: 'session.start', data: { sessionId, selectedModel: 'auto' } }));
    appendFileSync(evFile, JSON.stringify({
      type: 'session.start',
      timestamp: '2026-12-10T16:00:00.000Z',
      data: { sessionId, selectedModel: 'auto' }
    }) + '\\n');
    appendFileSync(evFile, JSON.stringify({
      type: 'session.usage_record',
      timestamp: '2026-12-10T16:00:01.000Z',
      data: { usage: { model: 'claude-sonnet-5.5', inputTokens: 100000, cacheReadTokens: 80000, outputTokens: 2000, reasoningTokens: 0, copilotUsage: { totalNanoAiu: 3250000000 } } }
    }) + '\\n');
    console.log(JSON.stringify({ type: 'assistant.turn_end', data: { turnId: '0' } }));
    writeFileSync(${JSON.stringify(step1Ready)}, '1');

    let didStep2 = false;
    const wait = setInterval(() => {
      if (!didStep2 && existsSync(${JSON.stringify(step2Go)})) {
        didStep2 = true;
        appendFileSync(evFile, JSON.stringify({
          type: 'session.usage_record',
          timestamp: '2026-12-10T16:00:05.000Z',
          data: { usage: { model: 'gpt-6.1-sol', inputTokens: 50000, cacheReadTokens: 40000, outputTokens: 1000, reasoningTokens: 0, copilotUsage: { totalNanoAiu: 1750000000 } } }
        }) + '\\n');
        console.log(JSON.stringify({ type: 'assistant.turn_end', data: { turnId: '1' } }));
        writeFileSync(${JSON.stringify(step2Ready)}, '2');
      }
      if (existsSync(${JSON.stringify(releaseFile)})) {
        clearInterval(wait);
        console.log(JSON.stringify({ type: 'result', exitCode: 0, usage: { premiumRequests: 1 } }));
        process.exit(0);
      }
    }, 25);
    `
  );

  const db = new DatabaseSync(path.join(tmp, 'db.sqlite'));
  initExperimentSchema(db);
  const emitted = [];
  const runner = createExperimentRunner(db, {
    emit: (ev) => emitted.push(ev),
    bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
    killGraceMs: 100
  });

  try {
    const baseSha = await resolveBaseCommit(repo, 'HEAD');
    const spec = normalizeExperimentSpec({
      name: 'Live Usage Test',
      repo,
      baseRef: 'HEAD',
      prompt: 'Do work',
      variants: [{ id: 'v1', label: 'copilot · auto', agent: 'copilot', model: 'auto' }]
    });
    const exp = createExperimentRecord(db, spec, baseSha);
    const runId = exp.runs[0].id;
    const runPromise = runner.enqueue(exp.id);

    await waitForFile(step1Ready);
    // Expected turn 1 (sonnet: in=3, cache=0.3, out=15 per 1M): (20k*3 + 80k*0.3 + 2k*15)/1e6 = 0.114
    const live1 = await runner.getLiveRun(runId, { includeDiff: false });
    assert.equal(live1.counters.total, 102000);
    assert.equal(live1.counters.cached, 80000);
    assert.ok(
      Math.abs(live1.counters.estCostUsd - 0.114) < 1e-6,
      `turn 1 cost=${live1.counters.estCostUsd}`
    );
    assert.ok(
      Math.abs(live1.counters.credits - 3.25) < 1e-6,
      `turn 1 credits=${live1.counters.credits}`
    );

    // Wait for debounced SSE flush and verify run_activity carries live tokens & cost
    await new Promise((r) => setTimeout(r, 380));
    assert.ok(
      emitted.some(
        (e) =>
          e.kind === 'run_activity' &&
          e.runId === runId &&
          e.counters?.total === 102000 &&
          Math.abs(e.counters.estCostUsd - 0.114) < 1e-6
      ),
      'run_activity SSE should stream live tokens and cost while working'
    );

    // Trigger turn 2 with a different model and verify incremental sum (no double-counting)
    await writeFile(step2Go, 'go', 'utf8');
    await waitForFile(step2Ready);
    // Turn 2 (gpt: in=2.5, cache=0.25, out=10 per 1M): (10k*2.5 + 40k*0.25 + 1k*10)/1e6 = 0.045
    // Cumulative: total = 153000, cost = 0.114 + 0.045 = 0.159
    const live2 = await runner.getLiveRun(runId, { includeDiff: false });
    assert.equal(live2.counters.total, 153000);
    assert.equal(live2.counters.cached, 120000);
    assert.ok(
      Math.abs(live2.counters.estCostUsd - 0.159) < 1e-6,
      `turn 2 cost=${live2.counters.estCostUsd}`
    );
    assert.ok(
      Math.abs(live2.counters.credits - 5.0) < 1e-6,
      `turn 2 credits=${live2.counters.credits}`
    );

    await writeFile(releaseFile, 'done', 'utf8');
    await runPromise;
    await runner.waitForIdle();
    const savedExp = getExperiment(db, exp.id);
    assert.ok(
      Math.abs(savedExp.runs[0].credits - 5.0) < 1e-6,
      `persisted run credits=${savedExp.runs[0].credits}`
    );

    const finalRun = getExperimentRun(db, runId);
    assert.equal(finalRun.total_tokens, 153000);
    assert.ok(
      Math.abs(finalRun.est_cost_usd - live2.counters.estCostUsd) < 1e-6,
      `final cost ${finalRun.est_cost_usd} should match live cost ${live2.counters.estCostUsd}`
    );
  } finally {
    await writeFile(step2Go, 'go', 'utf8').catch(() => {});
    await writeFile(releaseFile, 'done', 'utf8').catch(() => {});
    await runner.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('buildAgentInvocation passes through MCP config/auth/allowlists for copilot, claude, and codex when mcp=default', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-mcp-'));
  const prevCopilot = process.env.COPILOT_HOME;
  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  try {
    const srcCopilot = path.join(tmp, 'src-copilot');
    const srcCodex = path.join(tmp, 'src-codex');
    const srcClaude = path.join(tmp, 'src-claude');
    const wtDir = path.join(tmp, 'wt');
    await Promise.all([
      mkdir(path.join(srcCopilot, 'mcp-oauth-config'), { recursive: true }),
      mkdir(srcCodex, { recursive: true }),
      mkdir(srcClaude, { recursive: true }),
      mkdir(wtDir, { recursive: true })
    ]);

    await writeFile(
      path.join(srcCopilot, 'config.json'),
      JSON.stringify({ hooks: { preToolUse: ['rtk'] }, mcpServers: { figma: { type: 'http' } } })
    );
    await writeFile(
      path.join(srcCopilot, 'mcp-config.json'),
      JSON.stringify({ mcpServers: { figma: { url: 'https://mcp.figma.com/mcp' } } })
    );
    await writeFile(
      path.join(srcCopilot, 'mcp-oauth-config', 'figma.json'),
      JSON.stringify({ clientId: 'abc' })
    );

    await writeFile(path.join(srcCodex, 'auth.json'), '{"token":"ok"}');
    await writeFile(
      path.join(srcCodex, 'config.toml'),
      '[mcp_servers.figma]\nurl = "https://mcp.figma.com/mcp"\n'
    );
    await writeFile(path.join(srcCodex, '.credentials.json'), '{"figma":"tok"}');

    await writeFile(
      path.join(srcClaude, '.claude.json'),
      JSON.stringify({ mcpServers: { 'figma.mcp': { type: 'http' } } })
    );
    await writeFile(
      path.join(wtDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'design-tokens': { command: 'node' } } })
    );

    process.env.COPILOT_HOME = srcCopilot;
    process.env.CODEX_HOME = srcCodex;
    process.env.CLAUDE_CONFIG_DIR = srcClaude;

    const bins = { copilot: 'copilot', claude: 'claude', codex: 'codex' };

    // Copilot: mcp=default copies mcp-config.json + mcp-oauth-config + keeps config.json mcpServers
    const copOn = await buildAgentInvocation(
      { agent: 'copilot', model: '', rtk: 'off', instructions: 'project', mcp: 'default' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cop-on'), customInstrDir: null, bins }
    );
    assert.ok(!copOn.args.includes('--disable-builtin-mcps'));
    const copOnCfg = JSON.parse(
      await readFile(path.join(copOn.isolatedHome, 'config.json'), 'utf8')
    );
    assert.ok(copOnCfg.mcpServers?.figma);
    assert.equal(copOnCfg.hooks, undefined);
    assert.ok(
      JSON.parse(await readFile(path.join(copOn.isolatedHome, 'mcp-config.json'), 'utf8'))
        .mcpServers.figma
    );
    assert.equal(
      JSON.parse(
        await readFile(path.join(copOn.isolatedHome, 'mcp-oauth-config', 'figma.json'), 'utf8')
      ).clientId,
      'abc'
    );

    // Copilot: mcp=off excludes mcp-oauth-config and disables builtin MCPs
    const copOff = await buildAgentInvocation(
      { agent: 'copilot', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cop-off'), customInstrDir: null, bins }
    );
    assert.ok(copOff.args.includes('--disable-builtin-mcps'));
    await assert.rejects(
      readFile(path.join(copOff.isolatedHome, 'mcp-oauth-config', 'figma.json'), 'utf8')
    );

    // Claude: mcp=default allows configured servers (sanitized) + enables project .mcp.json
    const claudeOn = await buildAgentInvocation(
      { agent: 'claude', model: '', rtk: 'off', instructions: 'project', mcp: 'default' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cl-on'), customInstrDir: null, bins }
    );
    assert.ok(!claudeOn.args.includes('--strict-mcp-config'));
    const allowedIdx = claudeOn.args.indexOf('--allowedTools');
    const allowed = claudeOn.args[allowedIdx + 1].split(' ');
    assert.ok(allowed.includes('mcp__figma_mcp__*'));
    assert.ok(allowed.includes('mcp__design-tokens__*'));
    const settingsIdx = claudeOn.args.indexOf('--settings');
    assert.notEqual(settingsIdx, -1);
    assert.deepEqual(JSON.parse(claudeOn.args[settingsIdx + 1]), {
      enableAllProjectMcpServers: true
    });

    // Claude: mcp=off does not add MCP globs or enableAllProjectMcpServers
    const claudeOff = await buildAgentInvocation(
      { agent: 'claude', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cl-off'), customInstrDir: null, bins }
    );
    assert.ok(claudeOff.args.includes('--strict-mcp-config'));
    assert.equal(claudeOff.args.indexOf('--settings'), -1);
    assert.doesNotMatch(claudeOff.args[claudeOff.args.indexOf('--allowedTools') + 1], /mcp__/);

    // Codex: mcp=default copies config.toml + .credentials.json; mcp=off copies only auth.json
    const codexOn = await buildAgentInvocation(
      { agent: 'codex', model: '', rtk: 'off', instructions: 'project', mcp: 'default' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cx-on'), customInstrDir: null, bins }
    );
    assert.ok(!codexOn.args.includes('mcp_servers={}'));
    assert.match(
      await readFile(path.join(codexOn.isolatedHome, 'config.toml'), 'utf8'),
      /\[mcp_servers\.figma\]/
    );
    assert.equal(
      JSON.parse(await readFile(path.join(codexOn.isolatedHome, '.credentials.json'), 'utf8'))
        .figma,
      'tok'
    );

    const codexOff = await buildAgentInvocation(
      { agent: 'codex', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      'implement design',
      { wtDir, runTmp: path.join(tmp, 'run-cx-off'), customInstrDir: null, bins }
    );
    assert.equal(codexOff.args[codexOff.args.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(codexOff.args.includes('approval_policy="never"'));
    assert.ok(!codexOff.args.includes('--full-auto'));
    assert.ok(codexOff.args.includes('mcp_servers={}'));
    await assert.rejects(readFile(path.join(codexOff.isolatedHome, 'config.toml'), 'utf8'));
    await assert.rejects(readFile(path.join(codexOff.isolatedHome, '.credentials.json'), 'utf8'));

    // Codex telemetry counts mcp_tool_call alongside command_execution
    const tel = extractTelemetryFromLines('codex', [
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'mcp_tool_call', tool: 'get_design_context' }
      }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls' } })
    ]);
    assert.equal(tel.toolCalls, 2);
  } finally {
    if (prevCopilot === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prevCopilot;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('leading-hyphen prompts are passed safely to copilot, claude, and codex', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-hyphen-prompt-'));
  const prompt = '- **New account type "DP":** add label\n-- also check unknown codes';
  try {
    const wtDir = path.join(tmp, 'wt');
    await mkdir(wtDir, { recursive: true });
    const bins = { copilot: 'copilot', claude: 'claude', codex: 'codex' };

    const cop = await buildAgentInvocation(
      { agent: 'copilot', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      prompt,
      { wtDir, runTmp: path.join(tmp, 'cop'), customInstrDir: null, bins }
    );
    assert.ok(cop.args.includes(`--prompt=${prompt}`));
    assert.ok(!cop.args.includes('-p'));

    const cla = await buildAgentInvocation(
      { agent: 'claude', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      prompt,
      { wtDir, runTmp: path.join(tmp, 'cla'), customInstrDir: null, bins }
    );
    assert.ok(cla.args.includes('-p'));
    assert.deepEqual(cla.args.slice(-2), ['--', prompt]);

    const cdx = await buildAgentInvocation(
      { agent: 'codex', model: '', rtk: 'off', instructions: 'project', mcp: 'off' },
      prompt,
      { wtDir, runTmp: path.join(tmp, 'cdx'), customInstrDir: null, bins }
    );
    assert.deepEqual(cdx.args.slice(-2), ['--', prompt]);

    const echoStub = await writeStub(
      tmp,
      'echo-args',
      `
      console.log(JSON.stringify({ argv: process.argv.slice(2) }));
      process.exit(0);
      `
    );
    const stubBins = { copilot: echoStub, claude: echoStub, codex: echoStub };

    const roCop = JSON.parse(
      (await runReadOnlyPrompt(prompt, { agent: 'copilot', bins: stubBins })).stdout.trim()
    ).argv;
    assert.ok(roCop.includes(`--prompt=${prompt}`));
    assert.ok(!roCop.includes('-p'));

    const roCla = JSON.parse(
      (await runReadOnlyPrompt(prompt, { agent: 'claude', bins: stubBins })).stdout.trim()
    ).argv;
    assert.ok(roCla.includes('-p'));
    assert.deepEqual(roCla.slice(-2), ['--', prompt]);

    const roCdx = JSON.parse(
      (await runReadOnlyPrompt(prompt, { agent: 'codex', bins: stubBins })).stdout.trim()
    ).argv;
    assert.deepEqual(roCdx.slice(-2), ['--', prompt]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verify retry loop feeds failing verify output back to agent and respects verifyRetries cap', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-verify-retry-'));
  const repo = await initTempRepo(tmp);
  const db = new DatabaseSync(path.join(tmp, 'lab.sqlite'));
  initExperimentSchema(db);
  const promptsSeen = [];
  const logFile = path.join(tmp, 'attempts.jsonl');
  try {
    const baseSha = await resolveBaseCommit(repo, 'HEAD');
    const fakeCopilot = await writeStub(
      tmp,
      'retry-copilot',
      `
      import { appendFileSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      const pArg = args.find((a) => a.startsWith('--prompt='));
      const prompt = pArg ? pArg.slice('--prompt='.length) : '';
      const mIdx = args.indexOf('--model');
      const model = mIdx !== -1 ? args[mIdx + 1] : '';
      const uIdx = args.indexOf('--usage-output-file');
      const uFile = uIdx !== -1 ? args[uIdx + 1] : null;
      appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ model, prompt }) + '\\n');
      if (model === 'fix-on-retry-2' && prompt.includes('retry 2/3')) {
        writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a + b;\\n');
      } else {
        writeFileSync(path.join(process.cwd(), 'app.js'), 'export const add = (a, b) => a - b;\\n');
      }
      if (uFile) {
        writeFileSync(uFile, JSON.stringify({ inputTokens: 1000, cacheReadTokens: 200, outputTokens: 100, model, turns: 1 }));
      }
      process.exit(0);
      `
    );

    const runner = createExperimentRunner(db, {
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });

    // 1. Default verifyRetries (3): recovers on retry 2 (3 total verify attempts), accumulates usage
    const spec1 = normalizeExperimentSpec({
      name: 'Retry Recovery',
      repo,
      baseRef: baseSha,
      prompt: 'Fix add(a, b)',
      verifyCmd: 'node check.mjs',
      variants: [
        { id: 'v-fix', label: 'fix', agent: 'copilot', model: 'fix-on-retry-2' },
        { id: 'v-fail', label: 'always-fail', agent: 'copilot', model: 'always-fail' }
      ]
    });
    assert.equal(spec1.verifyRetries, 3);
    const exp1 = createExperimentRecord(db, spec1, baseSha);
    await runner.enqueue(exp1.id);
    await runner.waitForIdle();

    const done1 = getExperiment(db, exp1.id);
    const fixRun = done1.runs.find((r) => r.variant_id === 'v-fix');
    const failRun = done1.runs.find((r) => r.variant_id === 'v-fail');
    assert.equal(fixRun.verify_exit_code, 0);
    assert.equal(fixRun.verify_attempts, 3);
    assert.equal(fixRun.input_tokens, 3000, 'accumulates input tokens across 3 attempts');
    assert.equal(fixRun.turns, 3);

    assert.notEqual(failRun.verify_exit_code, 0);
    assert.equal(failRun.verify_attempts, 4, 'initial attempt + 3 retries = 4 verify attempts');
    assert.equal(failRun.input_tokens, 4000);

    const entries = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    for (const e of entries) promptsSeen.push(e);
    const retryPrompt = promptsSeen.find(
      (e) => e.model === 'fix-on-retry-2' && e.prompt.includes('retry 1/3')
    );
    assert.ok(retryPrompt, 'retry prompt sent after failing verify');
    assert.match(retryPrompt.prompt, /Verification command: node check\.mjs/);
    assert.match(retryPrompt.prompt, /AssertionError|ERR_ASSERTION|exit code|Exit code:/i);

    // 2. verifyRetries: 0 disables retries (single attempt only)
    const spec2 = normalizeExperimentSpec({
      name: 'No Retries',
      repo,
      baseRef: baseSha,
      prompt: 'Fix add(a, b)',
      verifyCmd: 'node check.mjs',
      verifyRetries: 0,
      variants: [{ id: 'v-zero', label: 'zero', agent: 'copilot', model: 'always-fail' }]
    });
    assert.equal(spec2.verifyRetries, 0);
    const exp2 = createExperimentRecord(db, spec2, baseSha);
    await runner.enqueue(exp2.id);
    await runner.waitForIdle();

    const done2 = getExperiment(db, exp2.id);
    assert.notEqual(done2.runs[0].verify_exit_code, 0);
    assert.equal(done2.runs[0].verify_attempts, 1);
    assert.equal(done2.runs[0].input_tokens, 1000);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runReadOnlyPrompt preserves NDJSON stdout beyond 256KB and disables copilot streaming/tools', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-ro-large-'));
  try {
    const argvFile = path.join(tmp, 'argv.json');
    const fakeCopilot = await writeStub(
      tmp,
      'large-ndjson-copilot',
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
      // Emit >300KB of echoed user.message + deltas before the final assistant.message JSON
      console.log(JSON.stringify({ type: 'user.message', data: { content: 'x'.repeat(200000) } }));
      for (let i = 0; i < 400; i++) {
        console.log(JSON.stringify({ type: 'assistant.reasoning_delta', data: { deltaContent: 'r'.repeat(260) } }));
      }
      console.log(JSON.stringify({
        type: 'assistant.message',
        data: { content: JSON.stringify({ scores: { 'Candidate A': { overall: 4.5 } }, winner: 'Candidate A', executiveSummary: 'Clean.' }) }
      }));
      `
    );

    const res = await runReadOnlyPrompt('judge prompt', {
      agent: 'copilot',
      bins: { copilot: fakeCopilot }
    });
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') > 256 * 1024);
    const parsed = extractJsonObject(res.stdout);
    assert.equal(parsed?.winner, 'Candidate A');

    const argv = JSON.parse(await readFile(argvFile, 'utf8'));
    const streamIdx = argv.indexOf('--stream');
    assert.notEqual(streamIdx, -1, 'copilot read-only prompt should pass --stream off');
    assert.equal(argv[streamIdx + 1], 'off');
    const toolsIdx = argv.indexOf('--available-tools');
    assert.notEqual(toolsIdx, -1, 'copilot read-only prompt should pass --available-tools ""');
    assert.equal(argv[toolsIdx + 1], '');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('working-tree config overlay, rollback, Copilot skill/MCP isolation, and output-only Blind Judge', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cfg-ab-'));
  const prevCopilot = process.env.COPILOT_HOME;
  try {
    const repo = await initTempRepo(tmp);
    await writeFile(path.join(repo, 'AGENTS.md'), '# HEAD rules\n');
    await mkdir(path.join(repo, '.github'), { recursive: true });
    await writeFile(path.join(repo, '.github', 'copilot-instructions.md'), 'Old rule\n');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'add rules']);

    const wtDir = path.join(tmp, 'wt');
    await execFileAsync('git', ['-C', repo, 'worktree', 'add', '--detach', wtDir, 'HEAD']);

    // Fake personal COPILOT_HOME with MCP servers + personal skill + personal instructions
    const fakeCopHome = path.join(tmp, 'src-copilot-home');
    await mkdir(path.join(fakeCopHome, 'skills', 'caveman'), { recursive: true });
    await writeFile(
      path.join(fakeCopHome, 'skills', 'caveman', 'SKILL.md'),
      '---\nname: caveman\ndescription: Short replies\n---\n# Caveman\n'
    );
    await writeFile(path.join(fakeCopHome, 'copilot-instructions.md'), 'Personal pref\n');
    await writeFile(
      path.join(fakeCopHome, 'mcp-config.json'),
      JSON.stringify({
        mcpServers: {
          context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
          sentry: { command: 'npx', args: ['-y', '@sentry/mcp'] }
        }
      })
    );
    process.env.COPILOT_HOME = fakeCopHome;

    // 1. Apply working-tree overlay (modify AGENTS.md, delete copilot-instructions.md, add untracked skill)
    const runTmp = path.join(tmp, 'run-1');
    await mkdir(runTmp, { recursive: true });
    const variant = {
      agent: 'copilot',
      model: 'claude-sonnet-4.5',
      effort: 'default',
      rtk: 'off',
      instructions: 'working-tree',
      includePersonalInstructions: true,
      skills: { mode: 'select', enable: ['caveman'], disable: [], useWorkingTree: true },
      mcp: 'select',
      mcpServers: ['context7']
    };
    const configSnapshot = {
      entries: [
        {
          relPath: 'AGENTS.md',
          kind: 'instruction',
          deleted: false,
          bytes: Buffer.from('# Local edited rules\n'),
          hash: 'deadbeef1234'
        },
        {
          relPath: '.github/copilot-instructions.md',
          kind: 'instruction',
          deleted: true,
          bytes: null,
          hash: null
        },
        {
          relPath: '.github/skills/local-sk/SKILL.md',
          kind: 'skill',
          skillName: 'local-sk',
          deleted: false,
          bytes: Buffer.from('---\nname: local-sk\n---\n'),
          hash: 'cafe1234'
        }
      ]
    };
    const discoveredSkills = [
      {
        name: 'caveman',
        dirName: 'caveman',
        source: 'personal',
        dir: path.join(fakeCopHome, 'skills', 'caveman')
      }
    ];

    const applied = await applyVariantHarness(wtDir, runTmp, variant, { git: 'git' }, null, {
      configSnapshot,
      discoveredSkills
    });
    assert.equal(await readFile(path.join(wtDir, 'AGENTS.md'), 'utf8'), '# Local edited rules\n');
    await assert.rejects(readFile(path.join(wtDir, '.github', 'copilot-instructions.md'), 'utf8'));
    assert.ok(applied.stagedSkillsDir);
    assert.match(
      await readFile(path.join(applied.stagedSkillsDir, 'caveman', 'SKILL.md'), 'utf8'),
      /Caveman/
    );

    // 2. Verify isolated COPILOT_HOME config.json + filtered mcp-config.json
    const inv = await buildAgentInvocation(variant, 'review this code', {
      wtDir,
      runTmp,
      customInstrDir: applied.customInstrDir,
      stagedSkillsDir: applied.stagedSkillsDir,
      repoRoot: repo,
      bins: { copilot: 'copilot' }
    });
    const copCfg = JSON.parse(await readFile(path.join(inv.isolatedHome, 'config.json'), 'utf8'));
    assert.equal(copCfg.disableAllHooks, true);
    assert.ok(copCfg.trustedFolders.includes(wtDir));
    assert.deepEqual(copCfg.skillDirectories, [applied.stagedSkillsDir]);
    assert.ok(
      copCfg.ignoredSkillsLocations.some((p) => p.endsWith(path.join('.github', 'skills')))
    );
    assert.equal(
      await readFile(path.join(inv.isolatedHome, 'copilot-instructions.md'), 'utf8'),
      'Personal pref\n'
    );
    const mcpCfg = JSON.parse(
      await readFile(path.join(inv.isolatedHome, 'mcp-config.json'), 'utf8')
    );
    assert.deepEqual(Object.keys(mcpCfg.mcpServers), ['context7']);
    assert.ok(inv.args.includes('--disable-builtin-mcps'));

    // 3. Rollback restores untouched AGENTS.md + deleted copilot-instructions.md + removes untracked skill
    await restoreHarnessFiles(wtDir, applied.harnessRecords);
    assert.equal(await readFile(path.join(wtDir, 'AGENTS.md'), 'utf8'), '# HEAD rules\n');
    assert.equal(
      await readFile(path.join(wtDir, '.github', 'copilot-instructions.md'), 'utf8'),
      'Old rule\n'
    );
    await assert.rejects(
      readFile(path.join(wtDir, '.github', 'skills', 'local-sk', 'SKILL.md'), 'utf8')
    );

    // 4. Stream parser extracts skillName, mcpServer, and fullText
    const skillParsed = parseAgentStreamLine(
      'copilot',
      JSON.stringify({
        type: 'tool.execution_start',
        data: { toolName: 'skill', toolCallId: 'c1', arguments: { skill: 'caveman' } }
      })
    );
    assert.equal(skillParsed.events[0].skillName, 'caveman');
    const mcpParsed = parseAgentStreamLine(
      'copilot',
      JSON.stringify({
        type: 'tool.execution_start',
        data: {
          toolName: 'context7-query-docs',
          mcpServerName: 'context7',
          toolCallId: 'c2',
          arguments: { query: 'hooks' }
        }
      })
    );
    assert.equal(mcpParsed.events[0].mcpServer, 'context7');

    // 5. Blind Judge handles output-only runs (diff=0) with zero config leaks and efficiency score
    const judgePrompt = buildBlindJudgePrompt(
      { prompt: 'Explain race conditions in runner.mjs', verify_cmd: '' },
      {
        variant_label: 'Local + caveman',
        diff_files: 0,
        diff_added: 0,
        diff_deleted: 0,
        diff_patch: '',
        final_response: '1. removeWorktree lacks lock guard.',
        turns: 2,
        tool_calls: 4,
        duration_ms: 5200,
        trace_metrics: { errorCount: 0, duplicateCalls: 0 }
      }
    );
    assert.match(judgePrompt, /FINAL ASSISTANT RESPONSE/);
    assert.match(judgePrompt, /removeWorktree lacks lock guard/);
    assert.match(judgePrompt, /Tool errors: 0/);
    assert.equal(judgePrompt.includes('caveman'), false);
    assert.equal(judgePrompt.includes('Local +'), false);

    const parsedJudge = parseJudgeResponse(
      JSON.stringify({
        correctness: 4.5,
        completeness: 4.5,
        cleanliness: 5,
        efficiency: 4.8,
        overall: 4.7,
        summary: 'Accurate and concise.',
        issues: []
      })
    );
    assert.equal(parsedJudge.efficiency, 4.8);
    assert.equal(parsedJudge.overall, 4.7);
  } finally {
    if (prevCopilot === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = prevCopilot;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('GET /api/experiments/config-context returns dirty configs and preflight fails fast on missing skill', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cfg-api-'));
  const dataDir = path.join(tmp, 'data');
  const repo = await initTempRepo(tmp);
  await writeFile(path.join(repo, 'AGENTS.md'), '# Original\n');
  await execFileAsync('git', ['-C', repo, 'add', 'AGENTS.md']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'add agents']);
  await writeFile(path.join(repo, 'AGENTS.md'), '# Dirty edit\n');

  const fakeCopilot = await writeStub(
    tmp,
    'fake-copilot-cfg',
    `
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'Concise answer without edits.' } }));
    console.log(JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: 200, outputTokens: 50, model: 'claude-sonnet-4.5' } } }));
    `
  );
  const app = await createApp({
    dataDir,
    sources: [],
    watchPublic: false,
    runnerBins: { copilot: fakeCopilot }
  });
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;

    // 1. Config context endpoint returns dirty AGENTS.md
    const ctxRes = await fetch(
      `${base}/api/experiments/config-context?repo=${encodeURIComponent(repo)}`
    );
    assert.equal(ctxRes.status, 200);
    const ctx = await ctxRes.json();
    assert.ok(ctx.dirtyFiles.some((f) => f.relPath === 'AGENTS.md' && f.status === 'M'));

    // 2. Output-only working-tree run persists final_response, config_snapshot, and trace_metrics
    const okRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Output-only config test',
        repo,
        baseRef: 'HEAD',
        prompt: 'Explain AGENTS.md',
        repeats: 1,
        variants: [
          {
            id: 'v-local',
            label: 'Local',
            agent: 'copilot',
            isBaseline: true,
            instructions: 'working-tree',
            skills: { mode: 'none' },
            mcp: 'off'
          }
        ]
      })
    });
    assert.equal(okRes.status, 201);
    const { experiment: created } = await okRes.json();
    await app.runner.waitForIdle();
    const expDone = (await (await fetch(`${base}/api/experiments/${created.id}`)).json())
      .experiment;
    assert.equal(expDone.status, 'done');
    const runDetail = (
      await (await fetch(`${base}/api/experiments/runs/${expDone.runs[0].id}`)).json()
    ).run;
    assert.equal(runDetail.final_response, 'Concise answer without edits.');
    assert.equal(runDetail.config_snapshot.instructions, 'working-tree');
    assert.equal(runDetail.config_snapshot.overlaidFiles[0].relPath, 'AGENTS.md');
    assert.equal(runDetail.trace_metrics.totalCalls, 0);

    // 3. Preflight fails fast when selecting a non-existent skill
    const badRes = await fetch(`${base}/api/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Missing skill preflight',
        repo,
        baseRef: 'HEAD',
        prompt: 'Hello',
        repeats: 1,
        variants: [
          {
            id: 'v-bad',
            label: 'Missing skill',
            agent: 'copilot',
            isBaseline: true,
            skills: { mode: 'select', enable: ['definitely-missing-skill-xyz'] }
          }
        ]
      })
    });
    assert.equal(badRes.status, 201);
    const { experiment: badExp } = await badRes.json();
    await app.runner.waitForIdle();
    const badDone = (await (await fetch(`${base}/api/experiments/${badExp.id}`)).json()).experiment;
    assert.equal(badDone.status, 'error');
    assert.match(badDone.error, /definitely-missing-skill-xyz/);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('freehand harness parses models, stream events, telemetry, and isolates FREEHAND_HOME', async () => {
  assert.deepEqual(
    parseFreehandModels('gpt-6.3-astra  (GPT-6.3-Astra)\ngpt-6.2-sol  (GPT-6.2-Sol)\n'),
    ['gpt-6.3-astra', 'gpt-6.2-sol']
  );

  const toolStart = parseAgentStreamLine(
    'freehand',
    JSON.stringify({
      kind: 'tool_start',
      name: 'bash',
      call_id: 'c1',
      args: { command: 'ls -la' }
    })
  );
  assert.equal(toolStart.events[0].kind, 'tool_start');
  assert.equal(toolStart.events[0].tool, 'bash');
  assert.equal(toolStart.events[0].callId, 'c1');

  const modelCall = parseAgentStreamLine(
    'freehand',
    JSON.stringify({
      kind: 'model_call',
      model: 'gpt-6.2-sol',
      input_tokens: 1000,
      cached_tokens: 400,
      output_tokens: 150,
      reasoning_tokens: 20
    })
  );
  assert.equal(modelCall.turnsDelta, 1);
  assert.deepEqual(modelCall.usageDelta, {
    input: 1000,
    cached: 400,
    output: 150,
    reasoning: 20,
    model: 'gpt-6.2-sol'
  });

  const telemetry = extractTelemetryFromLines('freehand', [
    JSON.stringify({ kind: 'tool_start', name: 'bash', args: { command: 'pwd' } }),
    JSON.stringify({
      kind: 'model_call',
      model: 'gpt-6.2-sol',
      input_tokens: 1000,
      cached_tokens: 400,
      output_tokens: 150,
      reasoning_tokens: 20,
      cost_usd: 0.01
    })
  ]);
  assert.equal(telemetry.input, 1000);
  assert.equal(telemetry.cached, 400);
  assert.equal(telemetry.output, 150);
  assert.equal(telemetry.reasoning, 20);
  assert.equal(telemetry.turns, 1);
  assert.equal(telemetry.toolCalls, 1);
  assert.equal(telemetry.model, 'gpt-6.2-sol');
  assert.equal(telemetry.estCostUsd, 0.01);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-fh-inv-'));
  const prevHome = process.env.FREEHAND_HOME;
  try {
    const srcHome = path.join(tmp, 'src-freehand');
    await mkdir(srcHome, { recursive: true });
    await writeFile(path.join(srcHome, 'auth.json'), '{"ok":true}');
    await writeFile(
      path.join(srcHome, 'config.json'),
      JSON.stringify({ model: 'gpt-6.2-sol', mcp_servers: { demo: { command: 'echo' } } })
    );
    process.env.FREEHAND_HOME = srcHome;

    const runOff = path.join(tmp, 'run-off');
    await mkdir(runOff, { recursive: true });
    const invOff = await buildAgentInvocation(
      { agent: 'freehand', model: 'gpt-6.2-sol', effort: 'high', mcp: 'off' },
      'Fix bug',
      { wtDir: tmp, runTmp: runOff, bins: { freehand: '/fake/freehand' } }
    );
    assert.equal(invOff.bin, '/fake/freehand');
    assert.deepEqual(invOff.args, [
      '-p',
      'Fix bug',
      '--json',
      '--model',
      'gpt-6.2-sol',
      '--effort',
      'high'
    ]);
    const cfgOff = JSON.parse(
      await readFile(path.join(invOff.env.FREEHAND_HOME, 'config.json'), 'utf8')
    );
    assert.equal(cfgOff.mcp_servers, undefined);

    const runDef = path.join(tmp, 'run-def');
    await mkdir(runDef, { recursive: true });
    const invDef = await buildAgentInvocation(
      { agent: 'freehand', model: 'gpt-6.2-sol', mcp: 'default' },
      'Fix bug',
      { wtDir: tmp, runTmp: runDef, bins: { freehand: '/fake/freehand' } }
    );
    const cfgDef = JSON.parse(
      await readFile(path.join(invDef.env.FREEHAND_HOME, 'config.json'), 'utf8')
    );
    assert.deepEqual(cfgDef.mcp_servers, { demo: { command: 'echo' } });
  } finally {
    if (prevHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runs retain worktrees by default and save reapplicable agent-only patches after setup', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-patch-'));
  const repo = await initTempRepo(tmp);
  const db = new DatabaseSync(':memory:');
  initExperimentSchema(db);
  try {
    const copilot = await writeStub(
      tmp,
      'patch-copilot',
      `
      import { writeFileSync } from 'node:fs';
      if (process.argv.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      writeFileSync('app.js', 'agent\\n');
      writeFileSync('setup.txt', 'edited\\n');
      writeFileSync('new.bin', Buffer.from([0, 255, 1]));
      writeFileSync('large.txt', 'x'.repeat(300000));
    `
    );
    const runner = createExperimentRunner(db, { bins: { copilot } });
    const spec = normalizeExperimentSpec({
      repo,
      name: 'Capture patch',
      prompt: 'Edit files',
      setupCmd:
        'echo setup > app.js && git add app.js && echo setup > setup.txt && echo setup >> check.mjs',
      variants: [{ label: 'test', agent: 'copilot', model: 'm-1' }]
    });
    const exp = createExperimentRecord(db, spec, await resolveBaseCommit(repo, 'HEAD'));
    await runner.enqueue(exp.id);
    await runner.waitForIdle();
    const run = getExperimentRun(db, getExperiment(db, exp.id).runs[0].id);
    const worktree = run.worktree_path;
    assert.equal(run.status, 'done', run.error);
    assert.ok(worktree);
    assert.deepEqual(await readdir(path.dirname(worktree)), ['worktree']);
    assert.equal(run.diff_files, 4);
    assert.doesNotMatch(run.diff_patch, /check\.mjs|…\[truncated\]/);
    const patch = path.join(tmp, 'changes.patch');
    await writeFile(patch, run.diff_patch);
    await execFileAsync('git', ['-C', worktree, 'apply', '--reverse', patch]);
    assert.equal(await readFile(path.join(worktree, 'app.js'), 'utf8'), 'setup\n');
    assert.equal(await readFile(path.join(worktree, 'setup.txt'), 'utf8'), 'setup\n');
    await execFileAsync('git', ['-C', worktree, 'apply', patch]);
    assert.deepEqual(await readFile(path.join(worktree, 'new.bin')), Buffer.from([0, 255, 1]));
    assert.throws(() => buildBlindJudgePrompt(exp, run), /patch.*limit/i);

    db.prepare('UPDATE experiment_runs SET diff_patch=? WHERE id=?').run(
      '+legacy\n…[truncated]',
      run.id
    );
    const summary = getExperiment(db, exp.id);
    const eligibility = assessArenaEligibility(summary.runs, summary);
    assert.equal(eligibility.canComparePassing, false);
    assert.match(eligibility.skipReason, /stored patch is truncated/);
    assert.ok(eligibility.skipReason.includes(run.id));
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('failed patch persistence retains worktree even when cleanup was requested', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-save-failure-'));
  const db = new DatabaseSync(':memory:');
  initExperimentSchema(db);
  try {
    const repo = await initTempRepo(tmp);
    const copilot = await writeStub(
      tmp,
      'save-copilot',
      `
      import { writeFileSync } from 'node:fs';
      if (process.argv.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      writeFileSync('recover.txt', 'agent work');
    `
    );
    const runner = createExperimentRunner(db, { bins: { copilot } });
    const spec = normalizeExperimentSpec({
      repo,
      name: 'Save fails',
      prompt: 'Edit files',
      keepWorktrees: false,
      variants: [{ label: 'test', agent: 'copilot', model: 'm-1' }]
    });
    const exp = createExperimentRecord(db, spec, await resolveBaseCommit(repo));
    db.exec(`CREATE TRIGGER reject_patch BEFORE UPDATE OF diff_patch ON experiment_runs
      BEGIN SELECT RAISE(ABORT, 'patch write failed'); END`);
    await runner.enqueue(exp.id);
    await runner.waitForIdle();
    const run = getExperiment(db, exp.id).runs[0];
    const worktree = run.worktree_path;
    assert.equal(run.status, 'failed');
    assert.match(run.error, /Worktree retained.*patch write failed/);
    assert.ok(worktree);
    assert.equal(await readFile(path.join(worktree, 'recover.txt'), 'utf8'), 'agent work');
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('captureWorktreeDiff restores untracked files out of index before verifyCmd runs', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-untracked-verify-'));
  const repo = await initTempRepo(tmp);
  const db = new DatabaseSync(path.join(tmp, 'lab.sqlite'));
  initExperimentSchema(db);
  try {
    const baseSha = await resolveBaseCommit(repo, 'HEAD');
    const fakeCopilot = await writeStub(
      tmp,
      'untracked-copilot',
      `
      import { writeFileSync } from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      writeFileSync(path.join(process.cwd(), 'PROPOSAL.md'), '# Proposal\\n');
      writeFileSync(path.join(process.cwd(), '[id].md'), 'bracketed\\n');
      process.exit(0);
      `
    );

    const runner = createExperimentRunner(db, {
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });

    const spec = normalizeExperimentSpec({
      name: 'Untracked index cleanup',
      keepWorktrees: false,
      repo,
      baseRef: baseSha,
      prompt: 'Write PROPOSAL.md without modifying tracked files',
      verifyCmd:
        'git diff --quiet && test "$(git status --porcelain | sort)" = "$(printf \'?? PROPOSAL.md\\n?? [id].md\')"',
      verifyRetries: 0,
      variants: [{ id: 'v-1', label: 'a', agent: 'copilot', model: 'm-1' }]
    });
    const exp = createExperimentRecord(db, spec, baseSha);
    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const done = getExperiment(db, exp.id);
    const run = getExperimentRun(db, done.runs[0].id);
    assert.equal(run.status, 'done');
    assert.equal(run.verify_exit_code, 0, `expected verify pass, got: ${run.verify_output}`);
    assert.equal(run.verify_attempts, 1);
    assert.equal(run.diff_files, 2);
    assert.equal(run.diff_added, 2);
    assert.match(run.diff_patch, /PROPOSAL\.md/);
    assert.match(run.diff_patch, /\[id\]\.md/);
    assert.equal(run.worktree_path, '');
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('per-variant baseRef isolates commits and instructions="none" + skills="none" strips files on disk then restores cleanly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-variant-baseref-'));
  const repo = await initTempRepo(tmp);
  const db = new DatabaseSync(path.join(tmp, 'lab.sqlite'));
  initExperimentSchema(db);
  try {
    // Commit 1 (pre-opt): nested AGENTS.md + README.md + skill, no helper tool
    await mkdir(path.join(repo, 'apps', 'web'), { recursive: true });
    await mkdir(path.join(repo, 'apps', 'web', '.agents', 'skills', 'demo'), { recursive: true });
    await writeFile(path.join(repo, 'apps', 'web', 'AGENTS.md'), '# Web rules\n');
    await writeFile(path.join(repo, 'apps', 'web', 'README.md'), '# Web readme\n');
    await writeFile(
      path.join(repo, 'apps', 'web', '.agents', 'skills', 'demo', 'SKILL.md'),
      '# Skill\n'
    );
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'pre-opt']);
    const preSha = await resolveBaseCommit(repo, 'HEAD');

    // Commit 2 (after-opt): root AGENTS.md + helper CLI
    await writeFile(path.join(repo, 'AGENTS.md'), '# Root rules\n');
    await mkdir(path.join(repo, 'bin'), { recursive: true });
    await writeFile(path.join(repo, 'bin', 'helper.js'), 'console.log("ok");\n');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'after-opt']);
    const afterSha = await resolveBaseCommit(repo, 'HEAD');

    const fakeCopilot = await writeStub(
      tmp,
      'inspect-copilot',
      `
      import { existsSync, writeFileSync } from 'node:fs';
      import { execFileSync } from 'node:child_process';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('copilot 1.0'); process.exit(0); }
      const cwd = process.cwd();
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
      const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
      const seen = {
        head,
        status,
        hasRootAgents: existsSync(path.join(cwd, 'AGENTS.md')),
        hasNestedAgents: existsSync(path.join(cwd, 'apps/web/AGENTS.md')),
        hasReadme: existsSync(path.join(cwd, 'apps/web/README.md')),
        hasSkill: existsSync(path.join(cwd, 'apps/web/.agents/skills/demo/SKILL.md')),
        hasHelper: existsSync(path.join(cwd, 'bin/helper.js'))
      };
      writeFileSync(path.join(cwd, 'OUT.json'), JSON.stringify(seen));
      process.exit(0);
      `
    );

    const runner = createExperimentRunner(db, {
      bins: { copilot: fakeCopilot, claude: '/nonexistent/x', codex: '/nonexistent/y' },
      killGraceMs: 100
    });

    const spec = normalizeExperimentSpec({
      name: 'Zero-leak 3-variant test',
      repo,
      baseRef: preSha,
      prompt: 'Inspect worktree',
      verifyCmd:
        'git diff HEAD --quiet -- :!OUT.json && test -f apps/web/AGENTS.md && test -f apps/web/README.md',
      verifyRetries: 0,
      variants: [
        {
          id: 'v-blank',
          label: 'Blank',
          baseRef: preSha,
          agent: 'copilot',
          model: 'm-1',
          instructions: 'none',
          skills: { mode: 'none' },
          isBaseline: true
        },
        {
          id: 'v-pre',
          label: 'Pre-opt',
          baseRef: preSha,
          agent: 'copilot',
          model: 'm-1',
          instructions: 'project',
          skills: { mode: 'default' }
        },
        {
          id: 'v-after',
          label: 'After-opt',
          baseRef: afterSha,
          agent: 'copilot',
          model: 'm-1',
          instructions: 'project',
          skills: { mode: 'default' }
        }
      ]
    });
    const exp = createExperimentRecord(db, spec, preSha);
    await runner.enqueue(exp.id);
    await runner.waitForIdle();

    const done = getExperiment(db, exp.id);
    const parseOut = (vid) => {
      const r = getExperimentRun(db, done.runs.find((x) => x.variant_id === vid).id);
      assert.equal(r.verify_exit_code, 0, `${vid} verify failed: ${r.verify_output}`);
      assert.equal(r.diff_files, 1, `${vid} should only have OUT.json in diff`);
      const line = r.diff_patch
        .split('\n')
        .find((l) => l.startsWith('+{'))
        .slice(1);
      return { run: r, seen: JSON.parse(line) };
    };

    const blank = parseOut('v-blank');
    assert.equal(blank.seen.head, preSha);
    assert.equal(blank.seen.status, '', 'stripped files must not appear deleted in git status');
    assert.equal(blank.seen.hasRootAgents, false);
    assert.equal(blank.seen.hasNestedAgents, false);
    assert.equal(blank.seen.hasReadme, false);
    assert.equal(blank.seen.hasSkill, false);
    assert.equal(blank.seen.hasHelper, false);

    const pre = parseOut('v-pre');
    assert.equal(pre.seen.head, preSha);
    assert.equal(pre.seen.hasRootAgents, false);
    assert.equal(pre.seen.hasNestedAgents, true);
    assert.equal(pre.seen.hasReadme, true);
    assert.equal(pre.seen.hasSkill, true);
    assert.equal(pre.seen.hasHelper, false);

    const after = parseOut('v-after');
    assert.equal(after.seen.head, afterSha);
    assert.equal(after.seen.hasRootAgents, true);
    assert.equal(after.seen.hasNestedAgents, true);
    assert.equal(after.seen.hasHelper, true);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runPool serializes same-key items while overlapping distinct keys', async () => {
  const items = [
    { id: 'n1', model: 'neon' },
    { id: 'n2', model: 'neon' },
    { id: 'a1', model: 'astra' },
    { id: 's1', model: 'sol' }
  ];
  const activeByModel = new Map();
  let maxNeonActive = 0;
  let maxTotalActive = 0;
  let totalActive = 0;

  await runPool(
    items,
    3,
    async (item) => {
      totalActive++;
      maxTotalActive = Math.max(maxTotalActive, totalActive);
      const cur = (activeByModel.get(item.model) || 0) + 1;
      activeByModel.set(item.model, cur);
      if (item.model === 'neon') maxNeonActive = Math.max(maxNeonActive, cur);
      await new Promise((r) => setTimeout(r, 80));
      activeByModel.set(item.model, activeByModel.get(item.model) - 1);
      totalActive--;
    },
    { keyOf: (item) => item.model }
  );

  assert.equal(maxNeonActive, 1, 'same-model runs must not overlap');
  assert.equal(maxTotalActive, 3, 'distinct models should still fill concurrency pool');
});

test('spawnManaged idleTimeoutMs aborts wedged stream and resets on output', async () => {
  // Silent process gets killed by idle watchdog before overall timeoutMs
  const wedged = await spawnManaged(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    timeoutMs: 5000,
    idleTimeoutMs: 120,
    killGraceMs: 50
  });
  assert.equal(wedged.idleTimedOut, true);
  assert.equal(wedged.timedOut, true);

  // Process emitting periodic chunks survives longer than idleTimeoutMs
  const active = await spawnManaged(
    process.execPath,
    [
      '-e',
      'let n = 0; const t = setInterval(() => { console.log("tick", ++n); if (n >= 4) { clearInterval(t); } }, 60);'
    ],
    {
      timeoutMs: 5000,
      idleTimeoutMs: 180,
      killGraceMs: 50
    }
  );
  assert.equal(active.idleTimedOut, false);
  assert.equal(active.timedOut, false);
  assert.equal(active.exitCode, 0);
});

test('extractCopilotLogDiagnostics captures retry/rate-limit lines and filters startup noise', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cplog-'));
  try {
    const logsDir = path.join(tmp, 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(logsDir, 'process-1.log'),
      [
        '2026-12-16T06:34:00.000Z [WARNING] [rust:rt_auth_org_policy] forceLoginOrgs: ad-hoc TLS',
        '2026-12-16T06:34:01.000Z [INFO] [rust:rt_managed_settings_ingest] confirmed no policy',
        '2026-12-16T06:34:46.100Z [WARNING] [rust:http] request failed with status 429 Too Many Requests, retrying in 60s',
        '2026-12-16T06:35:46.200Z [ERROR] [rust:stream] upstream timeout while reading SSE chunk'
      ].join('\n')
    );

    const diag = await extractCopilotLogDiagnostics(tmp);
    assert.ok(diag);
    assert.equal(diag.matchedCount, 2);
    assert.equal(diag.lines.length, 2);
    assert.match(diag.lines[0], /429/);
    assert.match(diag.lines[1], /upstream timeout/);

    // Clean log with only startup noise returns null unless includeTailOnEmpty is set
    await writeFile(
      path.join(logsDir, 'process-1.log'),
      '2026-12-16T06:34:00.000Z [INFO] [rust:rt_managed_settings_ingest] ok\n'
    );
    assert.equal(await extractCopilotLogDiagnostics(tmp), null);
    const tail = await extractCopilotLogDiagnostics(tmp, { includeTailOnEmpty: true });
    assert.ok(tail);
    assert.equal(tail.matchedCount, 0);
    assert.equal(tail.lines.length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('concurrency defaults to 1 and CLI validate warns when concurrency > 1', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-conc-default-'));
  try {
    const repo = await initTempRepo(tmp);
    const defaultSpec = normalizeExperimentSpec({
      name: 'Default concurrency',
      repo,
      prompt: 'Fix add()',
      variants: [{ label: 'A', agent: 'copilot' }]
    });
    assert.equal(defaultSpec.concurrency, 1);

    const env = { ...process.env, TOKEN_LAB_DATA: path.join(tmp, 'data') };
    const bench = path.resolve(import.meta.dirname, '../bench.mjs');

    const defaultFile = path.join(tmp, 'default.json');
    await writeFile(
      defaultFile,
      JSON.stringify({
        name: 'Default concurrency',
        repo,
        prompt: 'Fix add()',
        variants: [{ label: 'A', agent: 'copilot' }]
      })
    );
    const { stdout: defaultOut } = await execFileAsync(
      process.execPath,
      [bench, 'validate', defaultFile, '--json'],
      { cwd: repo, env }
    );
    const defaultPlan = JSON.parse(defaultOut);
    assert.equal(defaultPlan.concurrency, 1);
    assert.equal(defaultPlan.warnings, undefined);

    const parallelFile = path.join(tmp, 'parallel.json');
    await writeFile(
      parallelFile,
      JSON.stringify({
        name: 'Parallel concurrency',
        repo,
        prompt: 'Fix add()',
        concurrency: 2,
        variants: [{ label: 'A', agent: 'copilot' }]
      })
    );
    const { stdout: parallelOut } = await execFileAsync(
      process.execPath,
      [bench, 'validate', parallelFile, '--json'],
      { cwd: repo, env }
    );
    const parallelPlan = JSON.parse(parallelOut);
    assert.equal(parallelPlan.concurrency, 2);
    assert.equal(parallelPlan.warnings?.length, 1);
    assert.match(parallelPlan.warnings[0], /rate limits/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('graphify variant stages graphify-out and instructions then restores cleanly out of diff', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-graphify-'));
  try {
    const repo = await initTempRepo(tmp);
    const wtDir = path.join(tmp, 'wt');
    await execFileAsync('git', ['-C', repo, 'worktree', 'add', '--detach', wtDir, 'HEAD']);

    // Create pre-built graphify-out in host repoRoot (simulating gitignored local graph)
    await mkdir(path.join(repo, 'graphify-out'), { recursive: true });
    await writeFile(path.join(repo, 'graphify-out', 'graph.json'), '{"nodes":[],"edges":[]}');
    await writeFile(path.join(repo, 'graphify-out', 'GRAPH_REPORT.md'), '# Report\n');

    const spec = normalizeExperimentSpec({
      name: 'Graphify A/B',
      repo,
      prompt: 'Fix add()',
      variants: [
        { label: 'Off', agent: 'copilot', graphify: 'off' },
        { label: 'On', agent: 'copilot', graphify: 'on' }
      ]
    });
    assert.equal(spec.variants[0].graphify, 'off');
    assert.equal(spec.variants[1].graphify, 'on');

    const runTmp = path.join(tmp, 'run-tmp');
    await mkdir(runTmp, { recursive: true });
    const applied = await applyVariantHarness(
      wtDir,
      runTmp,
      spec.variants[1],
      { git: 'git' },
      null,
      {
        repoRoot: repo
      }
    );
    assert.equal(applied.configSnapshotMeta.graphify, 'on');
    assert.equal(
      await readFile(path.join(wtDir, 'graphify-out', 'graph.json'), 'utf8'),
      '{"nodes":[],"edges":[]}'
    );
    const instrText = await readFile(path.join(wtDir, 'AGENTS.md'), 'utf8');
    assert.match(instrText, /graphify query/);
    // Staged AGENTS.md edit should be invisible to git diff/status during the run
    const { stdout: midDiff } = await execFileAsync('git', ['-C', wtDir, 'diff', '--name-only']);
    assert.equal(midDiff.trim(), '');

    // Claude receives Graphify instructions via --append-system-prompt
    const claudeInv = await buildAgentInvocation(
      { ...spec.variants[1], agent: 'claude' },
      'Fix add()',
      { wtDir, runTmp, bins: { claude: 'claude' } }
    );
    const appendIdx = claudeInv.args.indexOf('--append-system-prompt');
    assert.notEqual(appendIdx, -1);
    assert.match(claudeInv.args[appendIdx + 1], /graphify query/);

    // Restoring harness removes staged graphify-out so diff stays clean
    await restoreHarnessFiles(wtDir, applied.harnessRecords, 'git');
    const { stdout: statusOut } = await execFileAsync('git', [
      '-C',
      wtDir,
      'status',
      '--porcelain'
    ]);
    assert.equal(statusOut.trim(), '');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
