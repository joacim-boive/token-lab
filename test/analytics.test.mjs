import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  selectData,
  projectName,
  filterOptions,
  computeKpis,
  computeBreakdowns,
  computeBranchCosts,
  computeBranchTotalForSession,
  attributePromptCosts,
  computeHeatmaps,
  computeSessionXray,
  computeRecentFeed,
  computeInsights,
  computeExperimentSummary,
  computeManualCohorts,
  buildTimeSeries,
  localDateKey
} from '../public/analytics.js';
import { createApp } from '../server.mjs';
import { parseCopilot, walk } from '../collector.mjs';

const DAY = 86400000;

test('period-over-period KPIs, cache savings, tokens/turn and 15m burn rate', () => {
  const now = new Date('2026-12-08T14:30:00Z').getTime();
  const sessions = [
    {
      id: 'curr-1',
      provider: 'copilot',
      project: '/repos/alpha',
      started: now - 10 * 60000,
      turns: 2,
      quotas: [],
      events: [
        {
          time: now - 8 * 60000,
          model: 'claude-sonnet-5',
          input: 100000,
          cached: 80000,
          output: 10000,
          reasoning: 4000
        },
        {
          time: now - 2 * 60000,
          model: 'claude-sonnet-5',
          input: 50000,
          cached: 40000,
          output: 5000,
          reasoning: 1000
        }
      ]
    },
    {
      id: 'prev-1',
      provider: 'copilot',
      project: '/repos/alpha',
      started: now - 10 * DAY,
      turns: 2,
      quotas: [],
      events: [
        {
          time: now - 10 * DAY,
          model: 'claude-sonnet-5',
          input: 100000,
          cached: 50000,
          output: 10000,
          reasoning: 2000
        }
      ]
    }
  ];

  const sel = selectData(sessions, { period: '7' }, now);
  assert.equal(sel.sessions.length, 1);
  assert.equal(sel.prevSessions.length, 1);

  const kpis = computeKpis(sel, sessions, now);
  assert.equal(kpis.curr.total, 165000);
  assert.equal(kpis.turns, 2);
  assert.equal(kpis.tokPerTurn, 82500);
  assert.equal(Number(kpis.curr.cacheRate.toFixed(1)), 80.0);
  assert.equal(Number(kpis.deltas.totalPct.toFixed(1)), 50.0);
  assert.equal(Number(kpis.deltas.cachePp.toFixed(1)), 30.0);
  assert.ok(kpis.curr.cacheSaved > 0);
  assert.equal(kpis.live.activeSessions.length, 1);
  assert.equal(kpis.live.recentTokens15m, 165000);
  assert.equal(kpis.live.burnPerMin15m, 11000);
});

test('breakdowns aggregate top consumers, roll up Other and retain quotas', () => {
  const now = Date.now();
  const sessions = Array.from({ length: 10 }, (_, i) => ({
    id: `s-${i}`,
    provider: i % 2 ? 'copilot' : 'copilot-chat',
    project: `/work/proj-${i}`,
    started: now - i * 60000,
    turns: 1,
    quotas:
      i === 0 ? [{ time: now, slot: 'primary', percent: 42, minutes: 300, limit: 'default' }] : [],
    events: [
      {
        time: now - i * 60000,
        model: `model-${i}`,
        input: (10 - i) * 1000,
        cached: 0,
        output: 100,
        reasoning: 0
      }
    ]
  }));

  const sel = selectData(sessions, { period: '7' }, now);
  const bd = computeBreakdowns(sel.sessions, sessions, 4);
  assert.equal(bd.models.length, 5);
  assert.equal(bd.models[0].key, 'model-0');
  assert.equal(bd.models[4].isOther, true);
  assert.equal(bd.providers.length, 2);
  assert.equal(bd.quotas.length, 1);
  assert.equal(bd.quotas[0].percent, 42);

  // Cross-filter mode keeps sibling projects selectable while narrowing models to selected project.
  const cross = computeBreakdowns(
    sel.sessions,
    sessions,
    4,
    { period: '7', project: '/work/proj-0', provider: '', model: '', customDay: null },
    now
  );
  assert.equal(cross.projects.length, 5);
  assert.equal(cross.models.length, 1);
  assert.equal(cross.models[0].key, 'model-0');
});

test('session X-Ray tracks cumulative burn, peak prompt and model switches', () => {
  const t0 = new Date('2026-12-08T10:00:00Z').getTime();
  const xray = computeSessionXray({
    id: 'mix',
    provider: 'copilot',
    project: '/repos/token-lab',
    started: t0,
    turns: 3,
    events: [
      {
        time: t0 + 1000,
        model: 'claude-sonnet-5',
        input: 20000,
        cached: 0,
        output: 500,
        reasoning: 100
      },
      {
        time: t0 + 60000,
        model: 'claude-opus-5.5',
        input: 95000,
        cached: 70000,
        output: 1200,
        reasoning: 400
      },
      {
        time: t0 + 120000,
        model: 'claude-opus-5.5',
        input: 60000,
        cached: 50000,
        output: 800,
        reasoning: 200
      }
    ]
  });

  assert.equal(xray.points.length, 3);
  assert.equal(xray.switches.length, 1);
  assert.equal(xray.switches[0].from, 'claude-sonnet-5');
  assert.equal(xray.switches[0].to, 'claude-opus-5.5');
  assert.equal(xray.peakInput.value, 95000);
  assert.equal(xray.peakInput.index, 1);
  assert.equal(xray.points[2].cumTotal, xray.stats.total);
  assert.equal(xray.byModel.length, 2);
});

test('heatmaps compute streaks, peak hour and customDay intraday zoom', () => {
  const now = new Date('2026-12-08T15:20:00').getTime();
  const d0 = new Date('2026-12-06T14:10:00').getTime();
  const d1 = new Date('2026-12-07T14:20:00').getTime();
  const d2 = new Date('2026-12-08T14:35:00').getTime();
  const events = [
    { time: d0, model: 'gpt-6-sol', input: 10000, cached: 5000, output: 1000, reasoning: 0 },
    { time: d1, model: 'gpt-6-sol', input: 40000, cached: 20000, output: 2000, reasoning: 0 },
    { time: d2, model: 'gpt-6-sol', input: 20000, cached: 10000, output: 1000, reasoning: 0 }
  ];

  const hm = computeHeatmaps(events, now, 4);
  assert.equal(hm.activeDays, 3);
  assert.equal(hm.longestStreak, 3);
  assert.equal(hm.peakDay.date, localDateKey(d1));
  assert.equal(hm.peakSlot.hour, 14);

  const dayKey = localDateKey(d1);
  const sel = selectData(
    [{ id: 's', provider: 'copilot', project: '/p', started: d0, turns: 3, quotas: [], events }],
    { period: '30', customDay: dayKey },
    now
  );
  assert.equal(sel.bounds.intraday, true);
  assert.equal(sel.events.length, 1);
  const ts = buildTimeSeries(sel.events, sel.bounds, now);
  assert.equal(ts.length, 1);
  assert.equal(ts[0].key, '14:15');
  assert.equal(ts[0].stats.total, 42000);

  const feed = computeRecentFeed(sel.sessions, 5);
  assert.equal(feed.length, 1);
  assert.equal(feed[0].total, 42000);
});

test('live1h period builds rolling 1-min buckets bounded to data across midnight', () => {
  const now = new Date('2026-12-08T00:15:42').getTime();
  const inWindowOld = new Date('2026-12-07T23:20:10').getTime();
  const inWindowLast = new Date('2026-12-08T00:10:10').getTime();
  const tooOld = new Date('2026-12-07T23:10:00').getTime();
  const events = [
    { time: tooOld, model: 'gpt-6-sol', input: 5000, cached: 0, output: 500, reasoning: 0 },
    {
      time: inWindowOld,
      model: 'gpt-6-sol',
      input: 10000,
      cached: 2000,
      output: 1000,
      reasoning: 0
    },
    {
      time: inWindowLast,
      model: 'gpt-6-sol',
      input: 20000,
      cached: 5000,
      output: 2000,
      reasoning: 0
    }
  ];

  const sel = selectData(
    [
      { id: 's', provider: 'copilot', project: '/p', started: tooOld, turns: 3, quotas: [], events }
    ],
    { period: 'live1h' },
    now
  );
  assert.equal(sel.bounds.intraday, true);
  assert.equal(sel.bounds.isLive, true);
  assert.equal(sel.bounds.slotMs, 60000);
  assert.equal(sel.events.length, 2);

  const ts = buildTimeSeries(sel.events, sel.bounds, now);
  assert.equal(ts.length, 51);
  assert.equal(ts[0].label, '23:20');
  assert.equal(ts.at(-1).label, '00:10');
  assert.equal(ts[0].stats.total, 11000);
  assert.equal(ts.at(-1).stats.total, 22000);
  assert.deepEqual(buildTimeSeries([], sel.bounds, now), []);
});

test('today and customDay periods trim both leading and trailing empty slots while keeping interior gaps', () => {
  const now = new Date('2026-12-08T18:43:00').getTime();
  const first = new Date('2026-12-08T13:05:00').getTime();
  const second = new Date('2026-12-08T13:32:00').getTime();
  const events = [
    { time: first, model: 'gpt-6-sol', input: 10000, cached: 0, output: 1000, reasoning: 0 },
    { time: second, model: 'gpt-6-sol', input: 20000, cached: 0, output: 2000, reasoning: 0 }
  ];

  const todaySel = selectData(
    [{ id: 's', provider: 'copilot', project: '/p', started: first, turns: 2, quotas: [], events }],
    { period: 'today' },
    now
  );
  const ts = buildTimeSeries(todaySel.events, todaySel.bounds, now);
  assert.equal(ts.length, 3);
  assert.equal(ts[0].label, '13:00');
  assert.equal(ts.at(-1).label, '13:30');
  assert.equal(ts[0].stats.total, 11000);
  assert.equal(ts[1].stats.total, 0);
  assert.equal(ts[2].stats.total, 22000);

  // Past customDay also trims leading & trailing silence.
  const nextDay = new Date('2026-12-09T10:00:00').getTime();
  const pastSel = selectData(
    [{ id: 's', provider: 'copilot', project: '/p', started: first, turns: 2, quotas: [], events }],
    { period: '30', customDay: '2026-12-08' },
    nextDay
  );
  const pastTs = buildTimeSeries(pastSel.events, pastSel.bounds, nextDay);
  assert.equal(pastTs.length, 3);
  assert.equal(pastTs[0].label, '13:00');
  assert.equal(pastTs.at(-1).label, '13:30');
});

test('computeInsights flags bloat, model switches, reasoning tax and copilot-chat caveat without false cache blame', () => {
  const now = new Date('2026-12-08T12:00:00Z').getTime();
  const sessions = [
    {
      id: 'heavy-cli',
      provider: 'copilot',
      project: '/repos/client-apps',
      started: now - 3600000,
      turns: 4,
      quotas: [],
      events: [
        {
          time: now - 3500000,
          model: 'claude-sonnet-5.5',
          input: 90000,
          cached: 80000,
          output: 10000,
          reasoning: 8000
        },
        {
          time: now - 3400000,
          model: 'gemini-4-neon',
          input: 220000,
          cached: 80000,
          output: 2000,
          reasoning: 200
        },
        {
          time: now - 3300000,
          model: 'claude-sonnet-5.5',
          input: 200000,
          cached: 190000,
          output: 10000,
          reasoning: 7500
        }
      ]
    },
    {
      id: 'vscode-chat',
      provider: 'copilot-chat',
      project: '/repos/other',
      started: now - 1800000,
      turns: 1,
      quotas: [],
      events: [
        {
          time: now - 1800000,
          model: 'claude-opus-5-5',
          input: 70000,
          cached: 0,
          output: 1000,
          reasoning: 0
        }
      ]
    }
  ];

  const filters = { period: '7', provider: '', project: '', model: '', customDay: null };
  const sel = selectData(sessions, filters, now);
  const kpis = computeKpis(sel, sessions, now);
  const bd = computeBreakdowns(sel.sessions, sessions, 8, filters, now);
  const items = computeInsights(sel, kpis, bd, filters);
  const ids = new Set(items.map((i) => i.id));

  assert.ok(ids.has('context-bloat'));
  assert.ok(ids.has('startup-overhead'));
  assert.ok(ids.has('model-switches'));
  assert.ok(ids.has('reasoning-tax'));
  assert.ok(ids.has('pareto-project'));
  assert.ok(ids.has('chat-telemetry-caveat'));
  // Must NOT falsely blame copilot-chat's claude-opus-5-5 as a low-cache model.
  const cacheGap = items.find((i) => i.id === 'cache-gap');
  assert.ok(!cacheGap || cacheGap.title.includes('gemini-4-neon'));

  // Filtering to provider=copilot removes the copilot-chat caveat immediately.
  const copilotFilters = { ...filters, provider: 'copilot' };
  const selCop = selectData(sessions, copilotFilters, now);
  const itemsCop = computeInsights(
    selCop,
    computeKpis(selCop, sessions, now),
    computeBreakdowns(selCop.sessions, sessions, 8, copilotFilters, now),
    copilotFilters
  );
  assert.ok(!itemsCop.some((i) => i.id === 'chat-telemetry-caveat'));
});

test('branch feature costs, branch filter and per-prompt cost attribution', () => {
  const t0 = new Date('2026-12-08T10:00:00Z').getTime();
  const sessions = [
    {
      id: 'b1',
      provider: 'copilot',
      project: '/repos/app',
      branch: 'feat/checkout',
      started: t0,
      turns: 2,
      quotas: [],
      events: [
        {
          time: t0 + 1000,
          model: 'claude-sonnet-5',
          input: 100000,
          cached: 50000,
          output: 2000,
          reasoning: 0
        },
        {
          time: t0 + 5000,
          model: 'claude-sonnet-5',
          input: 120000,
          cached: 100000,
          output: 1000,
          reasoning: 0
        },
        {
          time: t0 + 25000,
          model: 'claude-sonnet-5',
          input: 150000,
          cached: 130000,
          output: 3000,
          reasoning: 0
        }
      ]
    },
    {
      id: 'b2',
      provider: 'copilot',
      project: '/repos/app',
      branch: 'feat/checkout',
      started: t0 + 3600000,
      turns: 1,
      quotas: [],
      events: [
        {
          time: t0 + 3601000,
          model: 'claude-sonnet-5',
          input: 80000,
          cached: 40000,
          output: 1000,
          reasoning: 0
        }
      ]
    },
    {
      id: 'b3',
      provider: 'copilot',
      project: '/repos/other',
      branch: 'main',
      started: t0,
      turns: 1,
      quotas: [],
      events: [
        {
          time: t0 + 2000,
          model: 'claude-sonnet-5',
          input: 10000,
          cached: 0,
          output: 500,
          reasoning: 0
        }
      ]
    },
    {
      id: 'b4',
      provider: 'copilot-chat',
      project: '/repos/app',
      branch: '',
      started: t0,
      turns: 1,
      quotas: [],
      events: [
        {
          time: t0 + 3000,
          model: 'claude-sonnet-5',
          input: 20000,
          cached: 0,
          output: 500,
          reasoning: 0
        }
      ]
    }
  ];

  const sel = selectData(sessions, { period: '7' }, t0 + 4000000);
  const bc = computeBranchCosts(sel.sessions);
  assert.equal(bc.items.length, 2);
  assert.equal(bc.items[0].branch, 'feat/checkout');
  assert.equal(bc.items[0].sessions, 2);
  assert.equal(bc.items[0].isDefaultBranch, false);
  assert.equal(bc.items[1].isDefaultBranch, true);
  assert.equal(bc.unattributedSessions, 1);

  const branchTotal = computeBranchTotalForSession(sessions, sessions[0]);
  assert.equal(branchTotal.sessions, 2);
  assert.equal(branchTotal.turns, 3);
  assert.ok(branchTotal.cost > 0);

  const filtered = selectData(sessions, { period: '7', branch: 'feat/checkout' }, t0 + 4000000);
  assert.equal(filtered.sessions.length, 2);

  // Per-prompt attribution with explicit endTime prevents trailing prompt from absorbing later events.
  const prompts = [
    { time: t0 + 500, endTime: t0 + 20000, text: 'First prompt' },
    { time: t0 + 20000, endTime: t0 + 30000, text: 'Second prompt' }
  ];
  const attr = attributePromptCosts(prompts, sessions[0].events);
  assert.equal(attr.matchedEvents, 3);
  assert.equal(attr.items[0].calls, 2);
  assert.equal(attr.items[1].calls, 1);
  assert.ok(Math.abs(attr.items[0].cost + attr.items[1].cost - attr.sessionCost) < 1e-9);
});

test('filterOptions matches case-insensitive multi-term queries against raw and formatted labels', () => {
  const branches = ['main', 'feat/auth-refresh', 'fix/token-filter', 'chore/deps'];
  assert.deepEqual(filterOptions(branches, ''), branches);
  assert.deepEqual(filterOptions(branches, '  AUTH feat '), ['feat/auth-refresh']);
  assert.deepEqual(filterOptions(branches, 'nope'), []);

  const projects = ['/Users/dev/Repos/token-lab', '/Users/dev/Work/billing-api'];
  assert.deepEqual(filterOptions(projects, 'token lab', projectName), [
    '/Users/dev/Repos/token-lab'
  ]);
  assert.deepEqual(filterOptions(projects, 'work api', projectName), [
    '/Users/dev/Work/billing-api'
  ]);
});

test('server serves /analytics.js and streams SSE ready + update on log change', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'token-lab-srv-'));
  const dataDir = path.join(dir, 'data');
  const logsDir = path.join(dir, 'logs');
  await writeFile(path.join(dir, '.keep'), '');
  const app = await createApp({
    dataDir,
    sources: [
      {
        provider: 'copilot',
        dir: logsDir,
        files: (d) => walk(d),
        match: (f) => path.basename(f) === 'events.jsonl',
        parse: parseCopilot
      }
    ]
  });

  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const modRes = await fetch(`${base}/analytics.js`);
    assert.equal(modRes.status, 200);
    assert.match(modRes.headers.get('content-type'), /text\/javascript/);

    const eventsReceived = [];
    await new Promise((resolve, reject) => {
      const req = http.get(`${base}/api/events?live=1`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/);
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const p of parts) {
            const m = /event: (\w+)/.exec(p);
            if (m) eventsReceived.push(m[1]);
          }
          if (eventsReceived.includes('ready') && eventsReceived.length === 1) {
            // Write a new session log and trigger refresh to verify live SSE update broadcast
            const sessDir = path.join(logsDir, 's1');
            void (async () => {
              await mkdir(sessDir, { recursive: true });
              await writeFile(
                path.join(sessDir, 'workspace.yaml'),
                'name: Live demo session\nbranch: main\n'
              );
              await writeFile(
                path.join(sessDir, 'events.jsonl'),
                [
                  JSON.stringify({
                    type: 'session.start',
                    timestamp: '2026-12-08T10:00:00Z',
                    data: {
                      sessionId: 'live-1',
                      startTime: '2026-12-08T10:00:00Z',
                      context: { cwd: '/repos/demo' }
                    }
                  }),
                  JSON.stringify({
                    type: 'user.message',
                    timestamp: '2026-12-08T10:00:05Z',
                    data: { content: 'Build live dashboard' }
                  }),
                  JSON.stringify({
                    type: 'tool.execution_start',
                    timestamp: '2026-12-08T10:00:10Z',
                    data: { toolName: 'edit', arguments: { path: '/repos/demo/index.js' } }
                  }),
                  JSON.stringify({
                    type: 'session.usage_record',
                    timestamp: '2026-12-08T10:01:00Z',
                    data: {
                      usage: {
                        model: 'claude-sonnet-5',
                        inputTokens: 5000,
                        cacheReadTokens: 3000,
                        outputTokens: 400,
                        reasoningTokens: 100
                      }
                    }
                  })
                ].join('\n')
              );
              await app.refresh();
            })().catch(reject);
          }
          if (eventsReceived.includes('update')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (err) => {
        if (eventsReceived.includes('update')) resolve();
        else reject(err);
      });
    });

    assert.ok(eventsReceived.includes('ready'));
    assert.ok(eventsReceived.includes('update'));

    const dataRes = await fetch(`${base}/api/data`);
    const payload = await dataRes.json();
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.sessions[0].id, 'live-1');
    assert.equal(payload.sessions[0].title, 'Live demo session');
    assert.equal(payload.sessions[0].branch, 'main');
    assert.ok(payload.version >= 2);

    const prevRes = await fetch(`${base}/api/session/preview?id=live-1`);
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json();
    assert.equal(preview.prompts[0].text, 'Build live dashboard');
    assert.equal(preview.files[0].path, '/repos/demo/index.js');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('server emits bootId on ready and broadcasts SSE reload on public asset edits', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'token-lab-hr-'));
  const dataDir = path.join(dir, 'data');
  const publicDir = path.join(dir, 'public');
  await mkdir(publicDir, { recursive: true });
  await writeFile(path.join(publicDir, 'style.css'), 'body { color: #111; }');
  await writeFile(path.join(publicDir, 'app.js'), 'console.log(1);');

  const app = await createApp({
    dataDir,
    sources: [],
    watchPublic: true,
    publicDir
  });

  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const received = [];
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        req.destroy();
        reject(new Error(`Timed out waiting for reload events; got: ${JSON.stringify(received)}`));
      }, 4000);
      const req = http.get(`${base}/api/events?live=0`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const p of parts) {
            const ev = /event: (\w+)/.exec(p)?.[1];
            const dataRaw = /data: (.+)/.exec(p)?.[1];
            if (!ev || !dataRaw) continue;
            const data = JSON.parse(dataRaw);
            received.push({ ev, data });
            if (ev === 'ready') {
              void writeFile(path.join(publicDir, 'style.css'), 'body { color: #222; }').catch(
                reject
              );
            } else if (ev === 'reload' && received.filter((r) => r.ev === 'reload').length === 1) {
              void writeFile(path.join(publicDir, 'app.js'), 'console.log(2);').catch(reject);
            } else if (ev === 'reload' && received.filter((r) => r.ev === 'reload').length === 2) {
              clearTimeout(timeout);
              req.destroy();
              resolve();
            }
          }
        });
      });
      req.on('error', (err) => {
        if (received.filter((r) => r.ev === 'reload').length >= 2) resolve();
        else {
          clearTimeout(timeout);
          reject(err);
        }
      });
    });

    const readyEv = received.find((r) => r.ev === 'ready');
    assert.equal(readyEv?.data.bootId, app.bootId);
    assert.ok(typeof app.bootId === 'string' && app.bootId.length > 0);

    const reloads = received.filter((r) => r.ev === 'reload').map((r) => r.data);
    assert.equal(reloads[0].cssOnly, true);
    assert.deepEqual(reloads[0].files, ['style.css']);
    assert.equal(reloads[1].cssOnly, false);
    assert.deepEqual(reloads[1].files, ['app.js']);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('computeExperimentSummary aggregates speed, tokens/success, RTK savings and quality deltas', () => {
  const experiment = {
    id: 'exp-1',
    verify_cmd: 'pnpm test',
    variants: [
      { id: 'v-base', label: 'Baseline', isBaseline: true, agent: 'copilot', model: 'gpt-5.4' },
      { id: 'v-rtk', label: 'With RTK', isBaseline: false, agent: 'copilot', model: 'gpt-5.4' },
      { id: 'v-fail', label: 'Cheap Mini', isBaseline: false, agent: 'claude', model: 'haiku' }
    ]
  };
  const runs = [
    {
      id: 'r1',
      variant_id: 'v-base',
      repeat_index: 0,
      status: 'done',
      duration_ms: 40000,
      first_token_ms: 1200,
      input_tokens: 80000,
      cached_tokens: 40000,
      output_tokens: 20000,
      reasoning_tokens: 5000,
      total_tokens: 100000,
      est_cost_usd: 0.4,
      turns: 4,
      tool_calls: 8,
      verify_exit_code: 0,
      diff_files: 2,
      diff_added: 40,
      diff_deleted: 10,
      judge_score: 4.0,
      human_score: 4
    },
    {
      id: 'r2',
      variant_id: 'v-rtk',
      repeat_index: 0,
      status: 'done',
      duration_ms: 30000,
      first_token_ms: 1000,
      input_tokens: 50000,
      cached_tokens: 30000,
      output_tokens: 10000,
      reasoning_tokens: 2000,
      total_tokens: 60000,
      est_cost_usd: 0.24,
      turns: 3,
      tool_calls: 7,
      rtk_stats_json: JSON.stringify({ commands: 6, savedTokens: 18000, savingsPct: 68.5 }),
      verify_exit_code: 0,
      diff_files: 2,
      diff_added: 36,
      diff_deleted: 10,
      judge_score: 4.5,
      human_score: 5
    },
    {
      id: 'r3',
      variant_id: 'v-fail',
      repeat_index: 0,
      status: 'done',
      duration_ms: 20000,
      total_tokens: 30000,
      input_tokens: 25000,
      cached_tokens: 0,
      output_tokens: 5000,
      est_cost_usd: 0.05,
      verify_exit_code: 1,
      judge_score: 2.0
    },
    {
      id: 'r4',
      variant_id: 'v-fail',
      repeat_index: 1,
      status: 'done',
      duration_ms: 25000,
      total_tokens: 30000,
      input_tokens: 25000,
      cached_tokens: 0,
      output_tokens: 5000,
      est_cost_usd: 0.05,
      verify_exit_code: 0,
      judge_score: 3.0
    }
  ];

  const sum = computeExperimentSummary(experiment, runs);
  assert.equal(sum.baselineId, 'v-base');
  assert.equal(sum.passedRuns, 3);
  assert.equal(sum.completedRuns, 4);

  const [base, rtk, failVar] = sum.variants;
  assert.equal(base.tokensPerSuccess, 100000);
  assert.equal(rtk.tokensPerSuccess, 60000);
  assert.equal(Math.round(rtk.deltaTokensPerSuccessPct), -40);
  assert.equal(Math.round(rtk.deltaDurationPct), -25);
  assert.equal(rtk.rtkSavedTokens, 18000);
  assert.equal(rtk.deltaJudge, 0.5);
  assert.equal(rtk.deltaHuman, 1);

  // Failed run's tokens are charged to the variant's tokens/success.
  assert.equal(failVar.passedRuns, 1);
  assert.equal(failVar.completedRuns, 2);
  assert.equal(failVar.tokensPerSuccess, 60000);
  assert.equal(failVar.judgeScore, 2.5);
});

test('computeManualCohorts supports isolated-model and cross-model grouping', () => {
  const t0 = new Date('2026-12-08T10:00:00Z').getTime();
  const sessions = [
    {
      id: 'm1',
      project: '/repos/app',
      started: t0,
      task: 'fix-parser',
      strategy: 'Baseline',
      outcome: 'pass',
      events: [
        { time: t0 + 30000, model: 'gpt-5.4', input: 40000, cached: 0, output: 2000, reasoning: 0 }
      ]
    },
    {
      id: 'm2',
      project: '/repos/app',
      started: t0,
      task: 'fix-parser',
      strategy: 'Baseline',
      outcome: 'pass',
      events: [
        {
          time: t0 + 20000,
          model: 'claude-sonnet-4-6',
          input: 20000,
          cached: 0,
          output: 1000,
          reasoning: 0
        }
      ]
    }
  ];

  const perModel = computeManualCohorts(sessions, { crossModel: false });
  assert.equal(perModel.length, 2);

  const cross = computeManualCohorts(sessions, { crossModel: true });
  assert.equal(cross.length, 1);
  assert.equal(cross[0].stats.length, 2);
  assert.equal(cross[0].stats[0].medDurationMs, 30000);
  assert.equal(cross[0].stats[1].medDurationMs, 20000);
  assert.ok(cross[0].stats[1].deltaPct < 0);
});

test('cache hit rate excludes non-reporting providers (copilot-chat, cursor) and returns null when unreported', () => {
  const now = new Date('2026-12-09T10:00:00Z').getTime();
  const sessions = [
    {
      id: 'chat-1',
      provider: 'copilot-chat',
      project: '/repos/client-apps',
      branch: 'feat/ui',
      started: now - 10 * 60000,
      turns: 1,
      events: [
        {
          time: now - 5 * 60000,
          model: 'gemini-4-neon',
          input: 100000,
          cached: 0,
          output: 2000,
          reasoning: 0
        }
      ]
    },
    {
      id: 'cur-1',
      provider: 'cursor',
      project: '/repos/client-apps',
      branch: 'feat/ui',
      started: now - 9 * 60000,
      turns: 1,
      events: [
        {
          time: now - 4 * 60000,
          model: 'claude-sonnet-5',
          input: 50000,
          cached: 0,
          output: 0,
          reasoning: 0
        }
      ]
    },
    {
      id: 'cli-1',
      provider: 'copilot',
      project: '/repos/token-lab',
      branch: 'main',
      started: now - 8 * 60000,
      turns: 1,
      events: [
        {
          time: now - 3 * 60000,
          model: 'claude-sonnet-5',
          input: 100000,
          cached: 80000,
          output: 1000,
          reasoning: 0
        }
      ]
    },
    {
      id: 'cli-zero',
      provider: 'copilot',
      project: '/repos/zero',
      branch: 'cold',
      started: now - 7 * 60000,
      turns: 1,
      events: [
        {
          time: now - 2 * 60000,
          model: 'claude-sonnet-5',
          input: 10000,
          cached: 0,
          output: 500,
          reasoning: 0
        }
      ]
    }
  ];

  // Unreported-only slice: cacheRate is null, not 0.
  const chatOnly = selectData(sessions, { period: '7', project: '/repos/client-apps' }, now);
  const chatKpis = computeKpis(chatOnly, sessions, now);
  assert.equal(chatKpis.curr.cacheRate, null);
  assert.equal(chatKpis.curr.cacheInput, 0);
  assert.equal(chatKpis.deltas.cachePp, null);
  assert.deepEqual(chatKpis.sparklines.cache, []);
  const chatBranches = computeBranchCosts(chatOnly.sessions);
  assert.equal(chatBranches.items[0].cacheRate, null);
  const chatXray = computeSessionXray(sessions[0]);
  assert.equal(chatXray.stats.cacheRate, null);
  assert.equal(chatXray.points[0].cacheRate, null);

  // Mixed slice: copilot-chat & cursor input must not dilute copilot's 80% cache hit rate.
  const mixed = selectData(sessions.slice(0, 3), { period: '7' }, now);
  const mixedKpis = computeKpis(mixed, sessions.slice(0, 3), now);
  assert.equal(mixedKpis.curr.input, 250000);
  assert.equal(mixedKpis.curr.cacheInput, 100000);
  assert.equal(Number(mixedKpis.curr.cacheRate.toFixed(1)), 80.0);

  // Reporting provider with genuine 0 cached tokens still reports 0, not null.
  const cold = selectData(sessions, { period: '7', project: '/repos/zero' }, now);
  const coldKpis = computeKpis(cold, sessions, now);
  assert.equal(coldKpis.curr.cacheRate, 0);
});
