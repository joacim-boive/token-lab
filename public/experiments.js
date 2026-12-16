import {
  assessArenaEligibility,
  buildVerifyScriptOptions,
  computeExperimentSummary,
  projectName,
  sameProjectPath
} from './analytics.js';
import {
  createCombo,
  initCombo,
  renderComboHtml,
  setComboOptions,
  setComboValue
} from './combo.js';

const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

const fmt = (n) => Math.round(n || 0).toLocaleString();
const compact = (n) => {
  const v = Math.abs(n || 0);
  if (v >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n || 0));
};
const usd = (n) =>
  !Number.isFinite(n) ? '—' : n >= 100 ? '$' + Math.round(n).toLocaleString() : '$' + n.toFixed(3);
const fmtCredits = (x) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  if (x === 0) return '0';
  if (x < 10) return x.toFixed(2);
  if (x < 1000) return x.toFixed(1);
  return Math.round(x).toLocaleString();
};
const fmtDur = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
};

const VARIANT_PALETTE = [
  '#8fe8ad',
  '#7ab0e4',
  '#bda2ea',
  '#e7c079',
  '#f39a85',
  '#5cd6d6',
  '#f28ec2',
  '#b8e372',
  '#ffaa6e',
  '#8c9eff',
  '#4fd1a5',
  '#f5d76e',
  '#e082e0',
  '#6bc5f8',
  '#f07c92',
  '#a5d6ff'
];

export function variantColorAt(index) {
  if (index < VARIANT_PALETTE.length) return VARIANT_PALETTE[index];
  const hue = Math.round(((index - VARIANT_PALETTE.length) * 137.508 + 22) % 360);
  return `hsl(${hue} 74% 68%)`;
}

export function renderExperimentProgress({ totalRuns, completedRuns, runningRuns, passedRuns }) {
  const queued = totalRuns - completedRuns - runningRuns;
  const failed = completedRuns - passedRuns;
  const percent = totalRuns ? Math.round((completedRuns / totalRuns) * 100) : 0;
  return `<span>${completedRuns}/${totalRuns} finished (${percent}%) · ${runningRuns} active · ${queued} queued · <span${failed ? ' class="negative"' : ''}>${failed} failed</span></span>
    <progress aria-label="Runs finished" value="${completedRuns}" max="${totalRuns || 1}"></progress>`;
}

export function buildVariantColorMap(variants = []) {
  const map = new Map();
  variants.forEach((v, i) => {
    const id = v?.variantId ?? v?.id;
    if (id != null && !map.has(id)) map.set(id, variantColorAt(i));
  });
  return map;
}

function computeAxisBounds(values, minSpanFallback) {
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;
  if (span <= 0) {
    return {
      min: 0,
      max: Math.max(rawMax * 1.15, minSpanFallback)
    };
  }
  const min = rawMin <= rawMax * 0.15 ? 0 : rawMin;
  return { min, max: rawMax };
}

export function computeScatterLayout(summary, colorMap = buildVariantColorMap(summary?.variants)) {
  const pts = (summary?.variants || [])
    .map((v) => ({
      v,
      x: v.tokensPerSuccess ?? v.medianTokens,
      y: v.medianDurationMs
    }))
    .filter((p) => Number.isFinite(p.x) && p.x > 0 && Number.isFinite(p.y) && p.y >= 0);
  if (pts.length < 2) return null;

  const xBounds = computeAxisBounds(
    pts.map((p) => p.x),
    1
  );
  const yBounds = computeAxisBounds(
    pts.map((p) => p.y),
    1000
  );
  const xSpan = xBounds.max - xBounds.min || 1;
  const ySpan = yBounds.max - yBounds.min || 1;

  const hasQuality = pts.some(
    (p) => Number.isFinite(p.v.humanScore) || Number.isFinite(p.v.judgeScore)
  );
  const points = pts.map((p, i) => {
    const rawQ = Number.isFinite(p.v.humanScore)
      ? p.v.humanScore
      : Number.isFinite(p.v.judgeScore)
        ? p.v.judgeScore
        : null;
    const isUnrated = hasQuality && rawQ === null;
    const diameter =
      rawQ !== null ? (6 + Math.max(0, Math.min(5, rawQ)) * 1.3) * 2 : isUnrated ? 14 : 16;
    const xPct = Math.max(0, Math.min(100, ((p.x - xBounds.min) / xSpan) * 100));
    const yPct = Math.max(0, Math.min(100, (1 - (p.y - yBounds.min) / ySpan) * 100));
    const color = colorMap.get(p.v.variantId) || variantColorAt(i);
    return { ...p, q: rawQ, isUnrated, diameter, xPct, yPct, color };
  });
  const hasUnrated = points.some((p) => p.isUnrated);

  return { points, xBounds, yBounds, hasQuality, hasUnrated };
}

export function renderExperimentScatter(
  summary,
  { colorMap = buildVariantColorMap(summary?.variants), registerHud = () => '' } = {}
) {
  const layout = computeScatterLayout(summary, colorMap);
  if (!layout) return '';
  const { points, xBounds, yBounds, hasQuality, hasUnrated } = layout;

  const dots = points
    .toSorted((a, b) => b.diameter - a.diameter)
    .map((p) => {
      const qualBits = [];
      if (Number.isFinite(p.v.judgeScore)) qualBits.push(`Judge ${p.v.judgeScore.toFixed(1)}/5`);
      if (Number.isFinite(p.v.humanScore)) qualBits.push(`★ ${p.v.humanScore.toFixed(1)}/5`);
      if (p.isUnrated) qualBits.push('Unrated');
      const hid = registerHud({
        title: p.v.label,
        subtitle: `Pass ${p.v.passedRuns}/${p.v.completedRuns} · ${fmtDur(p.y)}${qualBits.length ? ` · ${qualBits.join(' · ')}` : ''}`,
        stats: {
          uncached: Math.max(0, (p.v.medianInput || 0) - (p.v.medianCached || 0)),
          cached: p.v.medianCached || 0,
          input: p.v.medianInput || 0,
          cacheRate: p.v.cacheRate || 0,
          visibleOutput: Math.max(0, (p.v.medianOutput || 0) - (p.v.medianReasoning || 0)),
          reasoning: p.v.medianReasoning || 0,
          total: p.v.medianTokens || 0
        },
        foot: `Est. ${usd(p.v.medianCostUsd)} · Tok/pass ${p.v.tokensPerSuccess ? fmt(p.v.tokensPerSuccess) : '—'}`
      });
      return `<button
        type="button"
        class="scatter-dot${p.v.isEffectiveBaseline ? ' is-baseline' : ''}${p.isUnrated ? ' is-unrated' : ''}"
        data-scatter-variant="${esc(p.v.variantId)}"
        ${hid ? `data-hud="${esc(hid)}"` : ''}
        data-x-pct="${p.xPct.toFixed(2)}"
        data-y-pct="${p.yPct.toFixed(2)}"
        aria-label="${esc(`${p.v.label}: ${fmtDur(p.y)}, ${compact(p.x)} tok/pass${p.q !== null ? `, quality ${p.q.toFixed(1)}/5` : ''}`)}"
        style="left:${p.xPct.toFixed(2)}%;top:${p.yPct.toFixed(2)}%;--dot-size:${p.diameter.toFixed(1)}px;--dot-color:${p.color}"
      ></button>`;
    })
    .join('');

  const xMid = (xBounds.min + xBounds.max) / 2;
  const yMid = (yBounds.min + yBounds.max) / 2;
  const legendParts = ['Lower-left = faster &amp; fewer tokens'];
  if (hasQuality) legendParts.push('dot size = Human / AI Judge score');
  if (hasUnrated) legendParts.push('hollow = unrated');
  legendParts.push('dashed ring = baseline');
  return `<div class="exp-scatter" data-scatter-chart>
    <div class="panel-head" style="margin-bottom:8px">
      <h3>Time vs Tokens trade-off</h3>
      <span class="muted">${legendParts.join(' · ')}</span>
    </div>
    <div class="scatter-layout">
      <div class="scatter-y-axis mono" aria-hidden="true">
        <span>${esc(fmtDur(yBounds.max))}</span>
        <span>${esc(fmtDur(yMid))}</span>
        <span>${esc(fmtDur(yBounds.min))}</span>
      </div>
      <div class="scatter-plot" role="img" aria-label="Time vs Tokens trade-off scatter plot">
        <div class="scatter-canvas">
          <div class="scatter-grid-h" style="top:0%"></div>
          <div class="scatter-grid-h" style="top:50%"></div>
          <div class="scatter-grid-h" style="top:100%"></div>
          <div class="scatter-grid-v" style="left:0%"></div>
          <div class="scatter-grid-v" style="left:50%"></div>
          <div class="scatter-grid-v" style="left:100%"></div>
          <div class="scatter-crosshair-h" aria-hidden="true"></div>
          <div class="scatter-crosshair-v" aria-hidden="true"></div>
          ${dots}
        </div>
      </div>
      <div class="scatter-x-axis mono" aria-hidden="true">
        <span>${esc(xBounds.min === 0 ? '0' : compact(xBounds.min))}</span>
        <span>${esc(compact(xMid))}</span>
        <span>${esc(compact(xBounds.max))} tok/pass →</span>
      </div>
    </div>
  </div>`;
}

function labelForCandidate(arena, candLabel, blindMode) {
  if (blindMode) return candLabel;
  const meta = arena?.blindingMap?.[candLabel];
  if (!meta) return candLabel;
  return `${candLabel} · ${meta.variantLabel}`;
}

function renderBar(label, val) {
  const pct = Math.max(0, Math.min(100, ((Number(val) || 0) / 5) * 100));
  return `<div class="arena-bar-row">
    <span class="arena-bar-lbl">${esc(label)}</span>
    <div class="arena-bar-track"><div class="arena-bar-fill" style="width:${pct.toFixed(0)}%"></div></div>
    <span class="arena-bar-val mono">${Number(val || 0).toFixed(1)}</span>
  </div>`;
}

function renderDiffLines(patch) {
  if (!patch) return '<div class="empty">No diff recorded.</div>';
  const lines = String(patch).split('\n').slice(0, 600);
  return `<pre class="diff-view">${lines
    .map((line) => {
      const cls =
        line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')
          ? 'diff-hdr'
          : line.startsWith('@@')
            ? 'diff-hunk'
            : line.startsWith('+')
              ? 'diff-add'
              : line.startsWith('-')
                ? 'diff-del'
                : '';
      return cls ? `<span class="${cls}">${esc(line)}</span>` : esc(line);
    })
    .join(
      '\n'
    )}${String(patch).split('\n').length > 600 ? '\n…[preview capped at 600 lines]' : ''}</pre>`;
}

export function renderReplaySourceBar(exp) {
  if (exp?.mode !== 'replay') return '';
  const prTestCount =
    (exp.source?.testFiles?.length || 0) + (exp.source?.deletedTestFiles?.length || 0);
  const prTestsMode = exp.source?.prTests || 'off';
  const testBadge = prTestCount
    ? prTestsMode === 'tdd'
      ? `✓ ${prTestCount} PR test file${prTestCount > 1 ? 's' : ''} (TDD)`
      : prTestsMode === 'after'
        ? `✓ ${prTestCount} PR test file${prTestCount > 1 ? 's' : ''} (blind overlay)`
        : `${prTestCount} PR test file${prTestCount > 1 ? 's' : ''} (off)`
    : '';
  return `<div class="arena-source-bar" style="margin:0 0 10px">
    <span class="pill-badge copilot">${esc((exp.source?.provider || 'git').toUpperCase())} ${exp.source?.kind === 'pr' ? `PR #${esc(exp.source?.prId)}` : 'Branch'}</span>
    <span class="mono">${esc(exp.source?.sourceBranch || exp.base_ref)} → ${esc(exp.source?.targetBranch || 'main')}</span>
    ${exp.source?.prUrl ? `<a class="mini-btn" href="${esc(exp.source.prUrl)}" target="_blank" rel="noreferrer">Open PR ↗</a>` : ''}
    ${testBadge ? `<span class="pill-badge">${esc(testBadge)}</span>` : ''}
  </div>`;
}

const ARENA_AGENTS = ['copilot', 'claude', 'codex', 'freehand'];
const ARENA_PARTIES = [
  ['reviewer1', 'Reviewer 1'],
  ['reviewer2', 'Reviewer 2'],
  ['judge', 'Final Judge']
];

export function resolveArenaConfig(
  exp,
  uiState = null,
  { capabilities = {}, defaultAgent = 'copilot' } = {}
) {
  const draft = uiState?.arenaDrafts?.[exp?.id] || null;
  const configured = Boolean(exp?.arena?.enabled || exp?.arena_result);
  const pickParty = (key) => {
    if (draft?.[key]) {
      return {
        agent: draft[key].agent || defaultAgent,
        model: String(draft[key].model ?? '').trim()
      };
    }
    const saved = exp?.arena?.[key];
    let agent = saved?.agent || defaultAgent;
    let model = String(saved?.model ?? '').trim();
    if (!configured && capabilities?.[agent]?.available === false && defaultAgent) {
      agent = defaultAgent;
      model = '';
    }
    return { agent, model };
  };
  return {
    reviewer1: pickParty('reviewer1'),
    reviewer2: pickParty('reviewer2'),
    judge: pickParty('judge')
  };
}

const fmtArenaParty = (p) => `${p?.agent || 'copilot'}/${p?.model || 'default'}`;

export function formatArenaConfigSummary(cfg) {
  return `Configure reviewers & judge · ${fmtArenaParty(cfg.reviewer1)} vs ${fmtArenaParty(cfg.reviewer2)} · Judge: ${fmtArenaParty(cfg.judge)}`;
}

function isDetailsOpen(uiState, key, defaultOpen = false) {
  return uiState?.detailsOpen?.has(key) ? Boolean(uiState.detailsOpen.get(key)) : defaultOpen;
}

function renderArenaConfigDetails(
  exp,
  cfg,
  uiState,
  { capabilities = {}, getKnownModels = () => [] } = {}
) {
  const detailsKey = `arena-config:${exp.id}`;
  const isOpen = isDetailsOpen(uiState, detailsKey, false);
  const cols = ARENA_PARTIES.map(([key, label]) => {
    const party = cfg[key] || { agent: 'copilot', model: '' };
    const listId = `arena-models-${exp.id}-${key}`;
    const known = getKnownModels(party.agent) || [];
    const agentOpts = ARENA_AGENTS.map((a) => {
      const text = capabilities?.[a]?.available === false ? `${a} (missing)` : a;
      return `<option value="${esc(a)}"${party.agent === a ? ' selected' : ''}>${esc(text)}</option>`;
    }).join('');
    const dataOpts = known.map((m) => `<option value="${esc(m)}"></option>`).join('');
    return `<div class="replay-party">
      <div class="muted" style="font-size:11px;margin-bottom:2px">${esc(label)}</div>
      <select data-arena-cfg="${esc(exp.id)}" data-arena-party="${esc(key)}" data-arena-field="agent" aria-label="${esc(label)} agent">${agentOpts}</select>
      <input type="text" list="${esc(listId)}" data-arena-cfg="${esc(exp.id)}" data-arena-party="${esc(key)}" data-arena-field="model" value="${esc(party.model || '')}" placeholder="Model (default)" autocomplete="off" spellcheck="false" aria-label="${esc(label)} model" />
      <datalist id="${esc(listId)}">${dataOpts}</datalist>
    </div>`;
  }).join('');

  return `<details class="exp-prompt-details arena-config-details" data-details-key="${esc(detailsKey)}" data-arena-config-exp="${esc(exp.id)}"${isOpen ? ' open' : ''}>
    <summary data-arena-config-summary="${esc(exp.id)}">${esc(formatArenaConfigSummary(cfg))}</summary>
    <div class="exp-grid-3 arena-config-grid">${cols}</div>
  </details>`;
}

export function renderArenaSection(exp, uiState, runDetailCache, options = {}) {
  const arena = exp.arena_result;
  const isReplay = exp.mode === 'replay';
  const arenaEnabled = Boolean(exp.arena?.enabled || arena);
  const elig = assessArenaEligibility(exp.runs || [], exp);
  const hasComparableVariants = (exp.variants?.length || 0) >= 2 || elig.contestants.length >= 2;
  if (!isReplay && !arenaEnabled && !hasComparableVariants) return '';

  const blindMode = Boolean(uiState?.arenaBlindMode);
  const activeSubTab = uiState?.arenaSubTab || 'debate';
  const isRunningArena = uiState?.runningArenaExpId === exp.id;
  const arenaLive =
    uiState?.expArenaProgress?.experimentId === exp.id ? uiState.expArenaProgress : null;
  const arenaBusy = isRunningArena || Boolean(arenaLive);
  const partialAttr = elig.canComparePartial ? ' data-arena-passing-only="1"' : '';
  const battleLabel = elig.canComparePartial
    ? elig.passingReference
      ? 'Compare Passing vs PR (Battle)'
      : `Compare ${elig.passing.length} Passing (Battle)`
    : 'Run Full Battle';
  const quickLabel = elig.canComparePartial
    ? elig.passingReference
      ? 'Quick Compare vs PR'
      : 'Quick Dual Review'
    : 'Quick Dual Review';

  const cfg = resolveArenaConfig(exp, uiState, options);
  const configDetails =
    elig.canComparePassing || Boolean(arena)
      ? renderArenaConfigDetails(exp, cfg, uiState, options)
      : '';
  const liveNote = arenaBusy
    ? `<p class="arena-live-note mono" data-arena-live-note="${esc(exp.id)}">${esc(arenaLive ? `${arenaLive.phase || 'arena'}: ${arenaLive.tail || ''}` : 'Starting adversarial review…')}</p>`
    : '';
  const errNote =
    uiState?.arenaError?.expId === exp.id
      ? `<p class="arena-err-note">Arena failed: ${esc(uiState.arenaError.message)}</p>`
      : '';

  if (arena?.skipped) {
    const reason = elig.skipReason || arena.reason || 'Skipped because not enough runs passed.';
    return `<div class="arena-box" id="exp-arena-section">
      <div class="arena-verdict-head">
        <div>
          <h3>Adversarial Arena <span class="pill-badge warn">Skipped</span></h3>
          <p class="muted" style="margin:4px 0 0">${esc(reason)}</p>
        </div>
        ${
          elig.canComparePassing
            ? `<div class="exp-presets">
                <button type="button" class="mini-btn accent" data-exp-arena="${esc(exp.id)}" data-arena-mode="battle"${partialAttr} ${arenaBusy || exp.status === 'running' ? 'disabled' : ''}>${arenaBusy ? 'Running Arena…' : battleLabel}</button>
                <button type="button" class="mini-btn" data-exp-arena="${esc(exp.id)}" data-arena-mode="quick"${partialAttr} ${arenaBusy || exp.status === 'running' ? 'disabled' : ''}>${quickLabel}</button>
              </div>`
            : ''
        }
      </div>
      ${liveNote}
      ${errNote}
      ${configDetails}
    </div>`;
  }

  if (arena?.error) {
    const retryLabel = elig.canComparePartial
      ? elig.passingReference
        ? 'Compare Passing vs PR'
        : `Compare ${elig.passing.length} Passing`
      : 'Retry Battle';
    return `<div class="arena-box" id="exp-arena-section">
      <div class="arena-verdict-head">
        <div>
          <h3>Adversarial Arena</h3>
          <p style="color:var(--coral);margin:4px 0 0">Arena error: ${esc(arena.error)}</p>
          ${!elig.canComparePassing ? `<p class="muted" style="margin:4px 0 0">${esc(elig.skipReason)}</p>` : ''}
        </div>
        ${
          elig.canComparePassing
            ? `<div class="exp-presets">
                <button type="button" class="mini-btn accent" data-exp-arena="${esc(exp.id)}" data-arena-mode="battle"${partialAttr} ${arenaBusy ? 'disabled' : ''}>${arenaBusy ? 'Running Arena…' : retryLabel}</button>
                <button type="button" class="mini-btn" data-exp-arena="${esc(exp.id)}" data-arena-mode="quick"${partialAttr} ${arenaBusy ? 'disabled' : ''}>${quickLabel}</button>
              </div>`
            : ''
        }
      </div>
      ${liveNote}
      ${errNote}
      ${configDetails}
    </div>`;
  }

  if (!arena) {
    const subtitle =
      exp.status === 'running'
        ? exp.arena?.enabled
          ? exp.arena?.runOnPartialPass
            ? 'Arena runs last, once coding & verification runs finish (comparing passing runs).'
            : 'Arena runs last, once all coding & verification runs pass.'
          : 'Adversarial review available once coding & verification runs finish (need at least 2 passing runs).'
        : !elig.canComparePassing
          ? elig.skipReason
          : elig.canComparePartial
            ? elig.skipReason
            : 'No adversarial review recorded yet. Launch two blind reviewers + a Final Judge on these diffs.';
    return `<div class="arena-box" id="exp-arena-section">
      <div class="arena-verdict-head">
        <div>
          <h3>Adversarial Arena</h3>
          <p class="muted" style="margin:4px 0 0">${esc(subtitle)}</p>
        </div>
        ${
          exp.status === 'running' || elig.canComparePassing
            ? `<div class="exp-presets">
                <button type="button" class="mini-btn accent" data-exp-arena="${esc(exp.id)}" data-arena-mode="battle"${partialAttr} ${arenaBusy || exp.status === 'running' || !elig.canComparePassing ? 'disabled' : ''}>${arenaBusy ? 'Running Arena…' : battleLabel}</button>
                <button type="button" class="mini-btn" data-exp-arena="${esc(exp.id)}" data-arena-mode="quick"${partialAttr} ${arenaBusy || exp.status === 'running' || !elig.canComparePassing ? 'disabled' : ''}>${quickLabel}</button>
              </div>`
            : ''
        }
      </div>
      ${liveNote}
      ${errNote}
      ${configDetails}
    </div>`;
  }

  const v = arena.verdict || {};
  const winnerLabel = v.winner ? labelForCandidate(arena, v.winner, blindMode) : null;
  const overhead = arena.overhead || {};
  const candLabels = Object.keys(arena.blindingMap || {});

  const verdictBanner = `<div class="arena-verdict-card ${v.outcome === 'no_passing_candidate' ? 'is-fail' : 'is-win'}">
    <div class="arena-verdict-head">
      <div>
        <div class="arena-winner-line">
          ${
            v.outcome === 'no_passing_candidate'
              ? '<span class="pill-badge fail">NO PASSING CANDIDATE</span>'
              : `<span class="pill-badge copilot">WINNER</span> <strong>${esc(winnerLabel)}</strong>`
          }
          ${v.winnerAdjustedByTestGate ? '<span class="pill-badge warn" title="Judge preferred a candidate that failed verify_cmd; test gate enforced winner">Test Gate Enforced</span>' : ''}
          ${arena.excludedFailed?.length ? `<span class="pill-badge warn" title="Excluded failed runs: ${esc(arena.excludedFailed.join(', '))}">${arena.excludedFailed.length} failed excluded</span>` : ''}
          <span class="pill-badge">${arena.mode === 'quick' ? 'Quick Review' : 'Full Battle'}</span>
        </div>
        <p class="arena-exec-summary">${esc(v.executiveSummary || '')}</p>
        <div class="arena-meta-line muted">
          Reviewers: <code>${esc(arena.config?.reviewer1?.agent)}/${esc(arena.config?.reviewer1?.model || 'default')}</code> vs
          <code>${esc(arena.config?.reviewer2?.agent)}/${esc(arena.config?.reviewer2?.model || 'default')}</code> ·
          Judge: <code>${esc(v.judgeAgent || arena.config?.judge?.agent)}/${esc(v.judgeModel || arena.config?.judge?.model || 'default')}</code>
          · Arena overhead: <strong>${fmt(overhead.totalTokens)} tok</strong> (${usd(overhead.totalCostUsd)} · ${fmtDur(overhead.totalDurationMs)} · ${overhead.calls?.length || 0} calls)
        </div>
      </div>
      <div class="exp-presets">
        <button type="button" class="mini-btn" data-arena-blind-toggle="1">${blindMode ? 'Reveal Identities' : 'Blind Mode'}</button>
        <button type="button" class="mini-btn" data-exp-arena="${esc(exp.id)}" data-arena-mode="battle"${partialAttr} ${arenaBusy || !elig.canComparePassing ? 'disabled' : ''}${!elig.canComparePassing ? ` title="${esc(elig.skipReason)}"` : ''}>${arenaBusy ? 'Running…' : 'Re-run Battle'}</button>
        <button type="button" class="mini-btn" data-exp-arena="${esc(exp.id)}" data-arena-mode="quick"${partialAttr} ${arenaBusy || !elig.canComparePassing ? 'disabled' : ''}${!elig.canComparePassing ? ` title="${esc(elig.skipReason)}"` : ''}>Re-run Quick</button>
        <button type="button" class="mini-btn" data-exp-export="${esc(exp.id)}">Export HTML</button>
      </div>
    </div>
  </div>`;

  // Per-candidate final scores grid
  const scoreCards = `<div class="arena-score-grid">
    ${candLabels
      .map((lbl) => {
        const sc = v.scores?.[lbl] || {};
        const meta = arena.blindingMap?.[lbl] || {};
        const isWin = v.winner === lbl;
        return `<div class="arena-score-card ${isWin ? 'is-winner' : ''} ${sc.disqualified ? 'is-disq' : ''}">
          <div class="arena-score-top">
            <div>
              <strong>${esc(labelForCandidate(arena, lbl, blindMode))}</strong>
              ${!blindMode && meta.isReference ? '<span class="pill-badge">Original</span>' : ''}
              ${sc.disqualified ? '<span class="pill-badge fail">DISQUALIFIED (Verify Failed)</span>' : '<span class="pill-badge copilot">Verify OK</span>'}
            </div>
            <div class="arena-big-score ${isWin ? 'positive' : ''}">${Number(sc.overall || 0).toFixed(1)}<small>/5</small></div>
          </div>
          ${renderBar('Correctness', sc.correctness)}
          ${renderBar('Completeness', sc.completeness)}
          ${renderBar('Cleanliness', sc.cleanliness)}
          ${
            sc.strengths?.length
              ? `<div class="arena-list-block"><span class="arena-tag ok">Strengths</span><ul>${sc.strengths.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>`
              : ''
          }
          ${
            sc.issues?.length
              ? `<div class="arena-list-block"><span class="arena-tag bad">Issues</span><ul>${sc.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>`
              : ''
          }
        </div>`;
      })
      .join('')}
  </div>`;

  // Key disagreements
  const disagreementsHtml = v.keyDisagreements?.length
    ? `<div class="arena-disagree-block">
        <h4>Key Disagreements &amp; Judge Rulings</h4>
        <div class="arena-disagree-grid">
          ${v.keyDisagreements
            .map(
              (d) => `<div class="arena-disagree-card">
                <div class="arena-disagree-topic">${esc(d.topic)}</div>
                <div class="arena-disagree-row"><span>Reviewer 1:</span> ${esc(d.reviewer1)}</div>
                <div class="arena-disagree-row"><span>Reviewer 2:</span> ${esc(d.reviewer2)}</div>
                <div class="arena-disagree-ruling"><span>Judge ruling:</span> ${esc(d.ruling)}</div>
              </div>`
            )
            .join('')}
        </div>
      </div>`
    : '';

  const renderReviewerR1 = (title, r) => {
    if (!r) return '';
    if (r.error) {
      return `<div class="arena-turn-card"><h5>${esc(title)}</h5><p style="color:var(--coral)">Error: ${esc(r.error)}</p></div>`;
    }
    const p = r.parsed || {};
    return `<div class="arena-turn-card">
      <div class="arena-turn-head">
        <h5>${esc(title)} <small class="mono muted">${esc(r.agent)}/${esc(r.model)}</small></h5>
        <span class="pill-badge">Pick: ${esc(labelForCandidate(arena, p.tentativeWinner, blindMode))}</span>
      </div>
      <p>${esc(p.summary || '')}</p>
      ${candLabels
        .map((lbl) => {
          const c = p.candidates?.[lbl];
          if (!c) return '';
          return `<div class="arena-cand-note">
            <strong>${esc(labelForCandidate(arena, lbl, blindMode))}</strong> — ${esc(c.verdict || '')}
            ${c.issues?.length ? `<ul class="arena-mini-issues">${c.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
          </div>`;
        })
        .join('')}
    </div>`;
  };

  const renderReviewerR2 = (title, r) => {
    if (!r) return '';
    if (r.error) {
      return `<div class="arena-turn-card"><h5>${esc(title)}</h5><p style="color:var(--coral)">Error: ${esc(r.error)}</p></div>`;
    }
    const p = r.parsed || {};
    return `<div class="arena-turn-card">
      <div class="arena-turn-head">
        <h5>${esc(title)} <small class="mono muted">${esc(r.agent)}/${esc(r.model)}</small></h5>
        <span class="pill-badge copilot">Final: ${esc(labelForCandidate(arena, p.finalWinner, blindMode))}</span>
      </div>
      <p>${esc(p.summary || '')}</p>
      ${p.challenges?.length ? `<div class="arena-list-block"><span class="arena-tag bad">Challenges</span><ul>${p.challenges.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
      ${p.concessions?.length ? `<div class="arena-list-block"><span class="arena-tag ok">Concessions</span><ul>${p.concessions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
    </div>`;
  };

  const debateTabHtml = `${scoreCards}
    ${disagreementsHtml}
    <div class="arena-rounds">
      <h4>Round 1 — Independent Critiques</h4>
      <div class="arena-2col">
        ${renderReviewerR1('Reviewer 1', arena.round1?.reviewer1)}
        ${renderReviewerR1('Reviewer 2', arena.round1?.reviewer2)}
      </div>
      ${
        arena.round2
          ? `<h4 style="margin-top:14px">Round 2 — Adversarial Rebuttals</h4>
             <div class="arena-2col">
               ${renderReviewerR2('Reviewer 1 Rebuttal', arena.round2.reviewer1)}
               ${renderReviewerR2('Reviewer 2 Rebuttal', arena.round2.reviewer2)}
             </div>`
          : ''
      }
    </div>`;

  // Side-by-side Diff & Test Logs tab
  const runs = exp.runs || [];
  const defaultLeft = runs.find((r) => r.is_reference)?.id || runs[0]?.id || '';
  const winnerRunId = v.winner ? arena.blindingMap?.[v.winner]?.runId : '';
  const defaultRight =
    (winnerRunId && winnerRunId !== defaultLeft ? winnerRunId : null) ||
    runs.find((r) => r.id !== defaultLeft)?.id ||
    defaultLeft;
  const leftId =
    uiState.compareLeftRunId && runs.some((r) => r.id === uiState.compareLeftRunId)
      ? uiState.compareLeftRunId
      : defaultLeft;
  const rightId =
    uiState.compareRightRunId && runs.some((r) => r.id === uiState.compareRightRunId)
      ? uiState.compareRightRunId
      : defaultRight;

  const leftDetail = runDetailCache.get(leftId);
  const rightDetail = runDetailCache.get(rightId);

  const runOptionLabel = (r) => {
    if (blindMode) {
      const entry = Object.entries(arena.blindingMap || {}).find(([, m]) => m.runId === r.id);
      return entry ? entry[0] : r.id;
    }
    return `${r.variant_label}${r.is_reference ? ' (Original)' : ` #${r.repeat_index + 1}`}`;
  };

  const renderComparePane = (runSummary, detail) => {
    if (!runSummary) return '<div class="empty">Select a candidate.</div>';
    if (!detail) return '<div class="empty">Loading full diff &amp; test output…</div>';
    const triesSuffix = detail.verify_attempts > 1 ? ` · ${detail.verify_attempts} tries` : '';
    const verifyBadge = !exp.verify_cmd
      ? '<span class="muted">No verify cmd</span>'
      : detail.verify_exit_code == null
        ? '<span class="muted">Not run</span>'
        : detail.verify_exit_code === 0
          ? `<span class="pill-badge copilot">PASS (${fmtDur(detail.verify_duration_ms)}${triesSuffix})</span>`
          : `<span class="pill-badge fail">FAIL exit ${detail.verify_exit_code}${triesSuffix}</span>`;
    return `<div class="arena-diff-pane">
      <div class="arena-diff-pane-head">
        <strong>${esc(runOptionLabel(runSummary))}</strong>
        <span>${verifyBadge} <span class="mono muted">+${detail.diff_added}/-${detail.diff_deleted} · ${detail.diff_files}f</span></span>
      </div>
      ${renderDiffLines(detail.diff_patch)}
      ${
        detail.verify_output
          ? `<details class="exp-prompt-details" data-details-key="arena-verify:${esc(runSummary.id)}"${isDetailsOpen(uiState, `arena-verify:${runSummary.id}`, Boolean(detail.verify_exit_code)) ? ' open' : ''}>
              <summary>Verify output (${esc(exp.verify_cmd || 'tests')})</summary>
              <pre>${esc(detail.verify_output)}</pre>
            </details>`
          : ''
      }
    </div>`;
  };

  const compareOpts = runs.map((r) => ({ value: r.id, label: runOptionLabel(r) }));
  const compareSearchable = runs.length >= 6;
  const compareTabHtml = `<div class="arena-compare-bar">
      <div class="compare-field">
        <span class="filter-label">Left</span>
        ${renderComboHtml({
          value: leftId,
          options: compareOpts,
          searchable: compareSearchable,
          searchPlaceholder: 'Filter runs…',
          ariaLabel: 'Left diff candidate',
          inputAttrs: { 'data-arena-compare': 'left' }
        })}
      </div>
      <div class="compare-field">
        <span class="filter-label">Right</span>
        ${renderComboHtml({
          value: rightId,
          options: compareOpts,
          searchable: compareSearchable,
          searchPlaceholder: 'Filter runs…',
          ariaLabel: 'Right diff candidate',
          inputAttrs: { 'data-arena-compare': 'right' }
        })}
      </div>
    </div>
    <div class="arena-2col">
      ${renderComparePane(
        runs.find((r) => r.id === leftId),
        leftDetail
      )}
      ${renderComparePane(
        runs.find((r) => r.id === rightId),
        rightDetail
      )}
    </div>`;

  return `<div class="arena-box" id="exp-arena-section">
    ${verdictBanner}
    ${liveNote}
    ${errNote}
    ${configDetails}
    <div class="arena-subtabs">
      <button type="button" class="${activeSubTab === 'debate' ? 'active' : ''}" data-arena-subtab="debate">Adversarial Debate &amp; Scores</button>
      <button type="button" class="${activeSubTab === 'compare' ? 'active' : ''}" data-arena-subtab="compare" data-load-compare="${esc(leftId)},${esc(rightId)}">Side-by-Side Diff &amp; Test Logs</button>
    </div>
    ${activeSubTab === 'compare' ? compareTabHtml : debateTabHtml}
  </div>`;
}

export function buildStandaloneReportHtml(exp, runDetailsById = new Map()) {
  const sum = computeExperimentSummary(exp, exp.runs || []);
  const arena = exp.arena_result;
  const v = arena?.verdict;
  const rowsHtml = sum.variants
    .map(
      (x) => `<tr>
        <td><strong>${esc(x.label)}</strong>${x.isReference ? ' <em>(Original)</em>' : ''}</td>
        <td>${x.passedRuns}/${x.completedRuns}</td>
        <td>${x.medianDurationMs != null ? fmtDur(x.medianDurationMs) : '—'}</td>
        <td>${x.medianTokens != null ? fmt(x.medianTokens) : '—'}</td>
        <td>${esc(fmtCredits(x.medianCredits))}</td>
        <td>${x.medianCostUsd != null ? usd(x.medianCostUsd) : '—'}</td>
        <td>${x.medianDiffFiles != null ? `+${Math.round(x.medianDiffAdded || 0)}/-${Math.round(x.medianDiffDeleted || 0)} (${Math.round(x.medianDiffFiles)}f)` : '—'}</td>
        <td>${x.medianDiffOverlapPct != null ? `${x.medianDiffOverlapPct.toFixed(0)}%` : '—'}</td>
        <td>${x.judgeScore != null ? `${x.judgeScore.toFixed(1)}/5` : '—'}</td>
        <td>${x.qualityPerDollar != null ? `${x.qualityPerDollar.toFixed(1)}/$` : '—'}</td>
      </tr>`
    )
    .join('');

  const diffsHtml = (exp.runs || [])
    .map((r) => {
      const full = runDetailsById.get(r.id) || r;
      return `<details style="margin:10px 0;border:1px solid #2b3540;border-radius:8px;padding:10px">
        <summary style="cursor:pointer;font-weight:600">${esc(r.variant_label)} · <code>${esc(r.id)}</code> · verify=${r.verify_exit_code ?? 'n/a'} · +${r.diff_added}/-${r.diff_deleted}</summary>
        <pre style="overflow:auto;max-height:420px;font-size:12px">${esc(full.diff_patch || '(no diff)')}</pre>
        ${full.verify_output ? `<h4>Verify Output</h4><pre style="overflow:auto;max-height:240px;font-size:12px">${esc(full.verify_output)}</pre>` : ''}
      </details>`;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${esc(exp.name)} — Token Lab Report</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#0e1318;color:#e6edf3;max-width:1600px;margin:28px auto;padding:0 18px;line-height:1.5}
  h1,h2,h3{margin:0 0 8px} .muted{color:#8b949e} .card{background:#161d24;border:1px solid #2b3540;border-radius:10px;padding:16px;margin:14px 0}
  table{width:100%;border-collapse:collapse;font-size:13px} th,td{text-align:left;padding:8px;border-bottom:1px solid #26303a}
  th{color:#8b949e;font-weight:600} pre{background:#0b0f14;padding:10px;border-radius:6px;white-space:pre-wrap;word-break:break-word}
  .badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;background:#1e3a2f;color:#8fe8ad;font-weight:600}
</style>
</head>
<body>
  <h1>${esc(exp.name)}</h1>
  <p class="muted">${esc(projectName(exp.repo))} · base ${esc(exp.base_sha?.slice(0, 8))} · verify: <code>${esc(exp.verify_cmd || 'none')}</code> · generated ${new Date().toLocaleString()}</p>
  ${
    v
      ? `<div class="card">
          <span class="badge">${v.outcome === 'no_passing_candidate' ? 'NO PASSING CANDIDATE' : `WINNER: ${esc(labelForCandidate(arena, v.winner, false))}`}</span>
          <p>${esc(v.executiveSummary || '')}</p>
          <p class="muted">Arena overhead: ${fmt(arena.overhead?.totalTokens)} tokens (${usd(arena.overhead?.totalCostUsd)}) across ${arena.overhead?.calls?.length || 0} calls.</p>
        </div>`
      : ''
  }
  <div class="card">
    <h2>Scorecard</h2>
    <table>
      <thead><tr><th>Contestant</th><th>Passed</th><th>Time</th><th>Tokens</th><th>Credits</th><th>Est. $</th><th>Diff</th><th>Overlap</th><th>Judge</th><th>Score/$</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>
  ${
    v?.keyDisagreements?.length
      ? `<div class="card"><h2>Key Adversarial Disagreements</h2>${v.keyDisagreements
          .map(
            (d) =>
              `<p><strong>${esc(d.topic)}</strong><br/>R1: ${esc(d.reviewer1)}<br/>R2: ${esc(d.reviewer2)}<br/><em>Judge: ${esc(d.ruling)}</em></p>`
          )
          .join('')}</div>`
      : ''
  }
  <div class="card">
    <h2>Task Prompt</h2>
    <pre>${esc(exp.prompt)}</pre>
  </div>
  <div class="card">
    <h2>Diffs &amp; Verification Logs</h2>
    ${diffsHtml}
  </div>
</body>
</html>`;
}

const replayModalEl = () => document.getElementById('replay-modal');
function setReplayFormError(msg) {
  const el = document.getElementById('replay-form-error');
  if (el) el.textContent = msg || '';
}

export function createReplayWizardController({
  getCapabilities,
  getKnownModels,
  onExperimentCreated
}) {
  const state = {
    editingId: null,
    editingRepeats: 1,
    repos: [],
    repo: '',
    scm: null,
    targetTab: 'prs', // 'prs' | 'branches'
    prs: [],
    prsError: '',
    prsHint: '',
    branches: [],
    scripts: [],
    prefs: { setupCmd: '', verifyCmd: '' },
    search: '',
    loadingTargets: false,
    inspecting: false,
    inspected: null,
    synthesizing: false,
    advancedHarness: false,
    models: [],
    error: ''
  };

  const defaultAgent = () => {
    const caps = getCapabilities();
    if (caps?.copilot?.available) return 'copilot';
    if (caps?.claude?.available) return 'claude';
    if (caps?.codex?.available) return 'codex';
    if (caps?.freehand?.available) return 'freehand';
    return 'copilot';
  };

  const AGENT_OPTS = ['copilot', 'claude', 'codex', 'freehand'];
  const agentOptions = () => {
    const caps = getCapabilities() || {};
    return AGENT_OPTS.map((a) => [a, caps[a]?.available === false ? `${a} (missing)` : a]);
  };
  const EFFORT_OPTS = ['default', 'low', 'medium', 'high', 'xhigh'].map((e) => [e, `effort: ${e}`]);
  const RTK_OPTS = ['off', 'on', 'ultra'].map((r) => [r, `rtk: ${r}`]);
  const GRAPHIFY_OPTS = ['off', 'on'].map((g) => [g, `graphify: ${g}`]);
  const ARENA_MODE_OPTS = [
    ['battle', 'Full Battle (Critique + Rebuttal + Judge)'],
    ['quick', 'Quick (Parallel Critics + Judge)'],
    ['off', 'Off (metrics & tests only)']
  ];
  const PR_TESTS_OPTS = [
    ['tdd', 'Pre-load failing PR tests (TDD) — restored before verify'],
    ['after', 'Overlay after run (Blind acceptance tests)'],
    ['off', 'Off (existing repo tests only)']
  ];

  function syncHarnessUi() {
    const chk = document.getElementById('replay-advanced-harness');
    if (chk) chk.checked = state.advancedHarness;
    for (const id of [
      'replay-r1-agent-combo',
      'replay-r2-agent-combo',
      'replay-judge-agent-combo'
    ]) {
      const el = document.getElementById(id);
      if (el) el.hidden = !state.advancedHarness;
    }
  }

  function renderModelsList() {
    const box = document.getElementById('replay-models');
    if (!box) return;
    const agents = agentOptions();
    const fallbackAgent = defaultAgent();
    const rows = state.models.map((m, idx) => {
      const rowAgent = m.agent || fallbackAgent;
      const knownModels = getKnownModels(rowAgent);
      const row = document.createElement('div');
      row.className = state.advancedHarness ? 'replay-model-row' : 'replay-model-row no-harness';
      row.dataset.rmIdx = String(idx);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'mini-btn danger';
      del.dataset.rmDel = String(idx);
      del.disabled = state.models.length <= 1;
      del.textContent = '✕';
      const cells = [];
      if (state.advancedHarness) {
        cells.push(
          createCombo({
            value: rowAgent,
            options: agents,
            ariaLabel: 'Agent CLI',
            inputAttrs: { 'data-rm': 'agent' }
          })
        );
      }
      cells.push(
        createCombo({
          value: m.model,
          options: knownModels,
          searchable: true,
          allowCustom: true,
          emptyLabel: 'Default (auto)',
          placeholder: 'Model (e.g. claude-sonnet-5.5, gpt-5.4)',
          searchPlaceholder: 'Filter or type model…',
          ariaLabel: 'Model',
          inputAttrs: { 'data-rm': 'model' }
        }),
        createCombo({
          value: m.effort,
          options: EFFORT_OPTS,
          title: 'Reasoning effort',
          ariaLabel: 'Reasoning effort',
          inputAttrs: { 'data-rm': 'effort' }
        }),
        createCombo({
          value: m.rtk,
          options: RTK_OPTS,
          title: 'RTK',
          ariaLabel: 'RTK',
          inputAttrs: { 'data-rm': 'rtk' }
        }),
        createCombo({
          value: m.graphify || 'off',
          options: GRAPHIFY_OPTS,
          title: 'Graphify',
          ariaLabel: 'Graphify',
          inputAttrs: { 'data-rm': 'graphify' }
        }),
        del
      );
      row.append(...cells);
      return row;
    });
    box.replaceChildren(...rows);
  }

  function syncModelsFromDom() {
    const rows = document.querySelectorAll('#replay-models .replay-model-row');
    if (!rows.length) return;
    const fallbackAgent = defaultAgent();
    state.models = [...rows].map((row, idx) => ({
      id: state.models[idx]?.id || '',
      agent: state.advancedHarness
        ? row.querySelector('[data-rm="agent"]')?.value || fallbackAgent
        : fallbackAgent,
      model: row.querySelector('[data-rm="model"]').value.trim(),
      effort: row.querySelector('[data-rm="effort"]').value,
      rtk: row.querySelector('[data-rm="rtk"]').value,
      graphify: row.querySelector('[data-rm="graphify"]')?.value || 'off'
    }));
  }

  function renderTargetList() {
    const box = document.getElementById('replay-targets');
    const hintEl = document.getElementById('replay-scm-hint');
    if (!box) return;
    if (hintEl) {
      const h = state.targetTab === 'prs' ? state.prsError || state.prsHint : '';
      hintEl.textContent = h || '';
      hintEl.hidden = !h;
    }
    if (state.loadingTargets) {
      box.innerHTML = '<div class="empty">Loading branches &amp; pull requests…</div>';
      return;
    }
    const q = state.search.trim().toLowerCase();
    if (state.targetTab === 'prs') {
      const items = state.prs.filter(
        (p) =>
          !q ||
          String(p.id).includes(q) ||
          p.title.toLowerCase().includes(q) ||
          p.sourceBranch.toLowerCase().includes(q) ||
          p.author.toLowerCase().includes(q)
      );
      if (!items.length) {
        box.innerHTML =
          '<div class="empty">No pull requests found. Switch to <strong>Local Branches</strong> or enter another repo path.</div>';
        return;
      }
      box.innerHTML = items
        .slice(0, 30)
        .map((p) => {
          const sel =
            state.inspected?.kind === 'pr' && String(state.inspected?.pr?.id) === String(p.id);
          return `<button type="button" class="replay-target-item ${sel ? 'selected' : ''}" data-pick-pr="${esc(p.id)}">
            <div class="replay-target-title"><strong>#${esc(p.id)}</strong> ${esc(p.title)}</div>
            <div class="replay-target-meta">
              <span class="mono">${esc(p.sourceBranch)} → ${esc(p.targetBranch)}</span>
              <span>${esc(p.author)} · <span class="pill-badge">${esc(p.status)}</span></span>
            </div>
          </button>`;
        })
        .join('');
    } else {
      const items = state.branches.filter(
        (b) =>
          !b.isDefault &&
          (!q || b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q))
      );
      if (!items.length) {
        box.innerHTML = '<div class="empty">No feature branches found in this repo.</div>';
        return;
      }
      box.innerHTML = items
        .slice(0, 40)
        .map((b) => {
          const sel =
            state.inspected?.kind === 'branch' && state.inspected?.sourceBranch === b.name;
          return `<button type="button" class="replay-target-item ${sel ? 'selected' : ''}" data-pick-branch="${esc(b.name)}">
            <div class="replay-target-title"><span class="mono">${esc(b.name)}</span> ${b.isCurrent ? '<span class="pill-badge copilot">HEAD</span>' : ''}</div>
            <div class="replay-target-meta">
              <span>${esc(b.subject.slice(0, 80))}</span>
              <span>+${b.aheadCount} commit${b.aheadCount === 1 ? '' : 's'} · ${esc(b.author)}</span>
            </div>
          </button>`;
        })
        .join('');
    }
  }

  let repoReqSeq = 0;
  let lastAutoVerifyCmd = '';
  let lastAutoSetupCmd = '';

  function syncVerifyScriptCombo() {
    setComboOptions(
      'replay-verify-combo',
      buildVerifyScriptOptions(state.scripts, {
        changedFiles: state.inspected?.changedFiles || []
      }),
      { clearInvalid: false }
    );
  }

  function renderInspectedSummary() {
    const box = document.getElementById('replay-inspected');
    if (!box) return;
    if (state.inspecting) {
      box.innerHTML = '<div class="empty">Inspecting diff, base commit &amp; test files…</div>';
      return;
    }
    const ins = state.inspected;
    if (!ins) {
      box.innerHTML =
        '<div class="empty">Select a Pull Request or branch above to auto-fill task spec, base commit, and detected test files.</div>';
      return;
    }
    const histBadge = ins.history
      ? `<span class="pill-badge copilot" title="Auto-matched from local Token Lab sessions">Original tracked: ${compact(ins.history.total)} tok · ${usd(ins.history.estCostUsd)}</span>`
      : '<span class="muted">No local session history for original branch</span>';
    const testsHtml = ins.testFiles?.length
      ? `<div class="replay-test-files"><strong>Detected PR tests (${ins.testFiles.length}):</strong> ${ins.testFiles.map((f) => `<code>${esc(f)}</code>`).join(' ')}</div>`
      : '<div class="muted" style="margin-top:4px">No new/modified test files detected in PR diff.</div>';

    const commitsBit = ins.commitCount
      ? ` · ${ins.commitCount} commit${ins.commitCount === 1 ? '' : 's'}`
      : '';
    const commitItems =
      Array.isArray(ins.commits) && ins.commits.length
        ? ins.commits
        : (ins.commitMessages || []).map((msg) => {
            const [subject = '', ...rest] = String(msg).split(/\r?\n/);
            return { sha: '', subject: subject.trim(), body: rest.join('\n').trim() };
          });
    const moreCommits =
      ins.commitCount > commitItems.length
        ? `<div class="muted replay-commits-more">…and ${ins.commitCount - commitItems.length} more commit${ins.commitCount - commitItems.length === 1 ? '' : 's'}</div>`
        : '';
    const commitsHtml = commitItems.length
      ? `<div class="replay-commits">
          <div class="replay-commits-head"><strong>Commits (${ins.commitCount || commitItems.length}):</strong></div>
          <ul class="replay-commit-list">
            ${commitItems
              .map(
                (c) => `<li>
                  <div class="replay-commit-subject">${c.sha ? `<code class="mono">${esc(c.sha)}</code> ` : ''}${esc(c.subject)}</div>
                  ${c.body ? `<div class="replay-commit-body">${esc(c.body)}</div>` : ''}
                </li>`
              )
              .join('')}
          </ul>
          ${moreCommits}
        </div>`
      : '';
    box.innerHTML = `<div class="replay-summary-card">
      <div class="replay-summary-top">
        <div>
          <strong>${esc(ins.suggestedName)}</strong>
          <div class="mono muted">${esc((ins.baseSha || '').slice(0, 8))} → ${esc((ins.targetSha || '').slice(0, 8))} · ${ins.diffFiles} files (+${ins.diffAdded}/-${ins.diffDeleted})${commitsBit}</div>
        </div>
        <div>${histBadge}</div>
      </div>
      ${commitsHtml}
      ${testsHtml}
    </div>`;
  }

  async function loadRepoTargets(repoPath, { preserveInspected = false } = {}) {
    const clean = String(repoPath || '').trim();
    if (!clean) return;
    const reqSeq = ++repoReqSeq;
    state.repo = clean;
    state.loadingTargets = true;
    if (!preserveInspected) state.inspected = null;
    state.prs = [];
    state.branches = [];
    state.scripts = [];
    state.prsError = '';
    state.prsHint = '';
    syncVerifyScriptCombo();
    renderTargetList();
    renderInspectedSummary();

    try {
      const [brRes, prRes] = await Promise.all([
        fetch(`/api/scm/branches?repo=${encodeURIComponent(clean)}`),
        fetch(`/api/scm/prs?repo=${encodeURIComponent(clean)}`)
      ]);
      const brData = await brRes.json();
      const prData = await prRes.json();
      if (reqSeq !== repoReqSeq) return;
      if (!brRes.ok) throw new Error(brData.error || 'Failed to load repository');

      state.scm = brData;
      state.branches = brData.branches || [];
      state.scripts = brData.scripts || [];
      state.prefs = brData.prefs || { setupCmd: '', verifyCmd: '' };
      state.prs = prData.prs || [];
      state.prsError = prData.error || '';
      state.prsHint = prData.hint || '';

      // Auto-select tab matching preserved target, or Local Branches if no PRs returned
      if (preserveInspected && state.inspected?.kind) {
        state.targetTab = state.inspected.kind === 'pr' ? 'prs' : 'branches';
      } else {
        state.targetTab = state.prs.length ? 'prs' : 'branches';
      }
      syncTabButtons();

      const form = document.getElementById('replayform');
      if (form && !preserveInspected) {
        const curVerify = form.elements.verifyCmd.value;
        if (!curVerify || curVerify === lastAutoVerifyCmd) {
          const nextVerify = state.prefs.verifyCmd || '';
          setComboValue('replay-verify-combo', nextVerify);
          lastAutoVerifyCmd = nextVerify;
        }
        const curSetup = form.elements.setupCmd.value;
        if (!curSetup || curSetup === lastAutoSetupCmd) {
          const nextSetup =
            state.prefs.setupCmd ||
            (brData.packageManager === 'pnpm' ? 'pnpm i --prefer-offline' : '');
          form.elements.setupCmd.value = nextSetup;
          lastAutoSetupCmd = nextSetup;
        }
      }
      syncVerifyScriptCombo();
    } catch (err) {
      if (reqSeq !== repoReqSeq) return;
      state.prsError = err.message;
    } finally {
      if (reqSeq === repoReqSeq) {
        state.loadingTargets = false;
        renderTargetList();
      }
    }
  }

  async function pickTarget({ kind, prId, branch }) {
    state.inspecting = true;
    state.error = '';
    setReplayFormError('');
    renderInspectedSummary();
    try {
      const res = await fetch('/api/experiments/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: state.repo, kind, prId, branch })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Inspect failed');
      state.inspected = data;
      const form = document.getElementById('replayform');
      if (form) {
        form.elements.name.value = data.suggestedName || '';
        form.elements.prompt.value = data.suggestedPrompt || '';
        if (!form.elements.verifyCmd.value && data.prefs?.verifyCmd) {
          setComboValue('replay-verify-combo', data.prefs.verifyCmd);
          lastAutoVerifyCmd = data.prefs.verifyCmd;
        }
        const nextSetup =
          data.prefs?.setupCmd || (data.packageManager === 'pnpm' ? 'pnpm i --prefer-offline' : '');
        if (!form.elements.setupCmd.value && nextSetup) {
          form.elements.setupCmd.value = nextSetup;
          lastAutoSetupCmd = nextSetup;
        }
        setComboValue(
          'replay-pr-tests-combo',
          data.testFiles?.length || data.deletedTestFiles?.length ? 'tdd' : 'off'
        );
      }
      if (data.scripts) state.scripts = data.scripts;
      syncVerifyScriptCombo();
    } catch (err) {
      setReplayFormError(err.message);
    } finally {
      state.inspecting = false;
      renderTargetList();
      renderInspectedSummary();
    }
  }

  function syncTabButtons() {
    document.querySelectorAll('[data-replay-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.replayTab === state.targetTab);
    });
  }

  function syncModalModeUi() {
    const titleEl = document.getElementById('replay-modal-title');
    const saveBtn = document.getElementById('replay-save');
    const submitBtn = document.getElementById('replay-submit');
    const isEdit = Boolean(state.editingId);
    if (titleEl) {
      titleEl.textContent = isEdit
        ? 'Edit PR / Branch Replay'
        : 'Replay PR / Branch & Adversarial Battle';
    }
    if (saveBtn) {
      saveBtn.hidden = !isEdit;
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save Changes';
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = isEdit ? 'Save & Re-run' : 'Launch Replay & Battle';
    }
  }

  async function open({ defaultRepo = '', editFrom = null, cloneFrom = null } = {}) {
    const dlg = replayModalEl();
    if (!dlg) return;
    setReplayFormError('');
    const form = document.getElementById('replayform');
    form.reset();

    const sourceExp = editFrom || cloneFrom;
    state.editingId = editFrom ? editFrom.id : null;
    state.editingRepeats = editFrom ? editFrom.repeats || 1 : 1;

    const first = defaultAgent();
    const agents = agentOptions();
    setComboOptions('replay-r1-agent-combo', agents);
    setComboOptions('replay-r2-agent-combo', agents);
    setComboOptions('replay-judge-agent-combo', agents);
    setComboValue('replay-repo-combo', '');

    if (sourceExp) {
      const src = sourceExp.source || {};
      const arena = sourceExp.arena || {};
      const r1Agent = arena.reviewer1?.agent || first;
      const r2Agent = arena.reviewer2?.agent || first;
      const judgeAgent = arena.judge?.agent || first;

      state.models = (sourceExp.variants || []).length
        ? sourceExp.variants.map((v) => ({
            id: editFrom ? v.id || '' : '',
            agent: v.agent || first,
            model: v.model || '',
            effort: v.effort || 'default',
            rtk: v.rtk || 'off',
            graphify: v.graphify || 'off'
          }))
        : [{ id: '', agent: first, model: '', effort: 'default', rtk: 'off', graphify: 'off' }];
      state.advancedHarness =
        first !== 'copilot' ||
        state.models.some((m) => (m.agent || 'copilot') !== first) ||
        r1Agent !== first ||
        r2Agent !== first ||
        judgeAgent !== first;

      setComboOptions('replay-r1-model-combo', getKnownModels(r1Agent));
      setComboOptions('replay-r2-model-combo', getKnownModels(r2Agent));
      setComboOptions('replay-judge-model-combo', getKnownModels(judgeAgent));
      const arenaMode = !arena.enabled ? 'off' : arena.mode === 'quick' ? 'quick' : 'battle';
      setComboValue('replay-arena-mode-combo', arenaMode);
      setComboValue('replay-r1-agent-combo', r1Agent);
      setComboValue('replay-r2-agent-combo', r2Agent);
      setComboValue('replay-judge-agent-combo', judgeAgent);
      setComboValue('replay-r1-model-combo', arena.reviewer1?.model || '');
      setComboValue('replay-r2-model-combo', arena.reviewer2?.model || '');
      setComboValue('replay-judge-model-combo', arena.judge?.model || '');

      form.elements.repo.value = sourceExp.repo || '';
      form.elements.name.value = editFrom ? sourceExp.name || '' : `${sourceExp.name} (copy)`;
      form.elements.prompt.value = sourceExp.prompt || '';
      setComboValue('replay-verify-combo', sourceExp.verify_cmd || '');
      lastAutoVerifyCmd = '';
      lastAutoSetupCmd = '';
      form.elements.setupCmd.value = sourceExp.setup_cmd || '';
      if (form.elements.verifyRetries) {
        form.elements.verifyRetries.value = sourceExp.verify_retries ?? 3;
      }
      if (form.elements.concurrency) form.elements.concurrency.value = sourceExp.concurrency || 1;
      form.elements.timeoutMin.value = Math.min(
        60,
        Math.max(1, Math.round((sourceExp.timeout_sec || 3600) / 60))
      );
      form.elements.includeOriginal.checked = src.includeOriginal !== false;
      setComboValue('replay-pr-tests-combo', src.prTests || 'off');
      form.elements.verifyOriginal.checked = Boolean(src.verifyOriginal);
      if (form.elements.arenaRunOnPartialPass) {
        form.elements.arenaRunOnPartialPass.checked = Boolean(arena.runOnPartialPass);
      }

      state.inspected = {
        repo: sourceExp.repo,
        kind: src.kind || 'branch',
        provider: src.provider || 'git',
        pr: src.prId ? { id: src.prId, url: src.prUrl || '', title: src.prTitle || '' } : null,
        sourceBranch: src.sourceBranch || '',
        targetBranch: src.targetBranch || '',
        baseSha: sourceExp.base_sha || sourceExp.base_ref || '',
        targetSha: src.targetSha || '',
        changedFiles: src.changedFiles || [],
        testFiles: src.testFiles || [],
        deletedTestFiles: src.deletedTestFiles || [],
        diffFiles: src.diffFiles || 0,
        diffAdded: src.diffAdded || 0,
        diffDeleted: src.diffDeleted || 0,
        diffPatch: '',
        commitCount: 0,
        commits: [],
        commitMessages: [],
        suggestedName: sourceExp.name || '',
        suggestedPrompt: sourceExp.prompt || '',
        history: null
      };
    } else {
      const models = getKnownModels(first);
      state.advancedHarness = first !== 'copilot';
      state.models = [
        { id: '', agent: first, model: '', effort: 'default', rtk: 'off', graphify: 'off' }
      ];
      setComboOptions('replay-r1-model-combo', models);
      setComboOptions('replay-r2-model-combo', models);
      setComboOptions('replay-judge-model-combo', models);
      setComboValue('replay-arena-mode-combo', 'battle');
      setComboValue('replay-r1-agent-combo', first);
      setComboValue('replay-r2-agent-combo', first);
      setComboValue('replay-judge-agent-combo', first);
      setComboValue('replay-r1-model-combo', '');
      setComboValue('replay-r2-model-combo', '');
      setComboValue('replay-judge-model-combo', '');
      setComboValue('replay-verify-combo', '');
      lastAutoVerifyCmd = '';
      lastAutoSetupCmd = '';
      if (form.elements.verifyRetries) form.elements.verifyRetries.value = 3;
      if (form.elements.concurrency) form.elements.concurrency.value = 1;
      form.elements.includeOriginal.checked = true;
      setComboValue('replay-pr-tests-combo', 'tdd');
      form.elements.verifyOriginal.checked = false;
      if (form.elements.arenaRunOnPartialPass) form.elements.arenaRunOnPartialPass.checked = false;
      state.inspected = null;
    }

    state.search = '';
    syncModalModeUi();
    syncHarnessUi();
    syncConcurrencyWarning();
    syncRetryWarning();
    renderModelsList();
    renderInspectedSummary();

    dlg.showModal();

    // Load known git repos from Token Lab
    try {
      const r = await fetch('/api/scm/repos');
      const d = await r.json();
      state.repos = d.repos || [];
      setComboOptions(
        'replay-repo-combo',
        state.repos.map((x) => ({
          value: x.path,
          label: `${x.name} (${x.provider})`,
          sub: x.path
        }))
      );
      if (sourceExp?.repo) {
        const matched = state.repos.find((x) => sameProjectPath(x.path, sourceExp.repo));
        if (matched) setComboValue('replay-repo-combo', matched.path);
        await loadRepoTargets(sourceExp.repo, { preserveInspected: true });
      } else if (state.repos.length) {
        const initialRepo =
          state.repos.find((x) => sameProjectPath(x.path, defaultRepo)) || state.repos[0];
        form.elements.repo.value = initialRepo.path;
        setComboValue('replay-repo-combo', initialRepo.path);
        await loadRepoTargets(initialRepo.path);
      }
    } catch {}
  }

  function syncRetryWarning() {
    const retries = document.getElementById('replayform').elements.verifyRetries;
    document.getElementById('replay-retries-warn').hidden = retries.valueAsNumber !== 0;
  }

  function syncConcurrencyWarning() {
    const form = document.getElementById('replayform');
    const warn = document.getElementById('replay-concurrency-warn');
    if (!form || !warn) return;
    warn.hidden = !(Number(form.elements.concurrency?.value) > 1);
  }

  function bindEvents() {
    const dlg = replayModalEl();
    if (!dlg) return;
    const replayConc = document.getElementById('replayform')?.elements?.concurrency;
    document
      .getElementById('replayform')
      .elements.verifyRetries.addEventListener('input', syncRetryWarning);
    replayConc?.addEventListener('input', syncConcurrencyWarning);
    replayConc?.addEventListener('change', syncConcurrencyWarning);

    initCombo('replay-repo-combo', {
      searchable: true,
      placeholder: '— Pick tracked repo —',
      options: []
    });
    initCombo('replay-verify-combo', {
      searchable: true,
      allowCustom: true,
      emptyLabel: 'None (skip verification)',
      placeholder: 'Select package.json script or type custom…',
      highlightWhenSet: true,
      options: []
    });
    initCombo('replay-pr-tests-combo', { options: PR_TESTS_OPTS, value: 'tdd' });
    initCombo('replay-arena-mode-combo', { options: ARENA_MODE_OPTS, value: 'battle' });
    initCombo('replay-r1-agent-combo', { options: AGENT_OPTS, value: 'copilot' });
    initCombo('replay-r2-agent-combo', { options: AGENT_OPTS, value: 'copilot' });
    initCombo('replay-judge-agent-combo', { options: AGENT_OPTS, value: 'copilot' });
    for (const id of [
      'replay-r1-model-combo',
      'replay-r2-model-combo',
      'replay-judge-model-combo'
    ]) {
      initCombo(id, {
        searchable: true,
        allowCustom: true,
        emptyLabel: 'Default (auto)',
        placeholder: 'Model (optional)',
        options: []
      });
    }

    document.getElementById('replay-cancel')?.addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => {
      state.editingId = null;
      state.editingRepeats = 1;
    });

    document.getElementById('replay-repo-select')?.addEventListener('change', (e) => {
      const v = e.target.value;
      const form = document.getElementById('replayform');
      if (v && form) {
        form.elements.repo.value = v;
        void loadRepoTargets(v);
      }
    });

    document.getElementById('replay-load-repo')?.addEventListener('click', () => {
      const form = document.getElementById('replayform');
      if (form?.elements.repo.value.trim()) {
        void loadRepoTargets(form.elements.repo.value.trim());
      }
    });

    document.getElementById('replay-target-search')?.addEventListener('input', (e) => {
      state.search = e.target.value;
      renderTargetList();
    });

    document.getElementById('replay-same-model-harnesses')?.addEventListener('click', () => {
      syncModelsFromDom();
      const caps = getCapabilities() || {};
      const avail = AGENT_OPTS.filter((a) => caps[a]?.available);
      const agents = avail.length >= 2 ? avail : [...AGENT_OPTS];
      const sharedModel =
        state.models[0]?.model || getKnownModels(agents[0]).find((m) => m && m !== 'auto') || '';
      state.advancedHarness = true;
      state.models = agents.map((agent) => ({
        id: '',
        agent,
        model: sharedModel,
        effort: state.models[0]?.effort || 'default',
        rtk: state.models[0]?.rtk || 'off',
        graphify: state.models[0]?.graphify || 'off'
      }));
      syncHarnessUi();
      renderModelsList();
    });

    document.getElementById('replay-harnesses-models')?.addEventListener('click', () => {
      syncModelsFromDom();
      const caps = getCapabilities() || {};
      const avail = AGENT_OPTS.filter((a) => caps[a]?.available);
      const agents = avail.length >= 2 ? avail : [...AGENT_OPTS];
      state.advancedHarness = true;
      state.models = agents.map((agent) => ({
        id: '',
        agent,
        model: getKnownModels(agent).find((m) => m && m !== 'auto') || '',
        effort: 'default',
        rtk: 'off',
        graphify: 'off'
      }));
      syncHarnessUi();
      renderModelsList();
    });

    document.getElementById('replay-advanced-harness')?.addEventListener('change', (e) => {
      syncModelsFromDom();
      state.advancedHarness = e.target.checked;
      if (!state.advancedHarness) {
        const ag = defaultAgent();
        const models = getKnownModels(ag);
        state.models = state.models.map((m) => ({ ...m, agent: ag }));
        setComboValue('replay-r1-agent-combo', ag);
        setComboValue('replay-r2-agent-combo', ag);
        setComboValue('replay-judge-agent-combo', ag);
        setComboOptions('replay-r1-model-combo', models, { clearInvalid: false });
        setComboOptions('replay-r2-model-combo', models, { clearInvalid: false });
        setComboOptions('replay-judge-model-combo', models, { clearInvalid: false });
      }
      syncHarnessUi();
      renderModelsList();
    });

    dlg.addEventListener('change', (e) => {
      if (e.target.dataset?.rm === 'agent') {
        syncModelsFromDom();
        renderModelsList();
        return;
      }
      const arenaModelMap = {
        r1Agent: 'replay-r1-model-combo',
        r2Agent: 'replay-r2-model-combo',
        judgeAgent: 'replay-judge-model-combo'
      };
      const targetCombo = arenaModelMap[e.target.name];
      if (targetCombo) {
        setComboOptions(targetCombo, getKnownModels(e.target.value), { clearInvalid: false });
      }
    });

    dlg.addEventListener('click', (e) => {
      const tabBtn = e.target.closest?.('[data-replay-tab]');
      if (tabBtn) {
        state.targetTab = tabBtn.dataset.replayTab;
        syncTabButtons();
        renderTargetList();
        return;
      }
      const prBtn = e.target.closest?.('[data-pick-pr]');
      if (prBtn) {
        void pickTarget({ kind: 'pr', prId: prBtn.dataset.pickPr });
        return;
      }
      const brBtn = e.target.closest?.('[data-pick-branch]');
      if (brBtn) {
        void pickTarget({ kind: 'branch', branch: brBtn.dataset.pickBranch });
        return;
      }
      if (e.target.closest?.('#replay-add-model')) {
        syncModelsFromDom();
        state.models.push({
          id: '',
          agent: defaultAgent(),
          model: '',
          effort: 'default',
          rtk: 'off',
          graphify: 'off'
        });
        renderModelsList();
        return;
      }
      const delBtn = e.target.closest?.('[data-rm-del]');
      if (delBtn) {
        syncModelsFromDom();
        if (state.models.length > 1) {
          state.models.splice(Number(delBtn.dataset.rmDel), 1);
          renderModelsList();
        }
        return;
      }
      if (e.target.closest?.('#replay-synth-spec')) {
        if (!state.inspected || state.synthesizing) return;
        const btn = document.getElementById('replay-synth-spec');
        const form = document.getElementById('replayform');
        state.synthesizing = true;
        btn.disabled = true;
        btn.textContent = 'Synthesizing blind spec…';
        void (async () => {
          try {
            if (!state.inspected.diffPatch) {
              const insRes = await fetch('/api/experiments/inspect', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  repo: state.inspected.repo,
                  kind: state.inspected.kind === 'pr' ? 'pr' : 'branch',
                  prId: state.inspected.pr?.id,
                  branch: state.inspected.sourceBranch,
                  baseBranch: state.inspected.targetBranch
                })
              });
              const insData = await insRes.json();
              if (!insRes.ok) throw new Error(insData.error || 'Inspect failed');
              state.inspected = { ...state.inspected, ...insData };
            }
            const res = await fetch('/api/experiments/synthesize-spec', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                title: state.inspected.pr?.title || state.inspected.sourceBranch,
                description: state.inspected.pr?.description || '',
                commitMessages: state.inspected.commitMessages || [],
                diffPatch: state.inspected.diffPatch || '',
                agent: state.advancedHarness
                  ? form.elements.judgeAgent.value || defaultAgent()
                  : defaultAgent(),
                model: form.elements.judgeModel.value.trim()
              })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Spec synthesis failed');
            if (data.spec) form.elements.prompt.value = data.spec;
          } catch (err) {
            setReplayFormError(err.message);
          } finally {
            state.synthesizing = false;
            btn.disabled = false;
            btn.textContent = 'Synthesize Blind Spec';
          }
        })();
      }
    });

    document.getElementById('replayform')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      syncModelsFromDom();
      const form = e.currentTarget;
      setReplayFormError('');
      if (!state.inspected) {
        setReplayFormError('Pick a Pull Request or branch first.');
        return;
      }
      const isEdit = Boolean(state.editingId);
      const saveOnly = isEdit && e.submitter?.value === 'save';
      const rerun = isEdit && !saveOnly;
      const saveBtn = document.getElementById('replay-save');
      const submitBtn = document.getElementById('replay-submit');
      if (saveBtn) saveBtn.disabled = true;
      if (submitBtn) submitBtn.disabled = true;
      if (saveOnly && saveBtn) saveBtn.textContent = 'Saving…';
      else if (submitBtn) submitBtn.textContent = isEdit ? 'Saving & Re-running…' : 'Launching…';
      try {
        const arenaMode = form.elements.arenaMode.value;
        const baseAgent = defaultAgent();
        const pickAgent = (val) => (state.advancedHarness ? val || baseAgent : baseAgent);
        const usedIds = new Set();
        const rawVerifyRetries = form.elements.verifyRetries?.value;
        const verifyRetries =
          rawVerifyRetries === '' || rawVerifyRetries == null
            ? 3
            : Math.min(10, Math.max(0, Math.round(Number(rawVerifyRetries))));
        const payload = {
          name: form.elements.name.value.trim() || state.inspected.suggestedName,
          mode: 'replay',
          repo: state.inspected.repo,
          baseRef: state.inspected.baseSha,
          prompt: form.elements.prompt.value.trim(),
          setupCmd: form.elements.setupCmd.value.trim(),
          verifyCmd: form.elements.verifyCmd.value.trim(),
          verifyRetries: Number.isFinite(verifyRetries) ? verifyRetries : 3,
          repeats: isEdit && saveOnly ? state.editingRepeats || 1 : 1,
          concurrency: Math.min(8, Math.max(1, Number(form.elements.concurrency?.value) || 1)),
          timeoutSec: Math.round((Number(form.elements.timeoutMin.value) || 60) * 60),
          source: {
            kind: state.inspected.kind,
            provider: state.inspected.provider,
            prId: state.inspected.pr?.id || '',
            prUrl: state.inspected.pr?.url || '',
            prTitle: state.inspected.pr?.title || '',
            sourceBranch: state.inspected.sourceBranch,
            targetBranch: state.inspected.targetBranch,
            targetSha: state.inspected.targetSha,
            changedFiles: state.inspected.changedFiles,
            testFiles: state.inspected.testFiles,
            deletedTestFiles: state.inspected.deletedTestFiles,
            diffFiles: state.inspected.diffFiles,
            diffAdded: state.inspected.diffAdded,
            diffDeleted: state.inspected.diffDeleted,
            diffPatch: state.inspected.diffPatch,
            prTests: form.elements.prTests.value || 'off',
            includeOriginal: form.elements.includeOriginal.checked,
            verifyOriginal: form.elements.verifyOriginal.checked
          },
          variants: state.models.map((m, idx) => {
            const agent = pickAgent(m.agent);
            let id = m.id || `m-${idx + 1}`;
            while (usedIds.has(id)) id = `m-${idx + 1}-${usedIds.size + 1}`;
            usedIds.add(id);
            return {
              id,
              label: `${agent}${m.model ? ` · ${m.model}` : ''}${m.effort !== 'default' ? ` · ${m.effort}` : ''}${m.rtk !== 'off' ? ` · rtk:${m.rtk}` : ''}${m.graphify === 'on' ? ' · graphify' : ''}`,
              isBaseline: idx === 0 && !form.elements.includeOriginal.checked,
              agent,
              model: m.model,
              effort: m.effort,
              rtk: m.rtk,
              graphify: m.graphify || 'off',
              instructions: 'project',
              mcp: 'off'
            };
          }),
          arena: {
            enabled: arenaMode !== 'off',
            mode: arenaMode === 'quick' ? 'quick' : 'battle',
            runOnPartialPass: Boolean(form.elements.arenaRunOnPartialPass?.checked),
            reviewer1: {
              agent: pickAgent(form.elements.r1Agent.value),
              model: form.elements.r1Model.value.trim()
            },
            reviewer2: {
              agent: pickAgent(form.elements.r2Agent.value),
              model: form.elements.r2Model.value.trim()
            },
            judge: {
              agent: pickAgent(form.elements.judgeAgent.value),
              model: form.elements.judgeModel.value.trim()
            }
          }
        };

        const url = isEdit
          ? `/api/experiments/${encodeURIComponent(state.editingId)}`
          : '/api/experiments';
        const res = await fetch(url, {
          method: isEdit ? 'PUT' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(isEdit ? { ...payload, rerun } : payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        dlg.close();
        onExperimentCreated(data.experiment);
      } catch (err) {
        setReplayFormError(err.message);
      } finally {
        syncModalModeUi();
      }
    });
  }

  bindEvents();
  return { open };
}

export function isNearBottom(el, threshold = 60) {
  return Boolean(el) && el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

export function resolveActivityScroll({ prevList, sameList, isLive, threshold = 60 }) {
  if (sameList && prevList) {
    return isLive && isNearBottom(prevList, threshold)
      ? { stickToBottom: true, scrollTop: null }
      : { stickToBottom: false, scrollTop: prevList.scrollTop };
  }
  return { stickToBottom: Boolean(isLive), scrollTop: null };
}

export function shouldRefreshRunDrawer({
  wasRendered,
  wasLive,
  isLive,
  hasLiveSnap,
  cached,
  summaryRun
}) {
  if (!wasRendered) return 'render';
  if (isLive) return !wasLive || !hasLiveSnap ? 'render' : 'none';
  if (!cached) return 'reload';
  if (wasLive) return 'render';
  if (
    summaryRun &&
    (cached.status !== summaryRun.status ||
      (cached.finished_at ?? null) !== (summaryRun.finished_at ?? null) ||
      (cached.judge_json ?? null) !== (summaryRun.judge_json ?? null) ||
      (cached.human_score ?? null) !== (summaryRun.human_score ?? null) ||
      (cached.human_notes ?? '') !== (summaryRun.human_notes ?? ''))
  ) {
    return 'reload';
  }
  return 'none';
}
