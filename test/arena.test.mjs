import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blindCandidates,
  buildRound1Prompt,
  enforceTestGate,
  extractJsonObject,
  runAdversarialArena
} from '../arena.mjs';
import {
  buildVariantColorMap,
  computeScatterLayout,
  renderArenaSection,
  renderExperimentScatter,
  resolveArenaConfig
} from '../public/experiments.js';

const sampleExp = {
  id: 'exp-1',
  prompt: 'Add mul(a, b) and keep sum(a, b) working.',
  verify_cmd: 'pnpm pw:wm'
};

const sampleRuns = [
  {
    id: 'run-orig',
    variant_id: 'reference',
    variant_label: 'Original PR #421',
    is_reference: 1,
    status: 'done',
    verify_exit_code: 0,
    verify_output: 'All 4 tests passed',
    diff_files: 2,
    diff_added: 12,
    diff_deleted: 1,
    diff_patch:
      'diff --git a/src/calc.js b/src/calc.js\n+export const mul = (a, b) => a * b;\ndiff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n+huge-lock-entry\n'
  },
  {
    id: 'run-model-a',
    variant_id: 'v-1',
    variant_label: 'claude · sonnet-4.5',
    is_reference: 0,
    status: 'done',
    verify_exit_code: 0,
    verify_output: 'All 4 tests passed',
    diff_files: 1,
    diff_added: 4,
    diff_deleted: 0,
    diff_patch:
      'diff --git a/src/calc.js b/src/calc.js\n+export function mul(a, b) { return a * b; }\n'
  }
];

test('Arena refuses incomplete candidate patches before spending credits', async () => {
  for (const diff_patch of ['', '+partial\n…[truncated]', 'x'.repeat(33000)]) {
    const runs = [sampleRuns[0], { ...sampleRuns[1], diff_patch }];
    let calls = 0;
    await assert.rejects(
      runAdversarialArena({
        experiment: sampleExp,
        runs,
        arenaConfig: {},
        invokePrompt: async () => {
          calls++;
          return { stdout: '{}' };
        }
      }),
      /run-model-a/
    );
    assert.equal(calls, 0);
  }
});

test('blindCandidates strips identifying labels and omits lockfile hunks', () => {
  const { blinded, blindingMap } = blindCandidates(sampleRuns, sampleExp, {
    shuffle: (arr) => arr.toReversed()
  });
  assert.equal(blinded.length, 2);
  assert.equal(blinded[0].label, 'Candidate A');
  assert.equal(blindingMap['Candidate A'].runId, 'run-model-a');
  assert.equal(blindingMap['Candidate B'].isReference, true);

  const prompt = buildRound1Prompt(sampleExp, blinded);
  assert.doesNotMatch(prompt, /claude/i);
  assert.doesNotMatch(prompt, /sonnet/i);
  assert.doesNotMatch(prompt, /Original PR #421/);
  assert.doesNotMatch(prompt, /huge-lock-entry/);
  assert.match(prompt, /Omitted lockfile diffs: pnpm-lock\.yaml/);
});

test('enforceTestGate prevents failing candidate from winning', () => {
  const { blinded } = blindCandidates(
    [sampleRuns[0], { ...sampleRuns[1], verify_exit_code: 1, verify_output: 'Expected 6, got 5' }],
    sampleExp,
    { shuffle: (arr) => arr }
  );
  const verdict = enforceTestGate(
    {
      scores: {
        'Candidate A': { correctness: 4.0, completeness: 4.0, cleanliness: 4.0, overall: 4.0 },
        'Candidate B': { correctness: 5.0, completeness: 5.0, cleanliness: 5.0, overall: 5.0 }
      },
      winner: 'Candidate B',
      executiveSummary: 'B looked cleaner.'
    },
    blinded
  );
  assert.equal(verdict.scores['Candidate B'].disqualified, true);
  assert.equal(verdict.winner, 'Candidate A');
  assert.equal(verdict.winnerAdjustedByTestGate, true);
  assert.equal(verdict.outcome, 'winner');

  // When all candidates fail tests, no passing winner exists
  const allFail = blindCandidates(
    [
      { ...sampleRuns[0], verify_exit_code: 1 },
      { ...sampleRuns[1], verify_exit_code: 1 }
    ],
    sampleExp,
    { shuffle: (arr) => arr }
  ).blinded;
  const noWin = enforceTestGate({ scores: {}, winner: 'Candidate A' }, allFail);
  assert.equal(noWin.winner, null);
  assert.equal(noWin.outcome, 'no_passing_candidate');
});

test('runAdversarialArena runs 5 calls in battle mode, 3 in quick mode, and retries bad JSON', async () => {
  const calls = [];
  let badOnce = true;

  const invokePrompt = async (prompt, { agent, model }) => {
    calls.push({ agent, model, prompt });
    if (prompt.includes('Final Judge')) {
      return {
        stdout: JSON.stringify({
          scores: {
            'Candidate A': {
              correctness: 4.5,
              completeness: 4.5,
              cleanliness: 4.8,
              overall: 4.6,
              strengths: ['Simple'],
              issues: []
            },
            'Candidate B': {
              correctness: 4.8,
              completeness: 4.7,
              cleanliness: 4.2,
              overall: 4.6,
              strengths: ['Thorough'],
              issues: []
            }
          },
          winner: 'Candidate A',
          executiveSummary: 'Candidate A is cleaner and passes all tests.',
          keyDisagreements: [
            {
              topic: 'Function style',
              reviewer1: 'Prefers arrow',
              reviewer2: 'Prefers declaration',
              ruling: 'Both valid'
            }
          ]
        }),
        usage: { input: 500, cached: 0, output: 100, total: 600, estCostUsd: 0.01, model }
      };
    }
    if (prompt.includes('Round 2')) {
      return {
        stdout: JSON.stringify({
          challenges: ['Opponent overstated risk'],
          concessions: ['Good catch on edge case'],
          finalWinner: 'Candidate A',
          ranking: ['Candidate A', 'Candidate B'],
          summary: 'Still favor A.'
        }),
        usage: { input: 400, cached: 0, output: 80, total: 480, estCostUsd: 0.008, model }
      };
    }
    // Round 1 — force 1 malformed response on first call to test retry
    if (badOnce) {
      badOnce = false;
      return {
        stdout: 'Not valid JSON at all',
        usage: { input: 100, cached: 0, output: 10, total: 110, estCostUsd: 0.002, model }
      };
    }
    return {
      stdout: JSON.stringify({
        candidates: {
          'Candidate A': { strengths: ['Clean'], issues: [], verdict: 'Solid' },
          'Candidate B': { strengths: ['Complete'], issues: ['Extra code'], verdict: 'Good' }
        },
        tentativeWinner: 'Candidate A',
        ranking: ['Candidate A', 'Candidate B'],
        summary: 'A edges out B.'
      }),
      usage: { input: 300, cached: 0, output: 70, total: 370, estCostUsd: 0.005, model }
    };
  };

  const battle = await runAdversarialArena({
    experiment: sampleExp,
    runs: sampleRuns,
    arenaConfig: {
      mode: 'battle',
      reviewer1: { agent: 'claude', model: 'sonnet' },
      reviewer2: { agent: 'codex', model: 'gpt-5' },
      judge: { agent: 'copilot', model: 'opus' }
    },
    invokePrompt,
    shuffle: (arr) => arr
  });

  // 2 Round 1 (+1 retry) + 2 Round 2 + 1 Judge = 6 calls
  assert.equal(calls.length, 6);
  assert.equal(battle.verdict.winner, 'Candidate A');
  assert.ok(battle.round2?.reviewer1?.parsed);
  assert.equal(battle.overhead.calls.length, 6);
  assert.ok(battle.overhead.totalTokens > 0);
  assert.ok(battle.overhead.totalCostUsd > 0);

  // Quick mode skips Round 2
  calls.length = 0;
  const quick = await runAdversarialArena({
    experiment: sampleExp,
    runs: sampleRuns,
    arenaConfig: {
      mode: 'quick',
      reviewer1: { agent: 'claude', model: 'sonnet' },
      reviewer2: { agent: 'codex', model: 'gpt-5' },
      judge: { agent: 'copilot', model: 'opus' }
    },
    invokePrompt,
    shuffle: (arr) => arr
  });
  assert.equal(calls.length, 3);
  assert.equal(quick.round2, null);
});

test('renderArenaSection exposes post-hoc Arena controls on multi-variant A/B experiments without arena enabled', () => {
  const abExp = {
    id: 'ab-1',
    mode: 'ab',
    status: 'done',
    verify_cmd: 'pnpm test',
    variants: [
      { id: 'v-1', label: 'A' },
      { id: 'v-2', label: 'B' }
    ],
    arena: { enabled: false, reviewer1: { agent: 'copilot', model: '' } },
    arena_result: null,
    runs: [
      { id: 'r-1', variant_id: 'v-1', variant_label: 'A', status: 'done', verify_exit_code: 0 },
      { id: 'r-2', variant_id: 'v-2', variant_label: 'B', status: 'done', verify_exit_code: 0 }
    ]
  };

  const html = renderArenaSection(abExp, {}, new Map(), {
    capabilities: { copilot: { available: true }, claude: { available: true } },
    getKnownModels: () => ['claude-sonnet-5.5', 'gpt-6.2-sol'],
    defaultAgent: 'copilot'
  });
  assert.match(html, /id="exp-arena-section"/);
  assert.match(html, /data-exp-arena="ab-1" data-arena-mode="battle"/);
  assert.match(html, /data-exp-arena="ab-1" data-arena-mode="quick"/);
  assert.match(html, /data-arena-config-exp="ab-1"/);
  assert.match(html, /claude-sonnet-5\.5/);

  // Single-variant A/B experiment without arena enabled stays hidden
  const singleExp = { ...abExp, variants: [{ id: 'v-1', label: 'A' }], runs: [abExp.runs[0]] };
  assert.equal(renderArenaSection(singleExp, {}, new Map()), '');

  // Running A/B experiment without auto-arena does not falsely say "Arena runs last"
  const runningHtml = renderArenaSection({ ...abExp, status: 'running', runs: [] }, {}, new Map());
  assert.doesNotMatch(runningHtml, /Arena runs last/);
  assert.match(runningHtml, /available once coding/);
});

test('resolveArenaConfig prefers draft overrides and falls back when unconfigured saved agent is missing', () => {
  const exp = {
    id: 'ab-2',
    arena: {
      enabled: false,
      reviewer1: { agent: 'copilot', model: '' },
      reviewer2: { agent: 'copilot', model: '' },
      judge: { agent: 'copilot', model: '' }
    },
    arena_result: null
  };

  const fallback = resolveArenaConfig(
    exp,
    {},
    {
      capabilities: { copilot: { available: false }, claude: { available: true } },
      defaultAgent: 'claude'
    }
  );
  assert.deepEqual(fallback.judge, { agent: 'claude', model: '' });

  const withDraft = resolveArenaConfig(
    exp,
    {
      arenaDrafts: {
        'ab-2': {
          reviewer1: { agent: 'claude', model: 'sonnet' },
          reviewer2: { agent: 'codex', model: 'gpt-6.2-sol' },
          judge: { agent: 'copilot', model: 'claude-opus-5.5' }
        }
      }
    },
    { capabilities: { copilot: { available: true } }, defaultAgent: 'copilot' }
  );
  assert.deepEqual(withDraft.reviewer1, { agent: 'claude', model: 'sonnet' });
  assert.deepEqual(withDraft.reviewer2, { agent: 'codex', model: 'gpt-6.2-sol' });
  assert.deepEqual(withDraft.judge, { agent: 'copilot', model: 'claude-opus-5.5' });
});

test('extractJsonObject ignores user.message, instruction.update, and reasoning NDJSON events', () => {
  const ndjson = [
    JSON.stringify({
      type: 'user.message',
      data: {
        content:
          'Return ONLY JSON:\n{"scores":{"Candidate A":{"overall":5}},"winner":"Candidate A"}'
      }
    }),
    JSON.stringify({
      type: 'instruction.update',
      data: { content: '{"ignored":true}' }
    }),
    JSON.stringify({
      type: 'assistant.reasoning',
      data: { content: '{"reasoning_only":true}' }
    }),
    JSON.stringify({
      type: 'assistant.message',
      data: { content: 'Sorry, I cannot comply without JSON.' }
    })
  ].join('\n');
  assert.equal(extractJsonObject(ndjson), null);

  const codexReasoningOnly = [
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'reasoning', text: '{"scores":{"Candidate A":{"overall":1}}}' }
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '{"winner":"Candidate B"}' }
    })
  ].join('\n');
  assert.deepEqual(extractJsonObject(codexReasoningOnly), { winner: 'Candidate B' });
});

test('renderArenaSection honors uiState.detailsOpen for config and verify details', () => {
  const exp = {
    id: 'exp-det',
    mode: 'ab',
    status: 'done',
    verify_cmd: 'npm test',
    variants: [
      { id: 'v-1', label: 'A' },
      { id: 'v-2', label: 'B' }
    ],
    arena: { enabled: true },
    arena_result: {
      verdict: { outcome: 'winner', winner: 'Candidate A', executiveSummary: 'A wins' },
      blindingMap: {
        'Candidate A': { runId: 'r-1', variantLabel: 'A' },
        'Candidate B': { runId: 'r-2', variantLabel: 'B' }
      },
      round1: [],
      round2: []
    },
    runs: [
      {
        id: 'r-1',
        variant_id: 'v-1',
        variant_label: 'A',
        repeat_index: 0,
        status: 'done',
        verify_exit_code: 0
      },
      {
        id: 'r-2',
        variant_id: 'v-2',
        variant_label: 'B',
        repeat_index: 0,
        status: 'done',
        verify_exit_code: 1
      }
    ]
  };
  const details = new Map([
    [
      'r-1',
      {
        diff_patch: '',
        diff_added: 0,
        diff_deleted: 0,
        diff_files: 0,
        verify_exit_code: 0,
        verify_output: 'pass'
      }
    ],
    [
      'r-2',
      {
        diff_patch: '',
        diff_added: 0,
        diff_deleted: 0,
        diff_files: 0,
        verify_exit_code: 1,
        verify_output: 'fail'
      }
    ]
  ]);

  const html = renderArenaSection(
    exp,
    {
      arenaSubTab: 'compare',
      compareLeftRunId: 'r-1',
      compareRightRunId: 'r-2',
      detailsOpen: new Map([
        ['arena-config:exp-det', true],
        ['arena-verify:r-1', true],
        ['arena-verify:r-2', false]
      ])
    },
    details
  );
  assert.match(html, /data-details-key="arena-config:exp-det"[^>]* open>/);
  assert.match(html, /data-details-key="arena-verify:r-1" open>/);
  assert.match(html, /data-details-key="arena-verify:r-2">/);
});

test('scatter chart assigns unique colors per variant, fills full bounds, and omits dot text labels', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ variantId: `v-${i}`, label: `V${i}` }));
  const colors = buildVariantColorMap(many);
  assert.equal(colors.size, 20);
  assert.equal(new Set(colors.values()).size, 20);

  const summary = {
    variants: [
      {
        variantId: 'v-fast',
        label: 'Astra 6.3 - Bare',
        isEffectiveBaseline: true,
        passedRuns: 1,
        completedRuns: 1,
        tokensPerSuccess: 1_200_000,
        medianTokens: 1_200_000,
        medianDurationMs: 120_000,
        judgeScore: 4.5,
        humanScore: null,
        medianCostUsd: 0.25
      },
      {
        variantId: 'v-slow',
        label: 'Sol 6.2 - Main',
        isEffectiveBaseline: false,
        passedRuns: 1,
        completedRuns: 1,
        tokensPerSuccess: 5_200_000,
        medianTokens: 5_200_000,
        medianDurationMs: 600_000,
        judgeScore: 2.0,
        humanScore: 5.0,
        medianCostUsd: 0.9
      }
    ]
  };

  const colorMap = buildVariantColorMap(summary.variants);
  const layout = computeScatterLayout(summary, colorMap);
  assert.equal(layout.points.length, 2);
  // Uses tight data bounds so dots span the full plot width & height (0%..100%)
  assert.equal(layout.points[0].xPct, 0);
  assert.equal(layout.points[0].yPct, 100);
  assert.equal(layout.points[1].xPct, 100);
  assert.equal(layout.points[1].yPct, 0);
  // humanScore overrides judgeScore for dot diameter
  assert.ok(layout.points[1].diameter > layout.points[0].diameter);

  const html = renderExperimentScatter(summary, {
    colorMap,
    registerHud: () => 'hud-1'
  });
  assert.match(html, /class="scatter-dot is-baseline"[\s\S]*?data-scatter-variant="v-fast"/);
  assert.match(html, /data-scatter-variant="v-slow"/);
  assert.match(html, new RegExp(`--dot-color:${colorMap.get('v-fast')}`));
  assert.match(html, new RegExp(`--dot-color:${colorMap.get('v-slow')}`));
  // Buttons are empty circles with no visible text labels inside them
  assert.doesNotMatch(html, /<button[^>]*class="scatter-dot[^>]*>[^<]+<\/button>/);

  // Equal X/Y values must not produce NaN coordinates
  const tied = computeScatterLayout({
    variants: [
      { variantId: 'a', label: 'A', tokensPerSuccess: 1000, medianDurationMs: 5000 },
      { variantId: 'b', label: 'B', tokensPerSuccess: 1000, medianDurationMs: 5000 }
    ]
  });
  assert.ok(tied.points.every((p) => Number.isFinite(p.xPct) && Number.isFinite(p.yPct)));
  // Unscored experiments use uniform neutral dots and omit fake quality legend
  assert.equal(tied.hasQuality, false);
  assert.equal(tied.points[0].q, null);
  assert.equal(tied.points[0].diameter, tied.points[1].diameter);
  const unscoredHtml = renderExperimentScatter({
    variants: [
      { variantId: 'a', label: 'A', tokensPerSuccess: 1000, medianDurationMs: 5000 },
      { variantId: 'b', label: 'B', tokensPerSuccess: 2000, medianDurationMs: 8000 }
    ]
  });
  assert.doesNotMatch(unscoredHtml, /dot size =/);
  assert.doesNotMatch(unscoredHtml, /is-unrated/);

  // Mixed scored + unrated marks unrated dots hollow instead of assuming 3.5
  const mixedHtml = renderExperimentScatter({
    variants: [
      {
        variantId: 'rated',
        label: 'Rated',
        tokensPerSuccess: 1000,
        medianDurationMs: 5000,
        judgeScore: 4.0
      },
      {
        variantId: 'unrated',
        label: 'Unrated',
        tokensPerSuccess: 2000,
        medianDurationMs: 8000,
        judgeScore: null,
        humanScore: null
      }
    ]
  });
  assert.match(mixedHtml, /dot size = Human \/ AI Judge score/);
  assert.match(mixedHtml, /hollow = unrated/);
  assert.match(mixedHtml, /class="scatter-dot is-unrated"[\s\S]*?data-scatter-variant="unrated"/);
});
