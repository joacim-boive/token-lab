import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  analyzeRunTrace,
  assessArenaEligibility,
  buildVerifyScriptOptions,
  calcTokPerSec,
  rectsIntersect,
  selectData,
  selectExperimentRange,
  projectName,
  sameProjectPath,
  experimentModels,
  filterExperiments,
  filterExperimentsByProject,
  collectExperimentModels,
  collectProjectOptions,
  filterOptions,
  computeKpis,
  computeBreakdowns,
  computeBranchCosts,
  computeBranchTotalForSession,
  attributePromptCosts,
  computeHeatmaps,
  computeSessionXray,
  sessionDrawerSignature,
  computeRecentFeed,
  computeInsights,
  computeExperimentHighscores,
  computeExperimentSummary,
  computeManualCohorts,
  modelsForAgent,
  buildTimeSeries,
  localDateKey,
  DEFAULT_PERIOD,
  VALID_TABS,
  SELECTION_STORAGE_KEY,
  TABLE_SORTS_STORAGE_KEY,
  readSelections,
  writeSelections,
  readTableSorts,
  writeTableSorts,
  toggleTableSort,
  sumEvents
} from '../public/analytics.js';
import { createApp } from '../server.mjs';
import { parseCopilot, walk } from '../collector.mjs';
import { buildComboEntries, renderComboHtml, resolveComboDisplay } from '../public/combo.js';
import {
  isNearBottom,
  renderExperimentProgress,
  resolveActivityScroll,
  shouldRefreshRunDrawer
} from '../public/experiments.js';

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

test('sessionDrawerSignature stays stable for completed session and changes on own updates or mode toggle', () => {
  const base = {
    id: 'sess-1',
    project: '/repo/token-lab',
    title: 'Fix scroll',
    branch: 'main',
    strategy: '',
    turns: 2,
    events: [
      { time: 1000, model: 'claude-sonnet-5', input: 1000, cached: 500, output: 100, reasoning: 0 }
    ]
  };
  const sigTurn = sessionDrawerSignature(base, 'turn');
  assert.equal(sigTurn, sessionDrawerSignature({ ...base, events: [...base.events] }, 'turn'));
  assert.notEqual(sigTurn, sessionDrawerSignature(base, 'cumulative'));
  assert.notEqual(
    sigTurn,
    sessionDrawerSignature(
      {
        ...base,
        events: [
          ...base.events,
          { time: 2000, model: 'claude-sonnet-5', input: 2000, cached: 1500, output: 200 }
        ]
      },
      'turn'
    )
  );
  assert.notEqual(sigTurn, sessionDrawerSignature({ ...base, strategy: 'compact' }, 'turn'));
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

  // Events outside the weeks window (older than calendar start or future) are excluded from matrix.
  const tooOld = new Date('2026-09-01T09:00:00').getTime();
  const future = new Date('2026-12-09T09:00:00').getTime();
  const hmWindowed = computeHeatmaps(
    [
      { time: tooOld, model: 'gpt-6-sol', input: 900000, cached: 0, output: 1000, reasoning: 0 },
      { time: future, model: 'gpt-6-sol', input: 900000, cached: 0, output: 1000, reasoning: 0 },
      ...events
    ],
    now,
    4
  );
  assert.equal(hmWindowed.peakSlot.hour, 14);
  assert.equal(
    hmWindowed.matrix.flat().reduce((s, c) => s + c.stats.count, 0),
    3
  );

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

test('project path matching, experiment filtering, and combined project options', () => {
  assert.equal(sameProjectPath('/Repos/token-lab', '/Repos/token-lab/'), true);
  assert.equal(sameProjectPath('/Repos/token-lab', '/Repos/other'), false);
  assert.equal(sameProjectPath('', '/Repos/token-lab'), false);

  const exps = [
    { id: 'e1', repo: '/Repos/token-lab' },
    { id: 'e2', repo: '/Repos/token-lab/' },
    { id: 'e3', repo: '/Repos/other' }
  ];
  assert.equal(filterExperimentsByProject(exps, '').length, 3);
  assert.deepEqual(
    filterExperimentsByProject(exps, '/Repos/token-lab').map((e) => e.id),
    ['e1', 'e2']
  );

  const opts = collectProjectOptions(
    [{ project: '/Repos/token-lab' }, { project: '/Repos/api' }],
    [{ repo: '/Repos/token-lab/' }, { repo: '/Repos/exp-only' }]
  );
  assert.deepEqual(opts, ['/Repos/api', '/Repos/exp-only', '/Repos/token-lab']);
});

test('experiment model extraction, combination filtering, and co-occurrence counts', () => {
  const exps = [
    {
      id: 'pair-opus-gpt',
      name: 'Auth refactor benchmark',
      repo: '/Repos/token-lab',
      base_ref: 'feat/auth',
      prompt: 'Migrate session tokens',
      variants: [
        { id: 'v1', label: 'Opus', agent: 'claude', model: 'claude-opus-4-6' },
        { id: 'v2', label: 'GPT', agent: 'codex', model: 'gpt-5.3-codex' }
      ],
      runs: [
        { is_reference: true, config: { model: 'ignored-ref-model' } },
        { is_reference: false, config: { model: 'CLAUDE-OPUS-4-6', agent: 'claude' } }
      ],
      judge: { enabled: true, model: 'claude-sonnet-4-6' }
    },
    {
      id: 'trio-opus-gpt-sonnet',
      name: 'PR #42 replay',
      repo: '/Repos/token-lab',
      base_ref: 'main',
      source: { kind: 'pr', prId: '42', prTitle: 'Fix cache race', branch: 'fix/cache' },
      variants: [
        { id: 'v1', label: 'Opus', agent: 'claude', model: 'claude-opus-4-6' },
        { id: 'v2', label: 'GPT', agent: 'codex', model: 'gpt-5.3-codex' },
        { id: 'v3', label: 'Sonnet', agent: 'copilot', model: 'claude-sonnet-4-6' }
      ],
      runs: []
    },
    {
      id: 'solo-sonnet-other',
      name: 'Prompt brevity A/B',
      repo: '/Repos/other',
      base_ref: 'main',
      variants: [
        { id: 'v1', label: 'Base', agent: 'copilot', model: 'claude-sonnet-4-6' },
        { id: 'v2', label: 'Caveman', agent: 'copilot', model: 'claude-sonnet-4-6' }
      ],
      runs: []
    },
    {
      id: 'run-only-model',
      name: 'Legacy run',
      repo: '/Repos/token-lab',
      variants: [{ id: 'v1', label: 'Default', agent: 'copilot', model: '' }],
      runs: [{ is_reference: false, config: { model: 'gemini-2.5-pro', agent: 'copilot' } }]
    }
  ];

  // Skips reference runs, judge model, and deduplicates case-insensitively
  assert.deepEqual(experimentModels(exps[0]), ['claude-opus-4-6', 'gpt-5.3-codex']);
  assert.deepEqual(experimentModels(exps[2]), ['claude-sonnet-4-6']);
  assert.deepEqual(experimentModels(exps[3]), ['gemini-2.5-pro']);

  // Single model match (default: includes all)
  assert.deepEqual(
    filterExperiments(exps, { models: ['claude-sonnet-4-6'] }).map((e) => e.id),
    ['trio-opus-gpt-sonnet', 'solo-sonnet-other']
  );

  // Combination of models: includes all vs exact set
  assert.deepEqual(
    filterExperiments(exps, {
      models: ['claude-opus-4-6', 'gpt-5.3-codex'],
      matchMode: 'all'
    }).map((e) => e.id),
    ['pair-opus-gpt', 'trio-opus-gpt-sonnet']
  );
  assert.deepEqual(
    filterExperiments(exps, {
      models: ['claude-opus-4-6', 'gpt-5.3-codex'],
      matchMode: 'exact'
    }).map((e) => e.id),
    ['pair-opus-gpt']
  );
  // Single model in exact mode finds single-model A/B runs only
  assert.deepEqual(
    filterExperiments(exps, {
      models: ['claude-sonnet-4-6'],
      matchMode: 'exact'
    }).map((e) => e.id),
    ['solo-sonnet-other']
  );

  // Free-text search supports space and + combinations across models, PR metadata, and project
  assert.deepEqual(
    filterExperiments(exps, { query: 'opus + gpt-5' }).map((e) => e.id),
    ['pair-opus-gpt', 'trio-opus-gpt-sonnet']
  );
  assert.deepEqual(
    filterExperiments(exps, { query: 'sonnet cache' }).map((e) => e.id),
    ['trio-opus-gpt-sonnet']
  );
  assert.deepEqual(
    filterExperiments(exps, { project: '/Repos/token-lab', models: ['claude-sonnet-4-6'] }).map(
      (e) => e.id
    ),
    ['trio-opus-gpt-sonnet']
  );

  // Co-occurrence counts reflect remaining matches when adding another model
  const pills = collectExperimentModels(exps, {
    selectedModels: ['claude-opus-4-6'],
    matchMode: 'all'
  });
  const byModel = new Map(pills.map((p) => [p.model, p]));
  assert.equal(byModel.get('claude-opus-4-6').selected, true);
  assert.equal(byModel.get('claude-opus-4-6').matchCount, 2);
  assert.equal(byModel.get('gpt-5.3-codex').matchCount, 2);
  assert.equal(byModel.get('claude-sonnet-4-6').matchCount, 1);
  assert.equal(byModel.get('gemini-2.5-pro').matchCount, 0);

  // Preserves active selected model pill even when switched to a project without that model
  const otherProjectPills = collectExperimentModels([exps[2]], {
    selectedModels: ['gpt-5.3-codex']
  });
  assert.equal(otherProjectPills.find((p) => p.model === 'gpt-5.3-codex')?.selected, true);
  assert.equal(otherProjectPills.find((p) => p.model === 'gpt-5.3-codex')?.matchCount, 0);
});

test('computeExperimentHighscores aggregates, ranks, filters, and sorts models and configs', () => {
  assert.equal(VALID_TABS.has('highscores'), true);

  const exps = [
    {
      id: 'exp-1',
      name: 'Replay auth PR',
      mode: 'replay',
      repo: '/Repos/token-lab',
      verify_cmd: 'pnpm test',
      variants: [],
      runs: [
        {
          id: 'r-ref',
          variant_id: 'ref',
          is_reference: true,
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 5000,
          total_tokens: 1000,
          est_cost_usd: 0.01,
          config: { agent: 'copilot', model: 'original-pr' }
        },
        {
          id: 'r-opus-1',
          variant_id: 'v1',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 40000,
          total_tokens: 60000,
          est_cost_usd: 0.6,
          judge_score: 4.5,
          human_score: 5,
          config: {
            agent: 'claude',
            model: 'claude-opus-4-6',
            effort: 'high',
            rtk: 'off',
            instructions: 'project',
            mcp: 'off'
          }
        },
        {
          id: 'r-gpt-1',
          variant_id: 'v2',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 20000,
          total_tokens: 40000,
          est_cost_usd: 0.2,
          judge_score: 4.0,
          config: {
            agent: 'codex',
            model: 'gpt-5.3-codex',
            effort: 'default',
            rtk: 'on',
            instructions: 'project',
            mcp: 'off'
          }
        },
        {
          id: 'r-running',
          variant_id: 'v3',
          status: 'running',
          config: { agent: 'copilot', model: 'in-progress-model' }
        }
      ],
      arena_result: {
        blindingMap: {
          'Candidate A': { runId: 'r-ref', isReference: true },
          'Candidate B': { runId: 'r-opus-1', isReference: false },
          'Candidate C': { runId: 'r-gpt-1', isReference: false }
        },
        verdict: {
          outcome: 'winner',
          winner: 'Candidate B',
          scores: {
            'Candidate A': { overall: 4.2, disqualified: false },
            'Candidate B': { overall: 4.8, disqualified: false },
            'Candidate C': { overall: 4.1, disqualified: false }
          }
        }
      }
    },
    {
      id: 'exp-2',
      name: 'Brevity A/B',
      mode: 'ab',
      repo: '/Repos/token-lab',
      verify_cmd: 'pnpm test',
      variants: [],
      runs: [
        {
          id: 'r-opus-2',
          variant_id: 'v1',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 30000,
          total_tokens: 50000,
          est_cost_usd: 0.4,
          config: {
            agent: 'claude',
            model: 'claude-opus-4-6',
            effort: 'default',
            rtk: 'on',
            instructions: 'custom',
            mcp: 'off'
          }
        },
        {
          id: 'r-sonnet-fail',
          variant_id: 'v2',
          status: 'done',
          verify_exit_code: 1,
          duration_ms: 15000,
          total_tokens: 30000,
          est_cost_usd: 0.15,
          config: {
            agent: 'copilot',
            model: 'claude-sonnet-4-6',
            effort: 'default',
            rtk: 'off',
            instructions: 'project',
            mcp: 'off'
          }
        }
      ],
      arena_result: {
        blindingMap: {
          'Candidate A': { runId: 'r-opus-2', isReference: false },
          'Candidate B': { runId: 'r-sonnet-fail', isReference: false }
        },
        verdict: {
          outcome: 'no_passing_candidate',
          winner: null,
          scores: {
            'Candidate A': { overall: 4.0, disqualified: false },
            'Candidate B': { overall: 4.9, disqualified: true }
          }
        }
      }
    },
    {
      id: 'exp-3',
      name: 'Other repo run',
      mode: 'ab',
      repo: '/Repos/other',
      verify_cmd: '',
      variants: [],
      runs: [
        {
          id: 'r-other',
          variant_id: 'v1',
          status: 'done',
          duration_ms: 10000,
          total_tokens: 10000,
          est_cost_usd: 0.05,
          config: { agent: 'copilot', model: 'gemini-2.5-pro' }
        }
      ]
    }
  ];

  // Default grouping by model on token-lab project excludes reference, running, and other-project runs
  const board = computeExperimentHighscores(exps, { project: '/Repos/token-lab' });
  assert.equal(board.totalExperiments, 2);
  assert.equal(board.totalRuns, 4);
  assert.deepEqual(board.availableAgents, ['claude', 'codex', 'copilot']);
  assert.deepEqual(
    board.entries.map((e) => e.model),
    ['claude-opus-4-6', 'gpt-5.3-codex', 'claude-sonnet-4-6']
  );

  const opus = board.entries[0];
  assert.equal(opus.runs, 2);
  assert.equal(opus.passedRuns, 2);
  assert.equal(opus.passRate, 100);
  assert.equal(opus.arenaBattles, 2);
  assert.equal(opus.arenaWins, 1);
  assert.equal(opus.arenaWinRate, 50);
  assert.equal(opus.costPerSuccess, 0.5);

  // Disqualified arena score is ignored on failing sonnet run
  const sonnet = board.entries[2];
  assert.equal(sonnet.passRate, 0);
  assert.equal(sonnet.arenaWins, 0);
  assert.equal(sonnet.avgArenaScore, null);
  assert.equal(sonnet.qualityScore, null);
  assert.equal(sonnet.costPerSuccess, null);

  // Leaders strip picks right winners
  assert.equal(board.leaders.overall.model, 'claude-opus-4-6');
  assert.equal(board.leaders.arena.model, 'claude-opus-4-6');
  assert.equal(board.leaders.fastest.model, 'gpt-5.3-codex');
  assert.equal(board.leaders.bestValue.model, 'gpt-5.3-codex');

  // Sorting: ascending cost puts gpt-5.3-codex first and pushes null cost (sonnet) last
  const byCostAsc = computeExperimentHighscores(exps, {
    project: '/Repos/token-lab',
    sort: { key: 'cost', dir: 1 }
  });
  assert.deepEqual(
    byCostAsc.entries.map((e) => e.model),
    ['gpt-5.3-codex', 'claude-opus-4-6', 'claude-sonnet-4-6']
  );

  // Filters: mode, agent, minRuns, scoredOnly, query
  assert.deepEqual(
    computeExperimentHighscores(exps, { project: '/Repos/token-lab', mode: 'replay' }).entries.map(
      (e) => e.model
    ),
    ['claude-opus-4-6', 'gpt-5.3-codex']
  );
  assert.deepEqual(
    computeExperimentHighscores(exps, { project: '/Repos/token-lab', agent: 'codex' }).entries.map(
      (e) => e.model
    ),
    ['gpt-5.3-codex']
  );
  assert.deepEqual(
    computeExperimentHighscores(exps, { project: '/Repos/token-lab', minRuns: 2 }).entries.map(
      (e) => e.model
    ),
    ['claude-opus-4-6']
  );
  assert.deepEqual(
    computeExperimentHighscores(exps, {
      project: '/Repos/token-lab',
      scoredOnly: true
    }).entries.map((e) => e.model),
    ['claude-opus-4-6', 'gpt-5.3-codex', 'claude-sonnet-4-6']
  );
  assert.deepEqual(
    computeExperimentHighscores(exps, { query: 'gemini' }).entries.map((e) => e.model),
    ['gemini-2.5-pro']
  );

  // Group by model + settings splits the two claude-opus-4-6 configurations
  const byConfig = computeExperimentHighscores(exps, {
    project: '/Repos/token-lab',
    groupBy: 'config',
    query: 'rtk:on'
  });
  assert.deepEqual(byConfig.entries.map((e) => e.model).toSorted(), [
    'claude-opus-4-6',
    'gpt-5.3-codex'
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
              const shotPath = path.join(sessDir, 'shot.png');
              await writeFile(
                shotPath,
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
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
                    data: {
                      content: 'Build live dashboard',
                      attachments: [
                        {
                          type: 'file',
                          path: shotPath,
                          displayName: 'shot.png',
                          mimeType: 'image/png'
                        }
                      ]
                    }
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
    assert.deepEqual(preview.prompts[0].images, [{ index: 0, name: 'shot.png' }]);
    assert.equal(preview.files[0].path, '/repos/demo/index.js');

    const okAtt = await fetch(`${base}/api/session/attachment?id=live-1&att=0`);
    assert.equal(okAtt.status, 200);
    assert.equal(okAtt.headers.get('content-type'), 'image/png');
    assert.equal(okAtt.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await okAtt.arrayBuffer()).byteLength, 8);

    const badAtt = await fetch(`${base}/api/session/attachment?id=live-1&att=abc`);
    assert.equal(badAtt.status, 400);
    const missAtt = await fetch(`${base}/api/session/attachment?id=live-1&att=1`);
    assert.equal(missAtt.status, 404);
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

test('experiment progress counts failed runs as finished, not queued', () => {
  const summary = computeExperimentSummary({}, [
    { variant_id: 'a', status: 'done' },
    { variant_id: 'b', status: 'failed' },
    { variant_id: 'a', status: 'running' },
    { variant_id: 'a', status: 'queued' }
  ]);
  const html = renderExperimentProgress(summary);
  assert.match(html, /2\/4 finished \(50%\).*1 active.*1 queued.*1 failed/);
  assert.match(html, /<progress .*value="2" max="4"/);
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
  const repeated = computeExperimentSummary(experiment, [
    ...runs,
    { ...runs[3], id: 'r5', repeat_index: 2, duration_ms: 900000, total_tokens: 900000 }
  ]);
  assert.equal(repeated.variants.length, 3);
  assert.equal(repeated.variants[2].medianDurationMs, 25000);
  assert.equal(repeated.variants[2].medianTokens, 30000);
  assert.equal(base.tokensPerSuccess, 100000);
  assert.equal(rtk.tokensPerSuccess, 60000);
  assert.equal(Math.round(rtk.deltaTokensPerSuccessPct), -40);
  assert.equal(Math.round(rtk.deltaDurationPct), -25);
  assert.equal(base.medianTokPerSec, 500);
  assert.equal(base.deltaTokPerSecPct, 0);
  assert.equal(Math.round(rtk.medianTokPerSec), 333);
  assert.equal(Math.round(rtk.deltaTokPerSecPct), -33);
  assert.equal(calcTokPerSec(0, 1000), null);
  assert.equal(calcTokPerSec(500, 0), null);
  assert.equal(calcTokPerSec(500, null), null);
  assert.equal(calcTokPerSec(500, 2000), 250);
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

test('combo entries filter by label/sub, support custom values, and resolve display state', () => {
  const models = ['claude-sonnet-4-6', 'gpt-5.4', 'gemini-3-flash'];

  // Empty query includes clear option and keeps custom currentValue visible.
  const initial = buildComboEntries(models, {
    searchable: true,
    allowCustom: true,
    emptyLabel: 'Default (auto)',
    currentValue: 'my-custom-model'
  });
  assert.equal(initial[0].value, '');
  assert.equal(initial[0].label, 'Default (auto)');
  assert.equal(initial[1].value, 'my-custom-model');
  assert.equal(initial[1].sub, 'custom');

  // Partial query filters known options first and offers custom value at the end.
  const partial = buildComboEntries(models, {
    query: 'sonnet',
    searchable: true,
    allowCustom: true,
    emptyLabel: 'Default (auto)'
  });
  assert.deepEqual(
    partial.map((e) => e.value),
    ['claude-sonnet-4-6', 'sonnet']
  );
  assert.equal(partial[1].isCustomAction, true);

  // Exact match does not duplicate as a custom action.
  const exact = buildComboEntries(models, {
    query: 'gpt-5.4',
    searchable: true,
    allowCustom: true
  });
  assert.deepEqual(
    exact.map((e) => e.value),
    ['gpt-5.4']
  );

  // Sub-label filtering (repo path) works via filterOptions.
  const repos = [{ value: '/work/token-lab', label: 'token-lab (github)', sub: '/work/token-lab' }];
  assert.equal(buildComboEntries(repos, { query: 'work github', searchable: true }).length, 1);

  // Display resolves placeholder vs selected vs allLabel.
  const emptyDisp = resolveComboDisplay(models, '', { placeholder: 'Model (optional)' });
  assert.equal(emptyDisp.text, 'Model (optional)');
  assert.equal(emptyDisp.isPlaceholder, true);

  const allDisp = resolveComboDisplay(models, '', { allLabel: 'All models' });
  assert.equal(allDisp.text, 'All models');
  assert.equal(allDisp.isPlaceholder, false);

  const customDisp = resolveComboDisplay(models, 'custom-x', { placeholder: 'Model (optional)' });
  assert.equal(customDisp.text, 'custom-x');
  assert.equal(customDisp.isPlaceholder, false);

  // renderComboHtml emits searchable popover only when searchable=true and escapes values.
  const html = renderComboHtml({
    value: 'gpt-5.4',
    options: models,
    searchable: true,
    inputAttrs: { 'data-arena-compare': 'left' }
  });
  assert.ok(html.includes('class="combo-search"'));
  assert.ok(html.includes('data-arena-compare="left"'));
  assert.ok(!html.includes('<select'));
});

test('selection persistence defaults to today and restores valid saved selections', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };

  // Empty storage defaults to today on overview with no filters.
  assert.deepEqual(readSelections(storage), {
    tab: 'overview',
    period: DEFAULT_PERIOD,
    provider: '',
    project: '',
    branch: '',
    model: '',
    customDay: null
  });
  assert.equal(DEFAULT_PERIOD, 'today');

  // Round-trip valid selections across reloads.
  writeSelections(storage, {
    tab: 'sessions',
    period: '7',
    provider: 'copilot',
    project: '/repos/token-lab',
    branch: 'feat/persist',
    model: 'claude-sonnet-4-6',
    customDay: '2026-12-09'
  });
  assert.deepEqual(readSelections(storage), {
    tab: 'sessions',
    period: '7',
    provider: 'copilot',
    project: '/repos/token-lab',
    branch: 'feat/persist',
    model: 'claude-sonnet-4-6',
    customDay: '2026-12-09'
  });

  // Invalid or corrupted persisted values fall back cleanly.
  store.set(
    SELECTION_STORAGE_KEY,
    JSON.stringify({
      tab: 'unknown-tab',
      period: '999',
      provider: 42,
      project: '/repos/a',
      customDay: 'not-a-date'
    })
  );
  assert.deepEqual(readSelections(storage), {
    tab: 'overview',
    period: 'today',
    provider: '',
    project: '/repos/a',
    branch: '',
    model: '',
    customDay: null
  });

  store.set(SELECTION_STORAGE_KEY, '{broken json');
  assert.equal(readSelections(storage).period, 'today');

  // Throwing storage degrades safely without throwing.
  const brokenStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota');
    }
  };
  assert.doesNotThrow(() => writeSelections(brokenStorage, { period: '30' }));
  assert.equal(readSelections(brokenStorage).period, 'today');

  // selectData defaults to today when period is omitted.
  const now = new Date(2026, 11, 10, 14, 0, 0).getTime();
  const sessions = [
    {
      id: 'today-s',
      provider: 'copilot',
      project: '/repos/a',
      started: now - 60000,
      turns: 1,
      events: [{ time: now - 60000, model: 'gpt-5', input: 100, cached: 0, output: 20 }]
    },
    {
      id: 'old-s',
      provider: 'copilot',
      project: '/repos/a',
      started: now - 3 * DAY,
      turns: 1,
      events: [{ time: now - 3 * DAY, model: 'gpt-5', input: 100, cached: 0, output: 20 }]
    }
  ];
  const defSel = selectData(sessions, {}, now);
  assert.deepEqual(
    defSel.sessions.map((s) => s.id),
    ['today-s']
  );
});

test('modelsForAgent filters models per CLI agent and excludes cursor/copilot-chat-only names from copilot', () => {
  const sessions = [
    {
      provider: 'cursor',
      events: [{ model: 'auto-smart' }, { model: 'composer-2' }, { model: 'claude-opus-5-5' }]
    },
    {
      provider: 'copilot-chat',
      events: [{ model: 'claude-opus-5-5' }, { model: 'gpt-5.5-2026-04-23' }]
    },
    {
      provider: 'copilot',
      events: [{ model: 'claude-opus-5.5' }, { model: 'gpt-6.2-sol' }]
    },
    { provider: 'codex', events: [{ model: 'gpt-5.3-codex' }] }
  ];
  const caps = {
    copilot: { available: true, models: ['auto', 'claude-sonnet-5.5', 'claude-opus-5.5'] }
  };

  const copilotModels = modelsForAgent('copilot', sessions, caps);
  // Live capability list is authoritative — stale/retired session models are excluded
  assert.deepEqual(copilotModels, ['auto', 'claude-sonnet-5.5', 'claude-opus-5.5']);
  assert.ok(!copilotModels.includes('gpt-6.2-sol'));
  assert.ok(!copilotModels.includes('auto-smart'));
  assert.ok(!copilotModels.includes('composer-2'));
  assert.ok(!copilotModels.includes('claude-opus-5-5'));

  // Without capability catalog, still falls back to copilot sessions only (+ auto)
  const copilotNoCaps = modelsForAgent('copilot', sessions, null);
  assert.deepEqual(copilotNoCaps, ['auto', 'claude-opus-5.5', 'gpt-6.2-sol']);

  // Codex uses live capability models when present, falling back to codex sessions otherwise
  assert.deepEqual(modelsForAgent('codex', sessions, caps), ['gpt-5.3-codex']);
  assert.deepEqual(
    modelsForAgent('codex', sessions, {
      ...caps,
      codex: { available: true, models: ['gpt-6.2-sol'] }
    }),
    ['gpt-6.2-sol']
  );
  assert.deepEqual(modelsForAgent('claude', sessions, caps), ['claude-opus-5-5']);
});

test('assessArenaEligibility distinguishes all-pass, partial-pass vs PR, and nothing-to-compare', () => {
  const exp = { verify_cmd: 'npm test' };
  const refPass = {
    id: 'ref',
    variant_id: 'reference',
    variant_label: 'Original PR #1',
    is_reference: true,
    status: 'done',
    verify_exit_code: null
  };
  const m1Pass = {
    id: 'r1',
    variant_id: 'm-1',
    variant_label: 'copilot · auto',
    is_reference: false,
    status: 'done',
    verify_exit_code: 0
  };
  const m1Fail = { ...m1Pass, verify_exit_code: 1 };
  const m2Fail = {
    id: 'r2',
    variant_id: 'm-2',
    variant_label: 'copilot · claude-sonnet-5.5',
    is_reference: false,
    status: 'failed',
    verify_exit_code: 1
  };

  // All candidate runs fail -> only Original passes, nothing to compare
  const allCandFail = assessArenaEligibility([refPass, m1Fail, m2Fail], exp);
  assert.equal(allCandFail.canComparePassing, false);
  assert.equal(allCandFail.canComparePartial, false);
  assert.equal(allCandFail.passing.length, 1);
  assert.equal(allCandFail.failed.length, 2);
  assert.match(allCandFail.skipReason, /All candidate runs failed/);

  // 1 candidate passes, 1 fails, Original passes -> partial pass eligible vs PR
  const partial = assessArenaEligibility([refPass, m1Pass, m2Fail], exp);
  assert.equal(partial.canComparePassing, true);
  assert.equal(partial.allPassed, false);
  assert.equal(partial.canComparePartial, true);
  assert.deepEqual(
    partial.passing.map((r) => r.id),
    ['ref', 'r1']
  );
  assert.match(partial.skipReason, /1 run failed/);
  assert.match(partial.skipReason, /Original PR/);

  // All pass -> full eligibility
  const allOk = assessArenaEligibility([refPass, m1Pass], exp);
  assert.equal(allOk.allPassed, true);
  assert.equal(allOk.canComparePartial, false);
  assert.equal(allOk.skipReason, '');
});

test('live activity stream tails latest entry and preserves manual scroll position', () => {
  assert.equal(isNearBottom(null), false);
  assert.equal(isNearBottom({ scrollHeight: 460, scrollTop: 0, clientHeight: 460 }), true);
  assert.equal(isNearBottom({ scrollHeight: 1500, scrollTop: 1000, clientHeight: 460 }), true);
  assert.equal(isNearBottom({ scrollHeight: 1500, scrollTop: 200, clientHeight: 460 }), false);

  // Fresh open / run switch / filter change on live run -> tail bottom
  assert.deepEqual(resolveActivityScroll({ prevList: null, sameList: false, isLive: true }), {
    stickToBottom: true,
    scrollTop: null
  });
  // Fresh open on completed run -> start at top
  assert.deepEqual(resolveActivityScroll({ prevList: null, sameList: false, isLive: false }), {
    stickToBottom: false,
    scrollTop: null
  });
  // Background re-render while tailing live run -> keep pinned to bottom
  assert.deepEqual(
    resolveActivityScroll({
      prevList: { scrollHeight: 2000, scrollTop: 1540, clientHeight: 460 },
      sameList: true,
      isLive: true
    }),
    { stickToBottom: true, scrollTop: null }
  );
  // Background re-render after user scrolled up -> preserve scroll offset instead of jumping to top
  assert.deepEqual(
    resolveActivityScroll({
      prevList: { scrollHeight: 2000, scrollTop: 320, clientHeight: 460 },
      sameList: true,
      isLive: true
    }),
    { stickToBottom: false, scrollTop: 320 }
  );
  // Switching run/filter on live run ignores previous list's scrollTop and tails bottom
  assert.deepEqual(
    resolveActivityScroll({
      prevList: { scrollHeight: 2000, scrollTop: 320, clientHeight: 460 },
      sameList: false,
      isLive: true
    }),
    { stickToBottom: true, scrollTop: null }
  );
  // Completed run preserves exact scrollTop even when near bottom
  assert.deepEqual(
    resolveActivityScroll({
      prevList: { scrollHeight: 2000, scrollTop: 1510, clientHeight: 460 },
      sameList: true,
      isLive: false
    }),
    { stickToBottom: false, scrollTop: 1510 }
  );
});

test('shouldRefreshRunDrawer skips full rebuild when unrelated agent runs update', () => {
  const completed = {
    status: 'done',
    finished_at: 1000,
    judge_json: null,
    human_score: null,
    human_notes: ''
  };

  // Unchanged completed run skips rebuild when sibling agent updates
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: false,
      isLive: false,
      hasLiveSnap: false,
      cached: completed,
      summaryRun: { ...completed }
    }),
    'none'
  );

  // Already-rendered live run with snapshot also skips full rebuild on sibling update
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: true,
      isLive: true,
      hasLiveSnap: true,
      cached: null,
      summaryRun: { status: 'running' }
    }),
    'none'
  );

  // Completed run with invalidated cache or changed judge/rating reloads in background
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: false,
      isLive: false,
      hasLiveSnap: false,
      cached: null,
      summaryRun: completed
    }),
    'reload'
  );
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: false,
      isLive: false,
      hasLiveSnap: false,
      cached: completed,
      summaryRun: { ...completed, judge_json: '{"overall":5}' }
    }),
    'reload'
  );

  // Live run finishing reloads completed detail without flashing loading state
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: true,
      isLive: false,
      hasLiveSnap: false,
      cached: null,
      summaryRun: completed
    }),
    'reload'
  );

  // Queued run starting or unrendered drawer triggers full render
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: true,
      wasLive: false,
      isLive: true,
      hasLiveSnap: false,
      cached: { ...completed, status: 'queued' },
      summaryRun: { status: 'running' }
    }),
    'render'
  );
  assert.equal(
    shouldRefreshRunDrawer({
      wasRendered: false,
      wasLive: false,
      isLive: false,
      hasLiveSnap: false,
      cached: completed,
      summaryRun: completed
    }),
    'render'
  );
});

test('buildVerifyScriptOptions formats monorepo scripts, prioritizes PR-touched workspaces, and filters via combo', () => {
  const scripts = [
    {
      name: 'pw:ci',
      command: 'playwright test',
      runCmd: 'pnpm pw:ci',
      workspace: '',
      workspacePath: '',
      packageName: 'portal-mono',
      isPlaywright: true,
      isTest: true
    },
    {
      name: 'test',
      command: 'vitest run',
      runCmd: 'pnpm --filter @portal/api run test',
      workspace: '@portal/api',
      workspacePath: 'apps/api',
      packageName: '@portal/api',
      isPlaywright: false,
      isTest: true
    },
    {
      name: 'unit-tests',
      command: 'vitest run',
      runCmd: 'pnpm --filter @portal/web run unit-tests',
      workspace: '@portal/web',
      workspacePath: 'apps/web',
      packageName: '@portal/web',
      isPlaywright: false,
      isTest: true
    }
  ];

  // PR touching apps/web floats @portal/web scripts to top with PR badge
  const opts = buildVerifyScriptOptions(scripts, {
    changedFiles: ['apps/web/src/components/Squircle.tsx']
  });
  assert.equal(opts[0].value, 'pnpm --filter @portal/web run unit-tests');
  assert.equal(opts[0].sub, 'PR · apps/web · vitest run');
  assert.equal(opts[1].value, 'pnpm pw:ci');
  assert.equal(opts[1].sub, 'PW · root · playwright test');

  // Filtering via combo matches workspace path, package name, script name, or underlying tool
  const filtered = buildComboEntries(opts, {
    query: 'web vitest',
    searchable: true,
    allowCustom: true
  });
  assert.equal(filtered[0].value, 'pnpm --filter @portal/web run unit-tests');
  assert.equal(filtered[1].isCustomAction, true);
});

test('selectExperimentRange handles Shift range, Cmd/Ctrl toggle, and rectsIntersect marquee hit-testing', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];

  // Shift+click forward from anchor selects inclusive range and preserves anchor
  const r1 = selectExperimentRange(ids, {
    currentIds: [],
    anchorId: 'b',
    targetId: 'd',
    shiftKey: true
  });
  assert.deepEqual([...r1.selectedIds], ['b', 'c', 'd']);
  assert.equal(r1.anchorId, 'b');

  // Subsequent Shift+click backward adjusts range around same anchor
  const r2 = selectExperimentRange(ids, {
    currentIds: r1.selectedIds,
    anchorId: r1.anchorId,
    targetId: 'a',
    shiftKey: true
  });
  assert.deepEqual([...r2.selectedIds], ['a', 'b']);
  assert.equal(r2.anchorId, 'b');

  // Cmd/Ctrl+click from single-view seeds anchor and toggles target
  const r3 = selectExperimentRange(ids, {
    currentIds: [],
    anchorId: 'a',
    targetId: 'd',
    toggleKey: true
  });
  assert.deepEqual([...r3.selectedIds], ['a', 'd']);
  assert.equal(r3.anchorId, 'd');

  // Cmd/Ctrl+click again removes target
  const r4 = selectExperimentRange(ids, {
    currentIds: r3.selectedIds,
    anchorId: r3.anchorId,
    targetId: 'd',
    toggleKey: true
  });
  assert.deepEqual([...r4.selectedIds], ['a']);

  // Plain click clears multi-select and moves anchor
  const r5 = selectExperimentRange(ids, {
    currentIds: r1.selectedIds,
    anchorId: r1.anchorId,
    targetId: 'e'
  });
  assert.equal(r5.selectedIds.size, 0);
  assert.equal(r5.anchorId, 'e');

  // Marquee intersection
  const box = { left: 10, top: 10, right: 100, bottom: 100 };
  assert.equal(rectsIntersect(box, { left: 50, top: 50, right: 120, bottom: 120 }), true);
  assert.equal(rectsIntersect(box, { left: 100, top: 100, right: 140, bottom: 140 }), true);
  assert.equal(rectsIntersect(box, { left: 101, top: 10, right: 140, bottom: 100 }), false);
});

test('analyzeRunTrace computes tool metrics, categories, activation, and separates Highscore configs', () => {
  const trace = [
    {
      kind: 'tool_call',
      tool: 'skill',
      skillName: 'tdd-check',
      summary: 'tdd-check',
      status: 'ok',
      elapsedMs: 800
    },
    { kind: 'tool_call', tool: 'grep', summary: 'buildKey', status: 'ok', elapsedMs: 1400 },
    { kind: 'tool_call', tool: 'grep', summary: 'buildKey', status: 'error', elapsedMs: 1900 },
    { kind: 'tool_call', tool: 'view', summary: 'src/a.js', status: 'ok', elapsedMs: 2500 },
    { kind: 'tool_call', tool: 'edit', summary: 'src/a.js', status: 'ok', elapsedMs: 5200 },
    { kind: 'tool_call', tool: 'bash', summary: 'pnpm test', status: 'ok', elapsedMs: 9100 },
    {
      kind: 'tool_call',
      tool: 'context7-query-docs',
      summary: 'react hooks',
      status: 'ok',
      elapsedMs: 10200
    }
  ];
  const cfg = {
    skills: { mode: 'select', enable: ['tdd-check', 'unused-skill'] },
    mcp: 'select',
    mcpServers: ['context7', 'sentry']
  };
  const m = analyzeRunTrace(trace, cfg);
  assert.equal(m.totalCalls, 7);
  assert.equal(m.errorCount, 1);
  assert.equal(m.duplicateCalls, 1);
  assert.equal(m.firstEditMs, 5200);
  assert.deepEqual(m.categories, {
    read: 1,
    search: 2,
    edit: 1,
    shell: 1,
    skill: 1,
    mcp: 1,
    other: 0
  });
  assert.deepEqual(m.skillActivation, [
    { name: 'tdd-check', count: 1, expected: true, status: 'activated' },
    { name: 'unused-skill', count: 0, expected: true, status: 'unused' }
  ]);
  assert.deepEqual(m.mcpActivation, [
    { name: 'context7', count: 1, expected: true, status: 'activated' },
    { name: 'sentry', count: 0, expected: true, status: 'unused' }
  ]);

  // Summary aggregates tool-efficiency medians and deltas
  const exp = { id: 'e-cfg', mode: 'ab', verify_cmd: '' };
  const sum = computeExperimentSummary(exp, [
    {
      id: 'r1',
      variant_id: 'v1',
      variant_label: 'Base',
      is_baseline: true,
      status: 'done',
      duration_ms: 20000,
      total_tokens: 10000,
      tool_calls: 10,
      config: {
        agent: 'copilot',
        model: 'm1',
        instructions: 'project',
        skills: { mode: 'none' },
        mcp: 'off'
      },
      trace_metrics: {
        errorCount: 2,
        duplicateCalls: 3,
        firstEditMs: 9000,
        skillActivation: [],
        mcpActivation: []
      }
    },
    {
      id: 'r2',
      variant_id: 'v2',
      variant_label: 'Local',
      is_baseline: false,
      status: 'done',
      duration_ms: 12000,
      total_tokens: 8000,
      tool_calls: 6,
      config: { agent: 'copilot', model: 'm1', instructions: 'working-tree', ...cfg },
      trace_metrics: m
    }
  ]);
  const v2 = sum.variants.find((v) => v.variantId === 'v2');
  assert.equal(v2.medianToolErrors, 1);
  assert.equal(v2.medianDuplicateCalls, 1);
  assert.equal(v2.medianFirstEditMs, 5200);
  assert.equal(v2.deltaToolErrors, -1);
  assert.ok(v2.deltaToolCallsPct < 0);
  assert.equal(v2.skillActivation.length, 2);

  // Highscores separate config variants by instructions/skills/mcp
  const hs = computeExperimentHighscores(
    [
      {
        id: 'e-cfg',
        mode: 'ab',
        repo: '/tmp/demo',
        verify_cmd: '',
        runs: [
          {
            id: 'r1',
            status: 'done',
            duration_ms: 20000,
            total_tokens: 10000,
            config: {
              agent: 'copilot',
              model: 'm1',
              effort: 'default',
              rtk: 'off',
              instructions: 'project',
              skills: { mode: 'none' },
              mcp: 'off'
            }
          },
          {
            id: 'r2',
            status: 'done',
            duration_ms: 12000,
            total_tokens: 8000,
            config: {
              agent: 'copilot',
              model: 'm1',
              effort: 'default',
              rtk: 'off',
              instructions: 'working-tree',
              ...cfg
            }
          }
        ]
      }
    ],
    { groupBy: 'config' }
  );
  assert.equal(hs.entries.length, 2);
  const localEntry = hs.entries.find((e) => e.settingsTags.includes('instr:local'));
  assert.ok(localEntry);
  assert.ok(localEntry.settingsTags.some((t) => t.startsWith('skills:')));
  assert.ok(localEntry.settingsTags.some((t) => t.startsWith('mcp:')));
});

test('credits aggregate across events, branches, experiments, and highscores with null-safe sorting', () => {
  // sumEvents returns null when no event reports credits, and exact sum when reported
  assert.equal(sumEvents([{ model: 'gpt-5', input: 1000, output: 200 }]).credits, null);
  assert.equal(
    sumEvents([
      { model: 'claude-sonnet-5.5', input: 1000, output: 200, credits: 1.5 },
      { model: 'claude-sonnet-5.5', input: 1000, output: 200, credits: 2.25 }
    ]).credits,
    3.75
  );

  // Branches aggregate credits & creditsPerSession
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const sel = selectData(
    [
      {
        id: 's1',
        provider: 'copilot',
        project: '/repo/a',
        branch: 'feat/credits',
        started: now - 1000,
        turns: 2,
        events: [
          {
            time: now - 500,
            model: 'claude-sonnet-5.5',
            input: 10000,
            cached: 0,
            output: 500,
            credits: 4.5
          }
        ]
      },
      {
        id: 's2',
        provider: 'codex',
        project: '/repo/a',
        branch: 'feat/no-credits',
        started: now - 2000,
        turns: 1,
        events: [{ time: now - 1500, model: 'gpt-5.3-codex', input: 10000, cached: 0, output: 500 }]
      }
    ],
    { period: '0' },
    now
  );
  const br = computeBranchCosts(sel.sessions);
  const withCr = br.items.find((b) => b.branch === 'feat/credits');
  const withoutCr = br.items.find((b) => b.branch === 'feat/no-credits');
  assert.equal(withCr.credits, 4.5);
  assert.equal(withCr.creditsPerSession, 4.5);
  assert.equal(withoutCr.credits, null);
  assert.equal(br.totalCredits, 4.5);

  // Experiment summary & Highscores compute credits/pass and sort nulls last
  const exps = [
    {
      id: 'exp-cr',
      mode: 'ab',
      repo: '/repo/a',
      verify_cmd: 'pnpm test',
      variants: [
        {
          id: 'v1',
          label: 'Sonnet',
          isBaseline: true,
          agent: 'copilot',
          model: 'claude-sonnet-5.5'
        },
        {
          id: 'v2',
          label: 'Haiku',
          isBaseline: false,
          agent: 'copilot',
          model: 'claude-haiku-5.5'
        },
        { id: 'v3', label: 'Codex', isBaseline: false, agent: 'codex', model: 'gpt-5.3-codex' }
      ],
      runs: [
        {
          id: 'r1',
          variant_id: 'v1',
          variant_label: 'Sonnet',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 10000,
          total_tokens: 20000,
          est_cost_usd: 0.2,
          credits: 12,
          config: { agent: 'copilot', model: 'claude-sonnet-5.5' }
        },
        {
          id: 'r2',
          variant_id: 'v2',
          variant_label: 'Haiku',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 8000,
          total_tokens: 15000,
          est_cost_usd: 0.05,
          credits: 2.5,
          config: { agent: 'copilot', model: 'claude-haiku-5.5' }
        },
        {
          id: 'r3',
          variant_id: 'v3',
          variant_label: 'Codex',
          status: 'done',
          verify_exit_code: 0,
          duration_ms: 9000,
          total_tokens: 18000,
          est_cost_usd: 0.1,
          credits: null,
          config: { agent: 'codex', model: 'gpt-5.3-codex' }
        }
      ]
    }
  ];
  const sum = computeExperimentSummary(exps[0], exps[0].runs);
  assert.equal(sum.variants.find((v) => v.variantId === 'v2').medianCredits, 2.5);
  assert.equal(sum.variants.find((v) => v.variantId === 'v3').medianCredits, null);

  const asc = computeExperimentHighscores(exps, { sort: { key: 'credits', dir: 1 } });
  assert.deepEqual(
    asc.entries.map((e) => e.model),
    ['claude-haiku-5.5', 'claude-sonnet-5.5', 'gpt-5.3-codex']
  );
  const desc = computeExperimentHighscores(exps, { sort: { key: 'credits', dir: -1 } });
  assert.deepEqual(
    desc.entries.map((e) => e.model),
    ['claude-sonnet-5.5', 'claude-haiku-5.5', 'gpt-5.3-codex']
  );
});

test('table sort settings toggle, validate, and persist via storage', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v))
  };

  const defaults = readTableSorts(storage);
  assert.deepEqual(defaults.sessions, { key: 'started', dir: -1 });
  assert.deepEqual(defaults.highscores, { key: 'score', dir: -1 });
  assert.deepEqual(defaults.expVariants, { key: 'order', dir: 1 });

  // First click on credits in sessions -> desc; second click -> asc
  let next = toggleTableSort(defaults, 'sessions', 'credits');
  assert.deepEqual(next.sessions, { key: 'credits', dir: -1 });
  next = toggleTableSort(next, 'sessions', 'credits');
  assert.deepEqual(next.sessions, { key: 'credits', dir: 1 });

  // First click on credits in highscores -> asc (lower credits/pass is better)
  next = toggleTableSort(next, 'highscores', 'credits');
  assert.deepEqual(next.highscores, { key: 'credits', dir: 1 });

  // Persist and restore cleanly
  writeTableSorts(storage, next);
  assert.ok(mem.has(TABLE_SORTS_STORAGE_KEY));
  const restored = readTableSorts(storage);
  assert.deepEqual(restored.sessions, { key: 'credits', dir: 1 });
  assert.deepEqual(restored.highscores, { key: 'credits', dir: 1 });

  // Invalid stored keys/directions fall back to defaults
  storage.setItem(
    TABLE_SORTS_STORAGE_KEY,
    JSON.stringify({ sessions: { key: 'nonexistent', dir: 99 }, branches: 'bad' })
  );
  const sanitized = readTableSorts(storage);
  assert.deepEqual(sanitized.sessions, { key: 'started', dir: -1 });
  assert.deepEqual(sanitized.branches, { key: 'cost', dir: -1 });
});

test('analyzeRunTrace computes maxTurnGapMs and stallCount while ignoring setup/verify phases', () => {
  const trace = [
    { kind: 'phase', tool: 'setup', elapsedMs: 1000 },
    { kind: 'phase', tool: 'agent', elapsedMs: 90_000 },
    {
      kind: 'tool_call',
      tool: 'view',
      summary: 'a.ts',
      status: 'ok',
      elapsedMs: 95_000,
      durationMs: 2_000
    },
    {
      kind: 'tool_call',
      tool: 'view',
      summary: 'b.ts',
      status: 'error',
      elapsedMs: 290_000,
      durationMs: 100
    },
    { kind: 'phase', tool: 'verify', elapsedMs: 400_000 },
    { kind: 'phase', tool: 'agent', elapsedMs: 405_000 },
    { kind: 'message', tool: '', summary: 'retry', status: 'ok', elapsedMs: 470_000 }
  ];
  const m = analyzeRunTrace(trace, {});
  // Gap 1: 95s - 90s = 5s; Gap 2: 290s - (95s + 2s) = 193s (stall >=120s); Gap 3: 470s - 405s = 65s (not stall)
  assert.equal(m.maxTurnGapMs, 193_000);
  assert.equal(m.stallCount, 1);
});

test('analyzeRunTrace counts graphifyCalls and highscores separate graphify configs', () => {
  const trace = [
    {
      kind: 'tool_call',
      tool: 'bash',
      summary: 'graphify query "useOrders"',
      status: 'ok',
      elapsedMs: 1000
    },
    {
      kind: 'tool_call',
      tool: 'view',
      summary: 'graphify-out/GRAPH_REPORT.md',
      status: 'ok',
      elapsedMs: 2000
    },
    { kind: 'tool_call', tool: 'grep', summary: 'useOrders', status: 'ok', elapsedMs: 3000 }
  ];
  const m = analyzeRunTrace(trace, {});
  assert.equal(m.graphifyCalls, 2);

  const hs = computeExperimentHighscores(
    [
      {
        id: 'e-gr',
        mode: 'ab',
        repo: '/tmp/demo',
        verify_cmd: '',
        runs: [
          {
            id: 'r1',
            status: 'done',
            duration_ms: 20000,
            total_tokens: 10000,
            config: {
              agent: 'copilot',
              model: 'm1',
              rtk: 'off',
              graphify: 'off',
              instructions: 'project'
            }
          },
          {
            id: 'r2',
            status: 'done',
            duration_ms: 14000,
            total_tokens: 7000,
            config: {
              agent: 'copilot',
              model: 'm1',
              rtk: 'off',
              graphify: 'on',
              instructions: 'project'
            }
          }
        ]
      }
    ],
    { groupBy: 'config' }
  );
  assert.equal(hs.entries.length, 2);
  const grEntry = hs.entries.find((e) => e.settingsTags.includes('graphify:on'));
  assert.ok(grEntry);
});
