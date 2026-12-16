import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  fingerprint,
  loadCursorSessions,
  parseCodex,
  parseCopilot,
  parseCursorComposer,
  parseFreehand,
  parseVscodeCopilot,
  previewSession,
  readSessionAttachment,
  walkFreehand
} from '../collector.mjs';
const timestamp = '2026-12-07T08:00:00Z';
const line = (type, payload) => JSON.stringify({ timestamp, type, payload });
const count = (input, cached, output, reasoning, rate_limits) =>
  line('event_msg', {
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning
      }
    },
    rate_limits
  });
test('cumulative usage, repeated events, null info, model changes, quotas and malformed trailing line', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-test-'));
  try {
    const f = path.join(d, 'rollout.jsonl');
    await writeFile(
      f,
      [
        line('session_meta', { id: 's1', cwd: d, timestamp }),
        line('turn_context', { model: 'gpt-test' }),
        count(100, 50, 20, 10),
        count(100, 50, 20, 10),
        line('event_msg', {
          type: 'token_count',
          info: null,
          rate_limits: {
            primary: {
              used_percent: 30,
              window_minutes: 300,
              resets_at: 1796630400
            }
          }
        }),
        line('turn_context', { model: 'gpt-test-2' }),
        count(250, 110, 50, 25),
        '{partial'
      ].join('\n')
    );
    const r = await parseCodex(f);
    assert.equal(r.id, 's1');
    assert.equal(r.provider, 'codex');
    assert.equal(r.events.length, 2);
    assert.deepEqual(
      r.events.map((e) => [e.input, e.cached, e.output, e.reasoning]),
      [
        [100, 50, 20, 10],
        [150, 60, 30, 15]
      ]
    );
    assert.equal(r.events[1].model, 'gpt-test-2');
    assert.equal(r.quotas[0].percent, 30);
    assert.equal(r.warnings, 1);
    assert.equal(
      r.events.reduce((a, e) => a + e.input + e.output, 0),
      300
    );
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test('copilot events.jsonl usage records, reasoning clamp, turns and shutdown fallback', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-test-'));
  try {
    const f1 = path.join(d, 'events.jsonl');
    await writeFile(
      f1,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp,
          data: {
            sessionId: 'c1',
            startTime: timestamp,
            selectedModel: 'gpt-6.1-terra',
            context: { cwd: d }
          }
        }),
        JSON.stringify({
          type: 'session.usage_record',
          timestamp,
          data: {
            usage: {
              model: 'gpt-6.1-terra',
              inputTokens: 300,
              cacheReadTokens: 200,
              outputTokens: 50,
              reasoningTokens: 30
            }
          }
        }),
        JSON.stringify({
          type: 'session.usage_record',
          timestamp,
          data: {
            usage: {
              model: 'gemini-4-argon',
              inputTokens: 100,
              cacheReadTokens: 40,
              outputTokens: 20,
              reasoningTokens: 80
            }
          }
        }),
        JSON.stringify({ type: 'assistant.turn_end', timestamp, data: {} }),
        '{"type":"session.usage_record",broken'
      ].join('\n')
    );
    const r1 = await parseCopilot(f1);
    assert.equal(r1.id, 'c1');
    assert.equal(r1.provider, 'copilot');
    assert.equal(r1.project, d);
    assert.equal(r1.turns, 1);
    assert.equal(r1.warnings, 1);
    assert.deepEqual(
      r1.events.map((e) => [e.model, e.input, e.cached, e.output, e.reasoning]),
      [
        ['gpt-6.1-terra', 300, 200, 50, 30],
        ['gemini-4-argon', 100, 40, 20, 20]
      ]
    );
    const f2 = path.join(d, 'events-shutdown.jsonl');
    await writeFile(
      f2,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp,
          data: { sessionId: 'c2', startTime: timestamp, context: { cwd: d } }
        }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp,
          data: {
            modelMetrics: {
              'claude-sonnet-5': {
                usage: {
                  inputTokens: 1000,
                  cacheReadTokens: 900,
                  outputTokens: 80,
                  reasoningTokens: 10
                }
              }
            }
          }
        }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: '2026-12-07T08:10:00Z',
          data: {
            modelMetrics: {
              'claude-sonnet-5': {
                usage: {
                  inputTokens: 1500,
                  cacheReadTokens: 1200,
                  outputTokens: 120,
                  reasoningTokens: 20
                }
              }
            }
          }
        })
      ].join('\n')
    );
    const r2 = await parseCopilot(f2);
    assert.equal(r2.id, 'c2');
    assert.equal(r2.events.length, 1);
    assert.deepEqual(r2.events[0], {
      time: Date.parse('2026-12-07T08:10:00Z'),
      model: 'claude-sonnet-5',
      input: 1500,
      cached: 1200,
      output: 120,
      reasoning: 20
    });
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test('vscode copilot chat jsonl patches and workspace project resolution', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-test-'));
  try {
    const cs = path.join(d, 'chatSessions');
    await mkdir(cs, { recursive: true });
    await writeFile(
      path.join(d, 'workspace.json'),
      JSON.stringify({ folder: 'file:///tmp/my-repo' })
    );
    const f = path.join(cs, 'v1.jsonl');
    await writeFile(
      f,
      [
        JSON.stringify({
          kind: 0,
          v: {
            sessionId: 'v1',
            creationDate: 1789631177901,
            requests: [{ timestamp: 1789631185010, modelId: 'copilot/auto' }]
          }
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'promptTokens'],
          v: 32000
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'completionTokens'],
          v: 900
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests', 0, 'response'],
          v: [{ value: 'ignored huge markdown' }]
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'promptTokens'],
          v: 35455
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'completionTokens'],
          v: 1439
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'result'],
          v: {
            metadata: {
              resolvedModel: 'gpt-5.6-terra',
              promptTokens: 35455,
              outputTokens: 245
            }
          }
        }),
        JSON.stringify({
          kind: 1,
          k: ['requests', 0, 'modelState'],
          v: { value: 1, completedAt: 1789631376127 }
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests'],
          v: [
            {
              timestamp: 1789631376130,
              modelId: 'copilot/claude-sonnet-5',
              promptTokens: 4000,
              completionTokens: 250
            }
          ]
        })
      ].join('\n')
    );
    const r = await parseVscodeCopilot(f);
    assert.equal(r.id, 'v1');
    assert.equal(r.provider, 'copilot-chat');
    assert.equal(r.project, '/tmp/my-repo');
    assert.equal(r.turns, 2);
    assert.equal(r.warnings, 0);
    assert.deepEqual(r.events, [
      {
        time: 1789631376127,
        model: 'gpt-5.6-terra',
        input: 35455,
        cached: 0,
        output: 1439,
        reasoning: 0
      },
      {
        time: 1789631376130,
        model: 'claude-sonnet-5',
        input: 4000,
        cached: 0,
        output: 250,
        reasoning: 0
      }
    ]);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test('configuration hashes change only when content changes', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-test-'));
  try {
    const f = path.join(d, 'AGENTS.md');
    await writeFile(f, 'Be brief');
    const a = await fingerprint(d),
      b = await fingerprint(d);
    assert.equal(a.hash, b.hash);
    await writeFile(f, 'Caveman');
    const c = await fingerprint(d);
    assert.notEqual(a.hash, c.hash);
    assert.equal(c.files[0].path, 'AGENTS.md');
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test('titles, branches and on-demand session previews for copilot and copilot-chat', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-preview-'));
  try {
    const copDir = path.join(d, 'cop');
    await mkdir(copDir, { recursive: true });
    await writeFile(
      path.join(copDir, 'workspace.yaml'),
      'name: "Fix auth redirect\\nsecond line"\nbranch: feat/auth\n'
    );
    const copFile = path.join(copDir, 'events.jsonl');
    await writeFile(
      copFile,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp,
          data: {
            sessionId: 'p1',
            startTime: timestamp,
            context: { cwd: '/repos/app' }
          }
        }),
        JSON.stringify({
          type: 'user.message',
          timestamp,
          data: { content: 'Fix redirect loop on refresh' }
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          timestamp,
          data: {
            toolName: 'edit',
            arguments: { path: '/repos/app/src/auth.ts' }
          }
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          timestamp,
          data: {
            toolName: 'create',
            arguments: { path: '/repos/app/src/auth.test.ts' }
          }
        }),
        JSON.stringify({
          type: 'session.usage_record',
          timestamp,
          data: {
            usage: {
              model: 'claude-sonnet-5',
              inputTokens: 1000,
              cacheReadTokens: 500,
              outputTokens: 100,
              reasoningTokens: 20
            }
          }
        })
      ].join('\n')
    );
    const rCop = await parseCopilot(copFile);
    assert.equal(rCop.title, 'Fix auth redirect second line');
    assert.equal(rCop.branch, 'feat/auth');
    const pCop = await previewSession(copFile, 'copilot');
    assert.equal(pCop.missing, false);
    assert.equal(pCop.prompts[0].text, 'Fix redirect loop on refresh');
    assert.deepEqual(
      pCop.files.map((x) => [x.path, x.op]),
      [
        ['/repos/app/src/auth.ts', 'edit'],
        ['/repos/app/src/auth.test.ts', 'create']
      ]
    );

    const chatFile = path.join(d, 'chat.jsonl');
    await writeFile(
      chatFile,
      [
        JSON.stringify({
          kind: 0,
          v: {
            sessionId: 'c9',
            creationDate: 1789631177901,
            customTitle: 'Build chart HUD',
            requests: [
              {
                timestamp: 1789631180000,
                message: { text: 'Add floating tooltip' }
              }
            ]
          }
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests', 0, 'response'],
          v: [
            {
              kind: 'textEditGroup',
              uri: { fsPath: '/repos/app/public/app.js' }
            }
          ]
        })
      ].join('\n')
    );
    const rChat = await parseVscodeCopilot(chatFile, '/repos/app');
    assert.equal(rChat.title, 'Build chart HUD');
    const pChat = await previewSession(chatFile, 'copilot-chat');
    assert.equal(pChat.title, 'Build chart HUD');
    assert.equal(pChat.prompts[0].text, 'Add floating tooltip');
    assert.equal(pChat.files[0].path, '/repos/app/public/app.js');

    const pMiss = await previewSession(path.join(d, 'gone.jsonl'), 'copilot');
    assert.equal(pMiss.missing, true);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test('previewSession & readSessionAttachment extract copilot file & copilot-chat base64 screenshots', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-att-'));
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
  ]);
  try {
    const snapPath = path.join(d, 'Screenshot 1.png');
    await writeFile(snapPath, pngBytes);
    const copFile = path.join(d, 'events.jsonl');
    await writeFile(
      copFile,
      JSON.stringify({
        type: 'user.message',
        timestamp: '2026-12-11T11:37:54.380Z',
        data: {
          content: '[Screenshot 1.png](file:///tmp/ephemeral/Screenshot%201.png) \nwhy only today?',
          attachments: [
            {
              type: 'file',
              path: snapPath,
              displayName: 'Screenshot 1.png',
              mimeType: 'image/png'
            },
            {
              type: 'file',
              path: path.join(d, 'evil.svg'),
              displayName: 'evil.svg',
              mimeType: 'image/svg+xml'
            }
          ]
        }
      })
    );

    const pCop = await previewSession(copFile, 'copilot');
    assert.equal(pCop.prompts.length, 1);
    assert.equal(pCop.prompts[0].text, 'why only today?');
    assert.deepEqual(pCop.prompts[0].images, [{ index: 0, name: 'Screenshot 1.png' }]);

    const att0 = await readSessionAttachment(copFile, 'copilot', 0);
    assert.ok(att0);
    assert.equal(att0.mimeType, 'image/png');
    assert.deepEqual(att0.buffer, pngBytes);
    assert.equal(await readSessionAttachment(copFile, 'copilot', 1), null);

    const chatFile = path.join(d, 'chat.jsonl');
    await writeFile(
      chatFile,
      JSON.stringify({
        kind: 0,
        v: {
          requests: [
            {
              timestamp: 1789631180000,
              message: { text: '#attachment:Pasted Image fix alignment' },
              variableData: {
                variables: [
                  {
                    kind: 'image',
                    name: 'Pasted Image',
                    value: { $base64: pngBytes.toString('base64') }
                  }
                ]
              }
            }
          ]
        }
      })
    );

    const pChat = await previewSession(chatFile, 'copilot-chat');
    assert.equal(pChat.prompts[0].text, 'fix alignment');
    assert.deepEqual(pChat.prompts[0].images, [{ index: 0, name: 'Pasted Image' }]);

    const chatAtt = await readSessionAttachment(chatFile, 'copilot-chat', 0);
    assert.ok(chatAtt);
    assert.equal(chatAtt.mimeType, 'image/png');
    assert.deepEqual(chatAtt.buffer, pngBytes);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test('copilot-chat detects git branch for recent repo sessions and worktrees', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'token-lab-branch-'));
  try {
    const repo = path.join(d, 'repo');
    const sub = path.join(repo, 'apps', 'portal');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(sub, { recursive: true });
    await writeFile(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/feature/179209-portfoliosimulation-from-be\n'
    );

    const chatFile = path.join(d, 'chat.jsonl');
    await writeFile(
      chatFile,
      JSON.stringify({
        kind: 0,
        v: { sessionId: 'b1', creationDate: Date.now(), requests: [] }
      })
    );

    // Recent session in subdirectory of a normal repo resolves branch
    const recent = await parseVscodeCopilot(chatFile, sub);
    assert.equal(recent.branch, 'feature/179209-portfoliosimulation-from-be');

    // Detached HEAD returns empty string
    await writeFile(path.join(repo, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    const detached = await parseVscodeCopilot(chatFile, repo);
    assert.equal(detached.branch, '');

    // Stale session in normal repo skips branch detection
    await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(chatFile, oldTime, oldTime);
    const staleRepo = await parseVscodeCopilot(chatFile, repo);
    assert.equal(staleRepo.branch, '');

    // Stale session in a git worktree still resolves branch via gitdir pointer
    const wt = path.join(d, 'wt');
    const wtGitDir = path.join(repo, '.git', 'worktrees', 'wt');
    await mkdir(wt, { recursive: true });
    await mkdir(wtGitDir, { recursive: true });
    await writeFile(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
    await writeFile(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/fix/worktree-branch\n');
    const staleWt = await parseVscodeCopilot(chatFile, wt);
    assert.equal(staleWt.branch, 'fix/worktree-branch');
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test('cursor composer snapshot uses latest context window and newest branch', async () => {
  const header = {
    composerId: 'c1',
    createdAt: 1000,
    lastUpdatedAt: 5000,
    value: JSON.stringify({
      composerId: 'c1',
      name: 'Fix billing',
      workspaceIdentifier: { uri: { fsPath: '/repos/app' } },
      trackedGitRepos: [
        {
          repoPath: '/repos/app',
          branches: [
            { branchName: 'old', lastInteractionAt: 10 },
            { branchName: 'feature/billing', lastInteractionAt: 40 }
          ]
        }
      ]
    })
  };
  const data = JSON.stringify({
    contextTokensUsed: 1200,
    modelConfig: { modelName: 'grok-4.7' },
    name: 'Fix billing'
  });
  const session = parseCursorComposer(header, data);
  assert.equal(session.id, 'cursor:c1');
  assert.equal(session.provider, 'cursor');
  assert.equal(session.project, '/repos/app');
  assert.equal(session.branch, 'feature/billing');
  assert.equal(session.modified, 5000);
  assert.equal(session.size, 1200);
  assert.deepEqual(session.events, [
    {
      time: 5000,
      model: 'grok-4.7',
      input: 1200,
      cached: 0,
      output: 0,
      reasoning: 0
    }
  ]);
  assert.equal(parseCursorComposer(header, JSON.stringify({ contextTokensUsed: 0 })), null);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'token-lab-cursor-'));
  const dbPath = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, createdAt INTEGER, lastUpdatedAt INTEGER, value TEXT);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE, value BLOB);`);
  db.prepare(
    'INSERT INTO composerHeaders(composerId, createdAt, lastUpdatedAt, value) VALUES(?,?,?,?)'
  ).run('c1', 1000, 5000, header.value);
  db.prepare('INSERT INTO cursorDiskKV(key, value) VALUES(?,?)').run('composerData:c1', data);
  db.close();

  const loaded = loadCursorSessions(dbPath);
  assert.equal(loaded.scanned, 1);
  assert.equal(loaded.sessions.length, 1);
  assert.equal(loaded.sessions[0].events[0].input, 1200);
  const skipped = loadCursorSessions(
    dbPath,
    (file, modified) => file === 'cursor:c1' && modified === 5000
  );
  assert.equal(skipped.scanned, 1);
  assert.equal(skipped.sessions.length, 0);
  const preview = await previewSession('cursor:c1', 'cursor');
  assert.equal(preview.missing, false);
  assert.deepEqual(preview.prompts, []);
  await rm(dir, { recursive: true, force: true });
});

test('freehand sessions parse journal model_call events, metadata, and previews', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'token-lab-freehand-'));
  try {
    const sessDir = path.join(dir, '20261214-094553-30b9ff');
    const logDir = path.join(sessDir, 'log');
    await mkdir(logDir, { recursive: true });
    await writeFile(
      path.join(sessDir, 'session.json'),
      JSON.stringify({
        id: '20261214-094553-30b9ff',
        cwd: '/repos/battlefield',
        project: '/repos/battlefield',
        created: '2026-12-14T09:45:53+0100',
        title: 'Set Up MCP Servers'
      })
    );
    await writeFile(
      path.join(sessDir, 'config.json'),
      JSON.stringify({ model: 'gpt-6.2-sol', workdir: '/repos/battlefield' })
    );
    await writeFile(
      path.join(sessDir, 'messages.json'),
      JSON.stringify([{ text: 'setup the MCP servers for this project', time: 1797237953.215 }])
    );
    const journal = path.join(logDir, 'journal.jsonl');
    await writeFile(
      journal,
      [
        JSON.stringify({
          ts: 1797237953.266,
          turn: 0,
          kind: 'user',
          text: '<context>env</context>\n\nsetup the MCP servers for this project'
        }),
        JSON.stringify({
          ts: 1797237957.011,
          turn: 1,
          kind: 'model_call',
          model: 'gpt-6.2-sol',
          input_tokens: 4550,
          cached_tokens: 1000,
          output_tokens: 120,
          reasoning_tokens: 20
        }),
        JSON.stringify({
          ts: 1797237962.5,
          turn: 2,
          kind: 'model_call',
          input_tokens: 5000,
          cached_tokens: 9000,
          output_tokens: 80,
          reasoning_tokens: 10
        }),
        '{bad json'
      ].join('\n') + '\n'
    );

    const found = [];
    for await (const f of walkFreehand(dir)) found.push(f);
    assert.deepEqual(found, [journal]);

    const parsed = await parseFreehand(journal);
    assert.equal(parsed.id, 'freehand:20261214-094553-30b9ff');
    assert.equal(parsed.provider, 'freehand');
    assert.equal(parsed.project, '/repos/battlefield');
    assert.equal(parsed.title, 'Set Up MCP Servers');
    assert.equal(parsed.turns, 1);
    assert.equal(parsed.warnings, 1);
    assert.deepEqual(parsed.events, [
      {
        time: 1797237957011,
        model: 'gpt-6.2-sol',
        input: 4550,
        cached: 1000,
        output: 120,
        reasoning: 20
      },
      {
        time: 1797237962500,
        model: 'gpt-6.2-sol',
        input: 5000,
        cached: 5000,
        output: 80,
        reasoning: 10
      }
    ]);

    const preview = await previewSession(journal, 'freehand');
    assert.equal(preview.missing, false);
    assert.equal(preview.title, 'Set Up MCP Servers');
    assert.equal(preview.prompts.length, 1);
    assert.equal(preview.prompts[0].text, 'setup the MCP servers for this project');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('copilot CLI and VS Code Copilot Chat extract reported credits', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'token-lab-credits-'));
  try {
    // 1. Copilot CLI session.usage_record totalNanoAiu -> credits
    const cliFile = path.join(dir, 'events.jsonl');
    await writeFile(
      cliFile,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: '2026-12-10T10:00:00Z',
          data: {
            sessionId: 'cli-cr-1',
            context: { cwd: '/repo/a' },
            selectedModel: 'gpt-6.1-terra'
          }
        }),
        JSON.stringify({
          type: 'session.usage_record',
          timestamp: '2026-12-10T10:00:05Z',
          data: {
            usage: {
              model: 'gpt-6.1-terra',
              inputTokens: 10000,
              cacheReadTokens: 2000,
              outputTokens: 500,
              copilotUsage: { totalNanoAiu: 2658635000 }
            }
          }
        })
      ].join('\n') + '\n'
    );
    const cliParsed = await parseCopilot(cliFile);
    assert.equal(cliParsed.events.length, 1);
    assert.ok(Math.abs(cliParsed.events[0].credits - 2.658635) < 1e-9);

    // 2. Copilot CLI session.shutdown accountingSnapshot.modelMetrics fallback
    const sdFile = path.join(dir, 'shutdown-events.jsonl');
    await writeFile(
      sdFile,
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: '2026-12-10T11:00:00Z',
          data: { sessionId: 'cli-cr-2', context: { cwd: '/repo/a' } }
        }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: '2026-12-10T11:02:00Z',
          data: {
            accountingSnapshot: {
              modelMetrics: {
                'claude-sonnet-5.5': {
                  usage: { inputTokens: 50000, cacheReadTokens: 40000, outputTokens: 1000 },
                  totalNanoAiu: 12500000000
                }
              }
            }
          }
        })
      ].join('\n') + '\n'
    );
    const sdParsed = await parseCopilot(sdFile);
    assert.equal(sdParsed.events.length, 1);
    assert.equal(sdParsed.events[0].credits, 12.5);

    // 3. VS Code Copilot Chat .jsonl copilotCredits patch
    const wsDir = path.join(dir, 'ws', 'chatSessions');
    await mkdir(wsDir, { recursive: true });
    const chatFile = path.join(wsDir, 'chat.jsonl');
    await writeFile(
      chatFile,
      [
        JSON.stringify({
          kind: 0,
          v: { sessionId: 'chat-cr-1', creationDate: 1765360800000, requests: [] }
        }),
        JSON.stringify({
          kind: 2,
          k: ['requests'],
          v: [
            { timestamp: 1765360801000, modelId: 'copilot/claude-sonnet-5-5' },
            {
              timestamp: 1765360802000,
              modelId: 'copilot/gpt-4o',
              promptTokens: 1000,
              completionTokens: 200
            }
          ]
        }),
        JSON.stringify({ kind: 1, k: ['requests', 0, 'promptTokens'], v: 50000 }),
        JSON.stringify({ kind: 1, k: ['requests', 0, 'completionTokens'], v: 2000 }),
        JSON.stringify({ kind: 1, k: ['requests', 0, 'copilotCredits'], v: 18.80774 })
      ].join('\n') + '\n'
    );
    const chatParsed = await parseVscodeCopilot(chatFile, '/repo/a');
    assert.equal(chatParsed.events.length, 2);
    assert.equal(chatParsed.events[0].credits, 18.80774);
    assert.equal(chatParsed.events[1].credits, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
