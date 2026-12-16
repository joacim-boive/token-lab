import { randomInt } from 'node:crypto';
import { patchIssue, runPassed } from './public/analytics.js';

const MAX_CANDIDATE_DIFF_BYTES = 32 * 1024;
const MAX_CANDIDATE_VERIFY_BYTES = 6 * 1024;
const LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock)$/;

const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `Candidate ${c}`);

function capText(str, maxBytes) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  return buf.subarray(0, maxBytes).toString('utf8') + '\n…[truncated]';
}

function capTail(str, maxBytes) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  return '[truncated]…\n' + buf.subarray(buf.length - maxBytes).toString('utf8');
}

function stripLockfileHunks(patch) {
  const text = String(patch ?? '');
  if (!text.includes('diff --git ')) return text;
  const chunks = text.split(/(?=^diff --git )/m);
  const kept = [];
  const omitted = [];
  for (const chunk of chunks) {
    const m = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    if (m && LOCKFILE_RE.test(m[2])) {
      omitted.push(m[2]);
    } else {
      kept.push(chunk);
    }
  }
  const suffix = omitted.length ? `\n[Omitted lockfile diffs: ${omitted.join(', ')}]\n` : '';
  return kept.join('') + suffix;
}

function clampScore(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.min(5, Math.max(1, n)) * 10) / 10;
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function extractNdjsonAssistantCandidate(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (
    obj.type === 'user.message' ||
    obj.type === 'instruction.update' ||
    obj.type === 'assistant.reasoning' ||
    obj.type === 'user'
  ) {
    return null;
  }
  if (
    obj.structured_output &&
    typeof obj.structured_output === 'object' &&
    !Array.isArray(obj.structured_output)
  ) {
    return obj.structured_output;
  }
  if (typeof obj.result === 'string' && obj.result && !obj.is_error) {
    return obj.result;
  }
  if (obj.data?.content && (obj.type === 'assistant.message' || !obj.type)) {
    return obj.data.content;
  }
  if (obj.item?.text && obj.item?.type !== 'reasoning') {
    return obj.item.text;
  }
  if (Array.isArray(obj.message?.content)) {
    const joined = obj.message.content.map((c) => c?.text || '').join('\n');
    return joined || null;
  }
  return null;
}

export function extractJsonObject(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const unwrap = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.structured_output && typeof obj.structured_output === 'object') {
      return obj.structured_output;
    }
    if (typeof obj.result === 'string') {
      const inner = extractJsonObject(obj.result);
      if (inner) return inner;
    }
    return obj;
  };

  const direct = parseJsonSafe(text);
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    const u = unwrap(direct);
    if (u && !('type' in u && 'data' in u)) return u;
  }

  // Handle NDJSON streams (copilot/codex/claude stream-json)
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const obj = parseJsonSafe(lines[i]);
    const candidate = extractNdjsonAssistantCandidate(obj);
    if (candidate) {
      if (typeof candidate === 'object' && !Array.isArray(candidate)) return candidate;
      const found = extractJsonObject(String(candidate));
      if (found) return found;
    }
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced) {
    const parsed = parseJsonSafe(fenced[1].trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }

  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const parsed = parseJsonSafe(text.slice(first, last + 1));
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !('type' in parsed && 'data' in parsed)
    ) {
      return parsed;
    }
  }
  return null;
}

function defaultShuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function isCandidateEligible(run, experiment) {
  if (!run) return false;
  if (run.is_reference) {
    if (run.verify_exit_code === null || run.verify_exit_code === undefined) return true;
    return run.verify_exit_code === 0;
  }
  return runPassed(run, experiment);
}

export function blindCandidates(runs, experiment, { shuffle = defaultShuffle } = {}) {
  const ordered = shuffle(runs);
  const patches = ordered.map((run) => stripLockfileHunks(run.diff_patch || ''));
  const issues = ordered
    .map((run, i) => patchIssue(run, MAX_CANDIDATE_DIFF_BYTES, patches[i]))
    .filter(Boolean);
  if (issues.length) throw new Error(`Cannot judge incomplete patches: ${issues.join('; ')}`);
  const blindingMap = {};
  const blinded = ordered.map((run, idx) => {
    const label = LABELS[idx] || `Candidate ${idx + 1}`;
    const hasVerify = Boolean(String(experiment?.verify_cmd ?? '').trim());
    const eligible = isCandidateEligible(run, experiment);
    let verifyStatus = 'not_configured';
    if (hasVerify) {
      if (run.verify_exit_code === 0) verifyStatus = 'passed';
      else if (run.verify_exit_code !== null && run.verify_exit_code !== undefined)
        verifyStatus = 'failed';
      else if (run.is_reference) verifyStatus = 'not_run_on_reference';
      else verifyStatus = 'not_run';
    } else if (run.status !== 'done') {
      verifyStatus = run.status || 'failed';
    }

    blindingMap[label] = {
      runId: run.id,
      variantId: run.variant_id,
      variantLabel: run.variant_label,
      isReference: Boolean(run.is_reference),
      eligible,
      verifyStatus
    };

    return {
      label,
      eligible,
      verifyStatus,
      verifyExitCode: run.verify_exit_code ?? null,
      verifyOutputTail: capTail(run.verify_output || '', MAX_CANDIDATE_VERIFY_BYTES),
      diffFiles: run.diff_files || 0,
      diffAdded: run.diff_added || 0,
      diffDeleted: run.diff_deleted || 0,
      diffPatch: patches[idx] || '(no changes)'
    };
  });

  return { blinded, blindingMap };
}

function formatCandidatePackets(experiment, blinded) {
  const verifyHeader = experiment.verify_cmd
    ? `Configured verification command: ${experiment.verify_cmd}`
    : 'Configured verification command: (none)';
  const sections = blinded.map((c) => {
    const verifyBlock =
      c.verifyStatus === 'not_configured'
        ? 'Verification: none configured'
        : `Verification: ${c.verifyStatus.toUpperCase()} (exit code: ${c.verifyExitCode ?? 'n/a'})${c.verifyOutputTail ? `\nOutput tail:\n${c.verifyOutputTail}` : ''}`;
    return [
      `=== ${c.label} ===`,
      verifyBlock,
      `Diff stats: ${c.diffFiles} files (+${c.diffAdded} / -${c.diffDeleted})`,
      'Git diff:',
      c.diffPatch
    ].join('\n');
  });
  return ['=== TASK PROMPT ===', experiment.prompt, '', verifyHeader, '', ...sections].join('\n\n');
}

export function buildRound1Prompt(experiment, blinded) {
  const labels = blinded.map((c) => c.label).join(', ');
  return [
    'You are an adversarial senior staff engineer reviewing anonymized code solutions to the same task.',
    `Candidates: ${labels}. Do NOT guess model names or origins.`,
    'Evaluate strictly on correctness, edge cases, completeness against the task prompt, test outcomes, and code cleanliness.',
    'Be concrete: cite file names, symbols, or diff hunks for every bug or risk. Call out failing verification tests explicitly.',
    'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
    '{"candidates":{"Candidate A":{"strengths":["short point"],"issues":["concrete bug or risk"],"verdict":"1-2 sentences"}},"tentativeWinner":"Candidate A","ranking":["Candidate A","Candidate B"],"summary":"2-3 concise sentences"}',
    '',
    formatCandidatePackets(experiment, blinded)
  ].join('\n');
}

export function buildRebuttalPrompt(experiment, blinded, ownCritique, opponentCritique) {
  const labels = blinded.map((c) => c.label).join(', ');
  return [
    'You are in Round 2 of an adversarial code review debate over anonymized solutions.',
    `Candidates: ${labels}.`,
    "Review your own Round 1 critique alongside the OTHER reviewer's critique below.",
    'Challenge any overstated, unsupported, or wrong claims from the other reviewer with diff evidence. Concede valid catches you missed. Then state your final ranking.',
    'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
    '{"challenges":["specific counter-argument"],"concessions":["valid point you concede"],"finalWinner":"Candidate A","ranking":["Candidate A","Candidate B"],"summary":"2-3 concise sentences"}',
    '',
    '=== YOUR ROUND 1 CRITIQUE ===',
    JSON.stringify(ownCritique, null, 2),
    '',
    '=== OPPONENT ROUND 1 CRITIQUE ===',
    JSON.stringify(opponentCritique, null, 2),
    '',
    formatCandidatePackets(experiment, blinded)
  ].join('\n');
}

export function buildJudgePrompt(experiment, blinded, round1, round2) {
  const labels = blinded.map((c) => c.label).join(', ');
  const debateBlocks = [
    '=== REVIEWER 1 (ROUND 1) ===',
    round1.reviewer1?.error
      ? `(Failed: ${round1.reviewer1.error})`
      : JSON.stringify(round1.reviewer1?.parsed ?? null, null, 2),
    '',
    '=== REVIEWER 2 (ROUND 1) ===',
    round1.reviewer2?.error
      ? `(Failed: ${round1.reviewer2.error})`
      : JSON.stringify(round1.reviewer2?.parsed ?? null, null, 2)
  ];
  if (round2) {
    debateBlocks.push(
      '',
      '=== REVIEWER 1 REBUTTAL (ROUND 2) ===',
      round2.reviewer1?.error
        ? `(Failed: ${round2.reviewer1.error})`
        : JSON.stringify(round2.reviewer1?.parsed ?? null, null, 2),
      '',
      '=== REVIEWER 2 REBUTTAL (ROUND 2) ===',
      round2.reviewer2?.error
        ? `(Failed: ${round2.reviewer2.error})`
        : JSON.stringify(round2.reviewer2?.parsed ?? null, null, 2)
    );
  }

  return [
    'You are the Final Judge resolving an adversarial code review between two independent reviewers.',
    `Candidates: ${labels}.`,
    "Weigh both reviewers' critiques and rebuttals directly against the diffs and test outcomes.",
    'IMPORTANT RULE: A candidate whose verification command FAILED cannot be crowned the winning passing solution, even if its diff looks clean—still score it fairly and note the failure.',
    'Rubric (1.0=broken, 3.0=acceptable with caveats, 5.0=clean, complete, idiomatic): correctness, completeness, cleanliness, overall.',
    'Return ONLY a valid JSON object matching this exact schema (no markdown fences):',
    '{"scores":{"Candidate A":{"correctness":4.5,"completeness":4.5,"cleanliness":4.0,"overall":4.4,"strengths":["short point"],"issues":["short issue"]}},"winner":"Candidate A","executiveSummary":"2-4 concise sentences explaining the verdict","keyDisagreements":[{"topic":"short topic","reviewer1":"stance","reviewer2":"stance","ruling":"judge ruling"}]}',
    '',
    ...debateBlocks,
    '',
    formatCandidatePackets(experiment, blinded)
  ].join('\n');
}

export function buildSpecSynthesisPrompt({
  title = '',
  description = '',
  commitMessages = [],
  diffPatch = ''
}) {
  return [
    'You are writing a clean benchmark task specification from an existing Pull Request or branch.',
    'Describe WHAT the software must do (requirements, edge cases, acceptance criteria) so another engineer can implement it from scratch.',
    'STRICT RULES:',
    '- Do NOT reveal branch names, PR numbers, exact file paths, function/variable names added by the PR, or step-by-step code recipes.',
    '- Focus on observable behavior, user/API contract, and edge cases.',
    '- Keep it concise (under 250 words, clear bullet points).',
    'Return plain markdown text only (no preamble).',
    '',
    `Title: ${title || '(none)'}`,
    `Description: ${description || '(none)'}`,
    commitMessages.length
      ? `Commits:\n${commitMessages.map((c) => `- ${String(c).replace(/\r?\n/g, '\n  ')}`).join('\n')}`
      : '',
    '',
    'Reference diff (for extracting behavioral requirements only — do NOT leak implementation details):',
    capText(stripLockfileHunks(diffPatch), 24 * 1024)
  ]
    .filter(Boolean)
    .join('\n');
}

const cleanList = (arr, max = 8, maxLen = 220) =>
  Array.isArray(arr)
    ? arr
        .map((x) =>
          String(x ?? '')
            .trim()
            .slice(0, maxLen)
        )
        .filter(Boolean)
        .slice(0, max)
    : [];

function normalizeRound1(obj, validLabels) {
  if (!obj || typeof obj !== 'object') throw new Error('Round 1 response is not an object');
  const candidates = {};
  const rawCands = obj.candidates && typeof obj.candidates === 'object' ? obj.candidates : {};
  for (const label of validLabels) {
    const entry = rawCands[label] && typeof rawCands[label] === 'object' ? rawCands[label] : {};
    candidates[label] = {
      strengths: cleanList(entry.strengths),
      issues: cleanList(entry.issues),
      verdict: String(entry.verdict ?? '')
        .trim()
        .slice(0, 400)
    };
  }
  const ranking = Array.isArray(obj.ranking)
    ? obj.ranking.filter((l) => validLabels.includes(l))
    : [];
  const tentativeWinner = validLabels.includes(obj.tentativeWinner)
    ? obj.tentativeWinner
    : ranking[0] || validLabels[0];
  return {
    candidates,
    tentativeWinner,
    ranking: ranking.length ? ranking : validLabels,
    summary: String(obj.summary ?? '')
      .trim()
      .slice(0, 800)
  };
}

function normalizeRebuttal(obj, validLabels) {
  if (!obj || typeof obj !== 'object') throw new Error('Rebuttal response is not an object');
  const ranking = Array.isArray(obj.ranking)
    ? obj.ranking.filter((l) => validLabels.includes(l))
    : [];
  const finalWinner = validLabels.includes(obj.finalWinner)
    ? obj.finalWinner
    : ranking[0] || validLabels[0];
  return {
    challenges: cleanList(obj.challenges),
    concessions: cleanList(obj.concessions),
    finalWinner,
    ranking: ranking.length ? ranking : validLabels,
    summary: String(obj.summary ?? '')
      .trim()
      .slice(0, 800)
  };
}

export function enforceTestGate(rawVerdict, blinded) {
  const validLabels = blinded.map((c) => c.label);
  const rawScores =
    rawVerdict?.scores && typeof rawVerdict.scores === 'object' ? rawVerdict.scores : {};
  const scores = {};

  for (const c of blinded) {
    const s =
      rawScores[c.label] && typeof rawScores[c.label] === 'object' ? rawScores[c.label] : {};
    const correctness = clampScore(s.correctness);
    const completeness = clampScore(s.completeness);
    const cleanliness = clampScore(s.cleanliness);
    const axes = [correctness, completeness, cleanliness].filter((x) => x !== null);
    const overall =
      clampScore(s.overall) ??
      (axes.length ? Math.round((axes.reduce((a, b) => a + b, 0) / axes.length) * 10) / 10 : 3.0);
    scores[c.label] = {
      correctness: correctness ?? overall,
      completeness: completeness ?? overall,
      cleanliness: cleanliness ?? overall,
      overall,
      disqualified: !c.eligible,
      verifyStatus: c.verifyStatus,
      strengths: cleanList(s.strengths),
      issues: cleanList(s.issues)
    };
  }

  const eligibleCandidates = blinded.filter((c) => c.eligible);
  const judgePick = validLabels.includes(rawVerdict?.winner) ? rawVerdict.winner : null;
  let winner = judgePick;
  let winnerAdjustedByTestGate = false;
  let outcome = 'winner';

  if (!eligibleCandidates.length) {
    winner = null;
    outcome = 'no_passing_candidate';
    if (judgePick) winnerAdjustedByTestGate = true;
  } else if (!winner || scores[winner]?.disqualified) {
    const rankedEligible = eligibleCandidates
      .map((c) => ({ label: c.label, score: scores[c.label]?.overall ?? 0 }))
      .toSorted((a, b) => b.score - a.score);
    winner = rankedEligible[0].label;
    winnerAdjustedByTestGate = Boolean(judgePick && judgePick !== winner);
  }

  const keyDisagreements = Array.isArray(rawVerdict?.keyDisagreements)
    ? rawVerdict.keyDisagreements
        .filter((d) => d && typeof d === 'object')
        .map((d) => ({
          topic: String(d.topic ?? '')
            .trim()
            .slice(0, 140),
          reviewer1: String(d.reviewer1 ?? '')
            .trim()
            .slice(0, 300),
          reviewer2: String(d.reviewer2 ?? '')
            .trim()
            .slice(0, 300),
          ruling: String(d.ruling ?? '')
            .trim()
            .slice(0, 350)
        }))
        .filter((d) => d.topic || d.ruling)
        .slice(0, 8)
    : [];

  return {
    scores,
    winner,
    judgeOriginalPick: judgePick,
    winnerAdjustedByTestGate,
    outcome,
    executiveSummary: String(rawVerdict?.executiveSummary ?? '')
      .trim()
      .slice(0, 1200),
    keyDisagreements
  };
}

async function callWithJsonRetry({
  role,
  agent,
  model,
  prompt,
  normalize,
  invokePrompt,
  signal,
  overheadCalls
}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const effectivePrompt =
      attempt === 0
        ? prompt
        : `${prompt}\n\nPREVIOUS RESPONSE WAS NOT VALID JSON. Output ONLY a single raw JSON object with no markdown or prose.`;
    const t0 = performance.now();
    try {
      const res = await invokePrompt(effectivePrompt, { agent, model, signal });
      const durationMs = Math.round(performance.now() - t0);
      const usage = res.usage || { input: 0, cached: 0, output: 0, total: 0, estCostUsd: 0 };
      overheadCalls.push({
        role,
        attempt: attempt + 1,
        agent,
        model: usage.model || model || 'default',
        durationMs,
        input: usage.input || 0,
        cached: usage.cached || 0,
        output: usage.output || 0,
        total: usage.total || 0,
        estCostUsd: usage.estCostUsd || 0
      });
      const obj = extractJsonObject(res.stdout);
      if (!obj) throw new Error('Response did not contain parseable JSON');
      return {
        agent,
        model: usage.model || model || 'default',
        durationMs,
        parsed: normalize(obj),
        error: null
      };
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) break;
    }
  }
  return {
    agent,
    model: model || 'default',
    durationMs: 0,
    parsed: null,
    error: String(lastErr?.message || lastErr || 'Unknown reviewer error').slice(0, 400)
  };
}

export async function runAdversarialArena({
  experiment,
  runs,
  arenaConfig,
  invokePrompt,
  emit = () => {},
  signal,
  shuffle
}) {
  if (!Array.isArray(runs) || runs.length < 1) {
    throw new Error('Arena requires at least 1 candidate run');
  }
  const mode = arenaConfig?.mode === 'quick' ? 'quick' : 'battle';
  const r1Cfg = arenaConfig?.reviewer1 || { agent: 'copilot', model: '' };
  const r2Cfg = arenaConfig?.reviewer2 || { agent: 'copilot', model: '' };
  const judgeCfg = arenaConfig?.judge || { agent: 'copilot', model: '' };

  const { blinded, blindingMap } = blindCandidates(runs, experiment, { shuffle });
  const validLabels = blinded.map((c) => c.label);
  const overheadCalls = [];

  // Phase 1: Independent parallel critiques
  emit({
    kind: 'arena_progress',
    experimentId: experiment.id,
    phase: 'round1',
    tail: `Round 1: ${r1Cfg.agent}${r1Cfg.model ? ` (${r1Cfg.model})` : ''} vs ${r2Cfg.agent}${r2Cfg.model ? ` (${r2Cfg.model})` : ''} critiquing ${blinded.length} blind candidates…`
  });
  const r1Prompt = buildRound1Prompt(experiment, blinded);
  const [r1A, r1B] = await Promise.all([
    callWithJsonRetry({
      role: 'reviewer1_round1',
      agent: r1Cfg.agent,
      model: r1Cfg.model,
      prompt: r1Prompt,
      normalize: (o) => normalizeRound1(o, validLabels),
      invokePrompt,
      signal,
      overheadCalls
    }),
    callWithJsonRetry({
      role: 'reviewer2_round1',
      agent: r2Cfg.agent,
      model: r2Cfg.model,
      prompt: r1Prompt,
      normalize: (o) => normalizeRound1(o, validLabels),
      invokePrompt,
      signal,
      overheadCalls
    })
  ]);
  const round1 = { reviewer1: r1A, reviewer2: r1B };

  // Phase 2: Adversarial rebuttal (parallel, only in 'battle' mode when both Round 1 succeeded)
  let round2 = null;
  if (mode === 'battle' && r1A.parsed && r1B.parsed && !signal?.aborted) {
    emit({
      kind: 'arena_progress',
      experimentId: experiment.id,
      phase: 'round2',
      tail: 'Round 2: Reviewers exchanging adversarial rebuttals…'
    });
    const [r2A, r2B] = await Promise.all([
      callWithJsonRetry({
        role: 'reviewer1_round2',
        agent: r1Cfg.agent,
        model: r1Cfg.model,
        prompt: buildRebuttalPrompt(experiment, blinded, r1A.parsed, r1B.parsed),
        normalize: (o) => normalizeRebuttal(o, validLabels),
        invokePrompt,
        signal,
        overheadCalls
      }),
      callWithJsonRetry({
        role: 'reviewer2_round2',
        agent: r2Cfg.agent,
        model: r2Cfg.model,
        prompt: buildRebuttalPrompt(experiment, blinded, r1B.parsed, r1A.parsed),
        normalize: (o) => normalizeRebuttal(o, validLabels),
        invokePrompt,
        signal,
        overheadCalls
      })
    ]);
    round2 = { reviewer1: r2A, reviewer2: r2B };
  }

  if (signal?.aborted) throw new Error('Arena cancelled');

  // Phase 3: Final Judge verdict
  emit({
    kind: 'arena_progress',
    experimentId: experiment.id,
    phase: 'judge',
    tail: `Final Judge (${judgeCfg.agent}${judgeCfg.model ? ` · ${judgeCfg.model}` : ''}) scoring candidates & resolving debate…`
  });
  const judgePrompt = buildJudgePrompt(experiment, blinded, round1, round2);
  const judgeRes = await callWithJsonRetry({
    role: 'final_judge',
    agent: judgeCfg.agent,
    model: judgeCfg.model,
    prompt: judgePrompt,
    normalize: (o) => enforceTestGate(o, blinded),
    invokePrompt,
    signal,
    overheadCalls
  });

  if (judgeRes.error || !judgeRes.parsed) {
    throw new Error(`Final Judge failed: ${judgeRes.error || 'empty verdict'}`);
  }

  const overhead = {
    calls: overheadCalls,
    totalTokens: overheadCalls.reduce((n, c) => n + c.total, 0),
    totalCostUsd: overheadCalls.reduce((n, c) => n + c.estCostUsd, 0),
    totalDurationMs: overheadCalls.reduce((n, c) => n + c.durationMs, 0)
  };

  return {
    mode,
    completedAt: new Date().toISOString(),
    config: {
      reviewer1: { agent: r1Cfg.agent, model: r1Cfg.model || 'default' },
      reviewer2: { agent: r2Cfg.agent, model: r2Cfg.model || 'default' },
      judge: { agent: judgeCfg.agent, model: judgeCfg.model || 'default' }
    },
    blindingMap,
    round1,
    round2,
    verdict: {
      ...judgeRes.parsed,
      judgeAgent: judgeRes.agent,
      judgeModel: judgeRes.model
    },
    overhead
  };
}
