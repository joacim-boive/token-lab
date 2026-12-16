import {
  analyzeRunTrace,
  assessArenaEligibility,
  attributePromptCosts,
  buildTimeSeries,
  buildVerifyScriptOptions,
  calcTokPerSec,
  collectExperimentModels,
  collectProjectOptions,
  compareNullable,
  compareText,
  computeBranchCosts,
  computeBranchTotalForSession,
  computeBreakdowns,
  computeExperimentHighscores,
  computeExperimentSummary,
  computeHeatmaps,
  computeInsights,
  computeKpis,
  computeManualCohorts,
  computeRecentFeed,
  computeSessionXray,
  downsample,
  experimentModels,
  filterExperiments,
  filterExperimentsByProject,
  localDateKey,
  median,
  modelOf,
  modelsForAgent,
  projectName,
  readSelections,
  readTableSorts,
  rectsIntersect,
  runPassed,
  sameProjectPath,
  selectData,
  selectExperimentRange,
  sessionDrawerSignature,
  stripTrailingSlashes,
  toggleTableSort,
  VALID_TABS,
  writeSelections,
  writeTableSorts
} from './analytics.js';
import { createCombo, initCombo, setComboOptions, setComboValue, syncCombo } from './combo.js';

import {
  buildStandaloneReportHtml,
  buildVariantColorMap,
  createReplayWizardController,
  formatArenaConfigSummary,
  isNearBottom,
  renderArenaSection,
  renderExperimentScatter,
  renderReplaySourceBar,
  resolveActivityScroll,
  resolveArenaConfig,
  shouldRefreshRunDrawer
} from './experiments.js';

const $ = (id) => document.getElementById(id);

const fmt = (x) => Math.round(x || 0).toLocaleString();
const compact = (x) =>
  Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumFractionDigits: 2
  }).format(x || 0);
const usd = (x) => {
  if (!x || x < 0.005) return '$0.00';
  if (x < 1) return '$' + x.toFixed(2);
  if (x < 100) return '$' + x.toFixed(2);
  return '$' + Math.round(x).toLocaleString();
};
const fmtCredits = (x) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  if (x === 0) return '0';
  if (x < 10) return x.toFixed(2);
  if (x < 1000) return x.toFixed(1);
  return Math.round(x).toLocaleString();
};
const esc = (x) =>
  String(x ?? '').replace(
    /[&<>"']/g,
    (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]
  );
const fmtDate = (t) =>
  new Date(t).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
const fmtTime = (t) =>
  new Date(t).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit'
  });
const fmtDur = (ms) => {
  if (!ms || ms < 1000) return '<1s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};
const fmtSpeed = (tps) =>
  tps == null || !Number.isFinite(tps) || tps <= 0
    ? '—'
    : `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} tok/s`;
const liveAgentElapsedMs = (live, now = Date.now(), fallbackStartedAt = null) => {
  if (live) {
    if (live.phase && live.phase !== 'agent' && live.phase !== 'setup') {
      if (Number.isFinite(live.agentElapsedMs) && live.agentElapsedMs > 0) {
        return live.agentElapsedMs;
      }
    }
    if (live.startedAt) return Math.max(0, now - live.startedAt);
    if (Number.isFinite(live.elapsedMs)) return live.elapsedMs;
  }
  return fallbackStartedAt ? Math.max(0, now - fallbackStartedAt) : null;
};
const vscodeUrl = (p) => {
  if (!p || p === 'unknown') return null;
  const norm = String(p).replace(/\\/g, '/');
  const prefixed = norm.startsWith('/') ? norm : '/' + norm;
  return (
    'vscode://file' +
    prefixed
      .split('/')
      .map((seg) => (/^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/')
  );
};
const shortRel = (filePath, proj) => {
  if (!filePath) return '';
  if (proj && proj !== 'unknown') {
    const base = stripTrailingSlashes(proj);
    if (filePath.startsWith(base + '/') || filePath.startsWith(base + '\\'))
      return filePath.slice(base.length + 1);
  }
  const parts = filePath.split(/[\\/]/);
  return parts.length > 2 ? parts.slice(-2).join('/') : filePath;
};

const SERIES = [
  ['Uncached input', 'var(--blue)', (s) => s.uncached],
  ['Cached input', 'var(--cached)', (s) => s.cached],
  ['Visible output', 'var(--accent)', (s) => s.visibleOutput],
  ['Reasoning', 'var(--purple)', (s) => s.reasoning]
];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let state = { sessions: [], scan: {}, version: 0 };
let expState = { experiments: [], activeId: null, capabilities: null };
let experimentsLoaded = false;
const ui = {
  tab: 'overview',
  breakdownTab: 'models',
  heatmapTab: 'calendar',
  showAllInsights: false,
  customDay: null,
  drawerSessionId: null,
  drawerRunId: null,
  expandedPromptImages: new Set(),
  runDrawerTab: 'activity',
  runActivityFilter: 'all',
  xrayMode: 'turn',
  sessionSearch: '',
  branchSearch: '',
  hideDefaultBranches: false,
  selectedExpId: null,
  selectedExpIds: new Set(),
  expAnchorId: null,
  bulkDeletingExps: false,
  expSearch: '',
  expModels: new Set(),
  expMatchMode: 'all',
  hsSearch: '',
  hsGroupBy: 'model',
  hsMode: 'all',
  hsAgent: '',
  hsMinRuns: 1,
  hsScoredOnly: false,
  sorts: readTableSorts(null),
  expLiveRuns: new Map(),
  expArenaProgress: null,
  manualCrossModel: false,
  judgingExpId: null,
  runningArenaExpId: null,
  arenaBlindMode: false,
  arenaSubTab: 'debate',
  arenaDrafts: {},
  detailsOpen: new Map(),
  arenaError: null,
  compareLeftRunId: null,
  compareRightRunId: null
};

let editing = null;
let hudStore = new Map();
let hudSeq = 0;
let previewCache = new Map();
let lastSessionPreview = new Map();
let runDetailCache = new Map();
let liveRunSnapshots = new Map();
let liveDiffRefreshTimer = null;
let liveElapsedTicker = null;
let draftVariants = [];
let expAdvancedHarness = false;
let editingExpId = null;
let seenEvents = new Set();
let freshEvents = new Set();
let initializedEvents = false;
let prevKpiNums = {};
let sse = null;
let sseLiveParam = null;
let sseConnected = false;
let serverBootId = null;
let lastLiveMinute = 0;

const isLivePeriod = () => $('period').value === 'live1h' || $('period').value === 'today';
const isLiveView = () => isLivePeriod() && !ui.customDay;

function registerHud(payload, prefix = 'h') {
  const id = prefix + ++hudSeq;
  hudStore.set(id, payload);
  return id;
}

function clearHudPrefix(prefix) {
  for (const k of hudStore.keys()) {
    if (k.startsWith(prefix)) hudStore.delete(k);
  }
}

const PERIOD_OPTIONS = [
  ['live1h', 'Live (1h)'],
  ['today', 'Today (live)'],
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
  ['0', 'All time']
];

const STRATEGY_PRESETS = [
  'Baseline',
  'Brief',
  'Caveman',
  'Ultracave',
  'Graphify',
  'Graphify + Brief',
  'Graphify + Caveman'
];

const OUTCOME_OPTIONS = [
  ['unknown', 'Not assessed'],
  ['pass', 'Passed'],
  ['fail', 'Failed']
];

const AGENT_OPTIONS = ['copilot', 'claude', 'codex', 'freehand'];

const FILTER_IDS = ['period', 'provider', 'project', 'branch', 'model'];
const TAB_FILTERS = {
  experiments: new Set(['project']),
  highscores: new Set(['project'])
};

function visibleFilterIds(tab = ui.tab) {
  return TAB_FILTERS[tab] || null;
}

function syncFilterVisibility() {
  const allowed = visibleFilterIds();
  for (const id of FILTER_IDS) {
    const field = $(id)?.closest('.filter-field');
    if (field) field.hidden = Boolean(allowed && !allowed.has(id));
  }
}

function getStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function persistSelections() {
  writeSelections(getStorage(), {
    tab: ui.tab,
    ...currentFilters()
  });
}

function persistTableSorts() {
  writeTableSorts(getStorage(), ui.sorts);
}

function sortTh(table, key, label, { num = true, title = '' } = {}) {
  const cur = ui.sorts[table];
  const active = cur?.key === key;
  const arrow = active ? (cur.dir === -1 ? ' ↓' : ' ↑') : '';
  const ariaSort = active ? (cur.dir === 1 ? 'ascending' : 'descending') : 'none';
  return `<th class="${num ? 'num ' : ''}sortable ${active ? 'sorted' : ''}" data-tsort="${table}" data-tkey="${key}" aria-sort="${ariaSort}"${title ? ` title="${esc(title)}"` : ''}>${label}${arrow}</th>`;
}

function setTab(tab, { persist = true } = {}) {
  ui.tab = VALID_TABS.has(tab) ? tab : 'overview';
  document
    .querySelectorAll('[data-tab]')
    .forEach((x) => x.classList.toggle('active', x.dataset.tab === ui.tab));
  syncFilterVisibility();
  if (persist) persistSelections();
}

const savedSelections = readSelections(getStorage());
ui.sorts = readTableSorts(getStorage());
setTab(savedSelections.tab, { persist: false });
ui.customDay = savedSelections.customDay;

const onFilterChange = (id) => () => {
  if (id === 'period') ui.customDay = null;
  persistSelections();
  connectStream();
  render();
};

initCombo('period', {
  options: PERIOD_OPTIONS,
  value: savedSelections.period,
  onChange: onFilterChange('period')
});
initCombo('provider', {
  allLabel: 'All providers',
  value: savedSelections.provider,
  highlightWhenSet: true,
  onChange: onFilterChange('provider')
});
initCombo('project', {
  allLabel: 'All projects',
  value: savedSelections.project,
  options: savedSelections.project
    ? [
        {
          value: savedSelections.project,
          label: projectName(savedSelections.project),
          sub:
            savedSelections.project !== projectName(savedSelections.project)
              ? savedSelections.project
              : ''
        }
      ]
    : [],
  searchable: true,
  highlightWhenSet: true,
  onChange: onFilterChange('project')
});
initCombo('branch', {
  allLabel: 'All branches',
  value: savedSelections.branch,
  searchable: true,
  highlightWhenSet: true,
  onChange: onFilterChange('branch')
});
initCombo('model', {
  allLabel: 'All models',
  value: savedSelections.model,
  searchable: true,
  highlightWhenSet: true,
  onChange: onFilterChange('model')
});

initCombo('tag-strategy-combo', {
  options: STRATEGY_PRESETS,
  searchable: true,
  allowCustom: true,
  emptyLabel: 'None',
  placeholder: 'e.g. Graphify + Brief'
});
initCombo('tag-outcome-combo', {
  options: OUTCOME_OPTIONS,
  value: 'unknown'
});
initCombo('exp-repo-combo', {
  options: [],
  searchable: true,
  allowCustom: true,
  placeholder: '/path/to/local/git/repo'
});
initCombo('exp-verify-combo', {
  options: [],
  searchable: true,
  allowCustom: true,
  emptyLabel: 'None (skip verification)',
  placeholder: 'Select package.json script or type custom…',
  highlightWhenSet: true
});
initCombo('exp-judge-agent-combo', {
  options: AGENT_OPTIONS,
  value: 'copilot'
});
initCombo('exp-judge-model-combo', {
  options: [],
  searchable: true,
  allowCustom: true,
  emptyLabel: 'Default (auto)',
  placeholder: 'e.g. claude-sonnet-4-6'
});

function knownModelList(agent = defaultAgent()) {
  return modelsForAgent(agent, state.sessions, expState.capabilities);
}

function opts(id, items, clearInvalid = true) {
  const mapped =
    id === 'project'
      ? items.map((x) => ({
          value: x,
          label: projectName(x),
          sub: x && x !== projectName(x) ? x : ''
        }))
      : items;
  setComboOptions(id, mapped, { clearInvalid });
}

function updateStatusText(scan) {
  const s = scan || state.scan || {};
  $('status').textContent = s.error
    ? `Import error: ${s.error}`
    : s.scanning
      ? 'Importing…'
      : `${s.files ?? 0} logs · ${s.last ? new Date(s.last).toLocaleTimeString() : 'waiting'}`;
}

function updateLivePill(flash = false) {
  const pill = $('live-pill');
  const txt = $('live-text');
  const live = isLiveView();
  pill.classList.toggle('connected', sseConnected);
  pill.classList.toggle('live', sseConnected && live);
  txt.textContent = sseConnected
    ? live
      ? 'LIVE · SSE'
      : 'SYNC · SSE'
    : live
      ? 'LIVE · POLL'
      : 'POLL';
  if (flash) {
    pill.classList.remove('pulse');
    void pill.offsetWidth;
    pill.classList.add('pulse');
  }
}

function currentFilters() {
  return {
    period: $('period').value,
    provider: $('provider').value,
    project: $('project').value,
    branch: $('branch').value,
    model: $('model').value,
    customDay: ui.customDay
  };
}

function renderChips() {
  const f = currentFilters();
  const allowed = visibleFilterIds();
  const show = (id) => !allowed || allowed.has(id);
  const chips = [];
  if (show('period') && f.customDay) chips.push({ key: 'customDay', label: `Day: ${f.customDay}` });
  if (show('provider') && f.provider)
    chips.push({ key: 'provider', label: `Provider: ${f.provider}` });
  if (show('project') && f.project)
    chips.push({ key: 'project', label: `Project: ${projectName(f.project)}` });
  if (show('branch') && f.branch) chips.push({ key: 'branch', label: `Branch: ${f.branch}` });
  if (show('model') && f.model) chips.push({ key: 'model', label: `Model: ${f.model}` });

  const host = $('active-chips');
  if (!chips.length) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  host.hidden = false;
  host.innerHTML =
    chips
      .map(
        (c) =>
          `<button type="button" class="chip" data-clear="${c.key}">${esc(c.label)} <span class="x">×</span></button>`
      )
      .join('') +
    (chips.length > 1
      ? '<button type="button" class="chip clear" data-clear="all">Clear all</button>'
      : '');
}

function sparklineSvg(values, color, idPrefix) {
  const pts = downsample(values.length ? values : [0, 0], 28);
  const W = 96,
    H = 30,
    pad = 2;
  const max = Math.max(1e-9, ...pts);
  const min = Math.min(0, ...pts);
  const span = Math.max(1e-9, max - min);
  const n = pts.length;
  const coords = pts.map((v, i) => {
    const x = n === 1 ? W : (i / (n - 1)) * W;
    const y = pad + (H - pad * 2) * (1 - (v - min) / span);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  const line = coords.map(([x, y]) => `${x},${y}`).join(' ');
  const area = `0,${H} ${line} ${W},${H}`;
  const last = coords.at(-1);
  return `<svg class="sparkline" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <defs><linearGradient id="sg-${idPrefix}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.35"/><stop offset="100%" stop-color="${color}" stop-opacity="0.0"/></linearGradient></defs>
    <polygon points="${area}" fill="url(#sg-${idPrefix})"/>
    <polyline points="${line}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="2.2" fill="${color}"/>
  </svg>`;
}

function rowSparkSvg(events) {
  const vals = downsample(
    (events || []).map((e) => (e.input || 0) + (e.output || 0)),
    18
  );
  if (!vals.length) return '';
  const W = 74,
    H = 20;
  const max = Math.max(1, ...vals);
  const bw = Math.max(2, (W - (vals.length - 1) * 1.5) / vals.length);
  const bars = vals
    .map((v, i) => {
      const h = Math.max(2, (v / max) * (H - 2));
      const x = i * (bw + 1.5);
      return `<rect x="${x.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="var(--accent)" fill-opacity="${(0.35 + 0.65 * (v / max)).toFixed(2)}"/>`;
    })
    .join('');
  return `<svg class="row-spark" viewBox="0 0 ${W} ${H}" aria-hidden="true">${bars}</svg>`;
}

function deltaBadge(val, { suffix = '%', goodWhenDown = false, neutral = false, title = '' } = {}) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '';
  const rounded = Math.abs(val) < 0.05 ? 0 : val;
  const arrow = rounded > 0 ? '▲' : rounded < 0 ? '▼' : '·';
  const sign = rounded > 0 ? '+' : '';
  let cls = 'flat';
  if (!neutral && rounded !== 0) {
    cls = (goodWhenDown ? rounded < 0 : rounded > 0) ? 'good' : 'bad';
  }
  return `<span class="delta ${cls}" title="${esc(title)}">${arrow} ${sign}${rounded.toFixed(1)}${suffix}</span>`;
}

function kpiCard({
  id,
  label,
  valueText,
  rawVal,
  formatKind,
  deltaHtml,
  sparkHtml,
  footLeft,
  footRight,
  revealDelay
}) {
  return `<div class="metric ${revealDelay !== null ? 'reveal' : ''}" ${revealDelay !== null ? `style="animation-delay:${revealDelay}ms"` : ''}>
    <div class="metric-head">
      <span class="metric-label">${esc(label)}</span>
      ${deltaHtml}
    </div>
    <div class="metric-mid">
      <div class="value" data-kpi="${esc(id)}" data-raw="${Number.isFinite(rawVal) ? rawVal : ''}" data-fmt="${esc(formatKind)}">${esc(valueText)}</div>
      ${sparkHtml}
    </div>
    <div class="metric-foot"><span>${footLeft}</span><span>${footRight}</span></div>
  </div>`;
}

function animateKpis() {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const nodes = document.querySelectorAll('[data-kpi]');
  const nextVals = {};
  nodes.forEach((el) => {
    const key = el.dataset.kpi;
    if (el.dataset.raw === '') return;
    const to = Number(el.dataset.raw);
    const kind = el.dataset.fmt;
    if (!Number.isFinite(to)) return;
    nextVals[key] = to;
    const from = prevKpiNums[key];
    if (reduced || from === undefined || !Number.isFinite(from) || Math.abs(to - from) < 1e-6)
      return;
    const start = performance.now();
    const dur = 360;
    const formatVal = (v) =>
      kind === 'pct' ? `${v.toFixed(1)}%` : kind === 'int' ? fmt(v) : compact(v);
    const step = (now) => {
      const p = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = formatVal(from + (to - from) * eased);
      if (p < 1) requestAnimationFrame(step);
      else el.textContent = formatVal(to);
    };
    requestAnimationFrame(step);
  });
  prevKpiNums = nextVals;
}

function renderTimeSeriesChart(buckets, intraday, slotMins = 15) {
  if (!buckets.length || buckets.every((b) => b.stats.total === 0)) {
    return '<div class="empty">No matching token events in this period. Pick a wider period or clear filters.</div>';
  }
  const max = Math.max(1, ...buckets.map((b) => b.stats.total));
  const firstLabel = buckets[0].label;
  const midLabel = buckets.length >= 3 ? buckets[Math.floor(buckets.length / 2)].label : '';
  const lastLabel = buckets.length >= 2 ? buckets.at(-1).label : '';
  const axisRow = `<div class="axis-row"><span>${esc(firstLabel)}</span><span>${esc(midLabel)}</span><span>${esc(lastLabel)}</span></div>`;

  if (intraday) {
    const W = 680,
      H = 172,
      padT = 12,
      padB = 4,
      plotH = H - padT - padB;
    const n = buckets.length;
    const xs = buckets.map((_, i) => (n === 1 ? W / 2 : Number(((i / (n - 1)) * W).toFixed(2))));
    const ys = (v) => Number((padT + plotH * (1 - v / max)).toFixed(2));
    let base = buckets.map(() => 0);
    const layers = [];

    for (const [, color, fn] of SERIES) {
      const vals = buckets.map((b) => fn(b.stats));
      const top = vals.map((v, i) => base[i] + v);
      if (vals.some((v) => v > 0)) {
        if (n === 1) {
          const y0 = ys(base[0]),
            y1 = ys(top[0]);
          layers.push(
            `<rect x="0" y="${y1}" width="${W}" height="${Math.max(1, y0 - y1)}" fill="${color}" fill-opacity="0.3"/><line x1="0" x2="${W}" y1="${y1}" y2="${y1}" stroke="${color}" stroke-width="1.8" vector-effect="non-scaling-stroke"/>`
          );
        } else {
          const topPts = top.map((v, i) => `${xs[i]},${ys(v)}`).join(' ');
          const botPts = base
            .map((v, i) => `${xs[i]},${ys(v)}`)
            .toReversed()
            .join(' ');
          layers.push(
            `<polygon points="${topPts} ${botPts}" fill="${color}" fill-opacity="0.26"/><polyline points="${topPts}" fill="none" stroke="${color}" stroke-width="1.75" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>`
          );
        }
      }
      base = top;
    }

    const grid = [0.25, 0.5, 0.75, 1]
      .map(
        (f) =>
          `<line x1="0" x2="${W}" y1="${ys(max * f)}" y2="${ys(max * f)}" stroke="var(--border)" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"/>`
      )
      .join('');

    const slices = buckets
      .map((b, i) => {
        const xi = xs[i];
        const x0 = i === 0 ? 0 : (xs[i - 1] + xi) / 2;
        const x1 = i === n - 1 ? W : (xi + xs[i + 1]) / 2;
        const hid = registerHud({
          title: `${b.label} (${slotMins}m slot)`,
          stats: b.stats,
          foot: `${b.count} events · est. ${usd(b.stats.cost)}`
        });
        return `<g class="slice" data-hud="${hid}"><line class="guide" x1="${xi}" x2="${xi}" y1="${padT}" y2="${H - padB}" vector-effect="non-scaling-stroke"/><rect class="hit" x="${x0.toFixed(2)}" y="0" width="${Math.max(1, x1 - x0).toFixed(2)}" height="${H}"/></g>`;
      })
      .join('');

    return `<div class="linechart"><span class="axis-max">${esc(compact(max))}</span><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Intraday token consumption chart">${grid}${layers.join('')}${slices}</svg></div>
      ${axisRow}`;
  }

  const bars = buckets
    .map((b) => {
      const s = b.stats;
      const hPct = s.total ? Math.max(2, (s.total / max) * 100) : 0;
      const hid = registerHud({
        title: b.label,
        stats: s,
        foot: s.total ? `${b.count} events · est. ${usd(s.cost)} · click to zoom` : 'No activity'
      });
      const segs = SERIES.map(
        ([, c, fn]) =>
          `<div style="height:${s.total ? (fn(s) / s.total) * 100 : 0}%;background:${c}"></div>`
      ).join('');
      return `<div class="day ${ui.customDay === b.key ? 'selected' : ''}" data-hud="${hid}" ${s.total ? `data-day="${esc(b.key)}"` : ''}><div class="stack" style="height:${hPct}%">${segs}</div></div>`;
    })
    .join('');

  return `<div class="bars">${bars}</div>
    ${axisRow}`;
}

function renderConsumersPanel(breakdowns, filters) {
  const hasQuotas = breakdowns.quotas.length > 0;
  const hasBranches = (breakdowns.branches || []).length > 0;
  if (ui.breakdownTab === 'quotas' && !hasQuotas) ui.breakdownTab = 'models';
  if (ui.breakdownTab === 'branches' && !hasBranches) ui.breakdownTab = 'models';

  const tabs = [
    ['models', 'Models'],
    ['projects', 'Projects'],
    ...(hasBranches ? [['branches', 'Branches']] : []),
    ['providers', 'Providers'],
    ...(hasQuotas ? [['quotas', 'Quotas']] : [])
  ];

  let body = '';
  if (ui.breakdownTab === 'quotas') {
    body =
      breakdowns.quotas
        .map(
          (q) => `<div class="group">
      <div class="row"><strong>${q.minutes === 300 ? '5-hour' : q.minutes === 10080 ? 'Weekly' : q.minutes ? esc(q.minutes) + ' min' : esc(q.slot)} · ${esc(q.limit)}</strong><span class="mono">${q.percent.toFixed(1)}%</span></div>
      <div class="track"><div class="fill" style="width:${Math.max(0, Math.min(100, q.percent))}%"></div></div>
      <div class="muted">Observed ${fmtDate(q.time)}${q.reset ? ' · reset ' + fmtDate(q.reset * 1000) : ''}</div>
    </div>`
        )
        .join('') || '<div class="empty">No provider quota records found.</div>';
  } else {
    const list = breakdowns[ui.breakdownTab] || [];
    const isBranchTab = ui.breakdownTab === 'branches';
    const filterKey =
      ui.breakdownTab === 'models'
        ? 'model'
        : ui.breakdownTab === 'projects'
          ? 'project'
          : isBranchTab
            ? 'branch'
            : 'provider';
    const activeVal = filters[filterKey];
    const maxItem = Math.max(1e-9, ...list.map((x) => (isBranchTab ? x.cost : x.total)));

    body = list.length
      ? `<div class="consumers ${activeVal ? 'has-filter' : ''}">${list
          .map((item) => {
            const isActive =
              !item.isOther &&
              (isBranchTab
                ? filters.branch === item.branch &&
                  (!filters.project || filters.project === item.project)
                : activeVal === item.key);
            const barWidth = Math.max(2, ((isBranchTab ? item.cost : item.total) / maxItem) * 100);
            const hid = registerHud({
              title: isBranchTab && item.subtitle ? `${item.label} (${item.subtitle})` : item.label,
              stats: item,
              foot: `${item.sessions} sessions · ${item.share.toFixed(1)}% share · est. ${usd(item.cost)}${item.cacheRate !== null ? ` · saved ${usd(item.cacheSaved)}` : ''}${item.isOther ? '' : ' · click to filter'}`
            });
            const segs = SERIES.map(
              ([, c, fn]) =>
                `<div class="bar-seg" style="width:${item.total ? (fn(item) / item.total) * 100 : 0}%;background:${c}"></div>`
            ).join('');
            const filterAttrs = item.isOther
              ? 'disabled'
              : isBranchTab
                ? `data-filter-branch="${esc(item.branch)}" data-filter-proj="${esc(item.project)}"`
                : `data-filter-type="${filterKey}" data-filter-val="${esc(item.key)}"`;
            return `<button type="button" class="consumer-row ${item.isOther ? '' : 'clickable'} ${isActive ? 'active' : ''}" data-hud="${hid}" ${filterAttrs} title="${esc(item.subtitle ? `${item.label} · ${item.subtitle}` : item.label)}">
            <div class="consumer-top">
              <span class="consumer-name">${esc(item.label)}${isBranchTab && item.subtitle ? `<span class="branch-sub">${esc(item.subtitle)}</span>` : ''}</span>
              <span class="consumer-vals">${isBranchTab ? `<span class="cost-strong">${esc(usd(item.cost))}</span><span class="tok">${esc(compact(item.total))}</span><span class="cost">${item.sessions}s</span>` : `<span class="tok">${esc(compact(item.total))}</span><span class="share">${item.share.toFixed(1)}%</span><span class="cost">${esc(usd(item.cost))}</span>`}</span>
            </div>
            <div class="bar-track"><div style="display:flex;width:${barWidth}%;height:100%">${segs}</div></div>
          </button>`;
          })
          .join('')}</div>`
      : '<div class="empty">No matching usage to break down.</div>';
  }

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>Top consumers</h2>
        <div class="panel-sub">${ui.breakdownTab === 'quotas' ? 'Latest provider snapshots' : ui.breakdownTab === 'branches' ? 'Ranked by est. feature cost · click to filter' : 'Click any bar to cross-filter dashboard'}</div>
      </div>
      <div class="seg">${tabs.map(([k, l]) => `<button type="button" class="${ui.breakdownTab === k ? 'active' : ''}" data-bd-tab="${k}">${l}</button>`).join('')}</div>
    </div>
    ${body}
  </div>`;
}

function renderHeatmapPanel(heatmap) {
  const todayKey = localDateKey(Date.now());
  const metaParts = [];
  if (ui.heatmapTab === 'calendar') {
    metaParts.push(`<span>Active: <strong>${heatmap.activeDays}d</strong></span>`);
    metaParts.push(`<span>Longest streak: <strong>${heatmap.longestStreak}d</strong></span>`);
    if (heatmap.peakDay)
      metaParts.push(
        `<span>Peak day: <strong>${esc(heatmap.peakDay.date)}</strong> (${esc(compact(heatmap.peakDay.stats.total))})</span>`
      );
  } else if (heatmap.peakSlot) {
    const ps = heatmap.peakSlot;
    metaParts.push(
      `<span>Peak hour: <strong>${WEEKDAYS[ps.weekday]} ${String(ps.hour).padStart(2, '0')}:00</strong> (${esc(compact(ps.stats.total))})</span>`
    );
  }

  let body = '';
  if (ui.heatmapTab === 'calendar') {
    const monthLabels = [];
    let lastMonth = -1;
    for (let w = 0; w < heatmap.weeks; w++) {
      const cell = heatmap.calendar[w * 7];
      if (cell && cell.month !== lastMonth) {
        monthLabels.push(`<span>${MONTHS[cell.month]}</span>`);
        lastMonth = cell.month;
      } else {
        monthLabels.push('<span></span>');
      }
    }
    const cells = heatmap.calendar
      .map((c) => {
        const hid = c.future
          ? ''
          : registerHud({
              title: c.date,
              stats: c.stats,
              foot: c.stats.total
                ? `${c.stats.count} events · est. ${usd(c.stats.cost)} · click to zoom day`
                : 'No activity'
            });
        const cls = [
          'hm-cell',
          c.stats.total ? 'clickable' : '',
          ui.customDay === c.date ? 'selected' : '',
          c.date === todayKey ? 'today-cell' : ''
        ]
          .filter(Boolean)
          .join(' ');
        return `<div class="${cls}" data-level="${c.level}" ${hid ? `data-hud="${hid}"` : ''} ${c.stats.total ? `data-day="${c.date}"` : ''}></div>`;
      })
      .join('');

    body = `<div class="cal-wrap" style="--cal-weeks:${heatmap.weeks}">
      <div class="cal-inner">
        <div class="cal-months">${monthLabels.join('')}</div>
        <div class="cal-body">
          <div class="cal-days"><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span><span>Sun</span></div>
          <div class="cal-grid">${cells}</div>
        </div>
      </div>
    </div>`;
  } else {
    const hours = Array.from(
      { length: 24 },
      (_, h) => `<div class="matrix-hr">${h % 2 === 0 ? String(h).padStart(2, '0') : ''}</div>`
    ).join('');
    const rows = heatmap.matrix
      .map((row, wd) => {
        const cells = row
          .map((c) => {
            const hid = registerHud({
              title: `${WEEKDAYS[wd]} ${String(c.hour).padStart(2, '0')}:00–${String(c.hour).padStart(2, '0')}:59`,
              stats: c.stats,
              foot: c.stats.total
                ? `${c.stats.count} events · est. ${usd(c.stats.cost)}`
                : 'No activity'
            });
            return `<div class="hm-cell matrix-cell" data-level="${c.level}" data-hud="${hid}"></div>`;
          })
          .join('');
        return `<div class="matrix-wd">${WEEKDAYS[wd]}</div>${cells}`;
      })
      .join('');
    body = `<div class="matrix-wrap"><div class="matrix-grid"><div></div>${hours}${rows}</div></div>`;
  }

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>Usage rhythm</h2>
        <div class="heatmap-meta">${metaParts.join(' · ') || '<span>No activity yet</span>'}</div>
      </div>
      <div class="seg">
        <button type="button" class="${ui.heatmapTab === 'calendar' ? 'active' : ''}" data-hm-tab="calendar">Calendar (${heatmap.weeks}w)</button>
        <button type="button" class="${ui.heatmapTab === 'matrix' ? 'active' : ''}" data-hm-tab="matrix">Hour × Day (${heatmap.weeks}w)</button>
      </div>
    </div>
    ${body}
    <div class="hm-legend"><span>Less</span><span class="hm-cell" data-level="0"></span><span class="hm-cell" data-level="1"></span><span class="hm-cell" data-level="2"></span><span class="hm-cell" data-level="3"></span><span class="hm-cell" data-level="4"></span><span>More</span></div>
  </div>`;
}

function renderTelemetryBar(kpis, sel) {
  const periodFeed = computeRecentFeed(sel.sessions, 10);
  const usingFallback = !periodFeed.length;
  const feed = usingFallback ? computeRecentFeed(sel.scopedSessions, 10) : periodFeed;
  const liveHot = kpis.live.recentTokens15m > 0;

  const tickerHtml = feed.length
    ? feed
        .map(
          (
            item
          ) => `<button type="button" class="tick ${freshEvents.has(item.eventKey) ? 'fresh' : ''}" data-xray="${esc(item.sessionId)}" title="Open Session X-Ray for ${esc(item.project)}">
        <span class="tick-time">${esc(fmtTime(item.time))}</span>
        <span class="tick-proj">${esc(item.projectName)}</span>
        <span class="tick-model">${esc(item.model)}</span>
        <span class="tick-tok">+${esc(compact(item.total))}</span>
        ${item.cached ? `<span class="tick-cache">${Math.round(item.cacheRate)}% cache</span>` : ''}
      </button>`
        )
        .join('')
    : '<span class="muted">Waiting for session events…</span>';

  return `<section class="telemetry-bar ${liveHot ? 'live-hot' : ''}">
    <div class="telemetry-top">
      <div class="burn-metrics">
        <div class="burn-stat ${liveHot ? 'hot' : ''}"><span>15m burn</span><strong>${liveHot ? esc(compact(kpis.live.burnPerMin15m)) + '/min' : 'idle'}</strong></div>
        <div class="burn-stat"><span>Today</span><strong>${esc(compact(kpis.live.todayTokens))}</strong><span>(${esc(compact(kpis.live.todayPerHour))}/hr)</span></div>
        <div class="burn-stat"><span>Active now</span><strong>${kpis.live.activeSessions.length}</strong></div>
        <div class="burn-stat"><span>Avg turn</span><strong>${esc(compact(kpis.tokPerTurn))}</strong></div>
      </div>
      <span class="muted mono">${usingFallback ? 'Latest turns (scoped history) · click any to X-Ray' : 'Live turn stream · click any to X-Ray'}</span>
    </div>
    <div class="ticker">${tickerHtml}</div>
  </section>`;
}

function strategyTable(sessions) {
  const groups = Map.groupBy(sessions, (s) => s.strategy || 'Untagged');
  const rows = [...groups].map(([name, ss]) => {
    const tot = ss.reduce((n, s) => n + s.visibleStats.total, 0);
    const med = median(ss.map((s) => s.visibleStats.total));
    const cacheInp = ss.reduce((n, s) => n + s.visibleStats.cacheInput, 0);
    const cached = ss.reduce((n, s) => n + s.visibleStats.cached, 0);
    const cost = ss.reduce((n, s) => n + s.visibleStats.cost, 0);
    const creditSessions = ss.filter((s) => s.visibleStats.credits !== null);
    const credits = creditSessions.length
      ? creditSessions.reduce((n, s) => n + s.visibleStats.credits, 0)
      : null;
    return {
      name,
      sessions: ss.length,
      tot,
      med,
      cacheRate: cacheInp ? (cached / cacheInp) * 100 : null,
      credits,
      cost
    };
  });
  const { key, dir } = ui.sorts.strategy;
  const sorted = rows.toSorted((a, b) => {
    let cmp = 0;
    if (key === 'strategy') cmp = compareText(a.name, b.name, dir);
    else if (key === 'sessions') cmp = (a.sessions - b.sessions) * dir;
    else if (key === 'median') cmp = compareNullable(a.med, b.med, dir);
    else if (key === 'cache') cmp = compareNullable(a.cacheRate, b.cacheRate, dir);
    else if (key === 'credits') cmp = compareNullable(a.credits, b.credits, dir);
    else if (key === 'cost') cmp = (a.cost - b.cost) * dir;
    else cmp = (a.tot - b.tot) * dir;
    return cmp || b.tot - a.tot || compareText(a.name, b.name, 1);
  });
  const rowsHtml = sorted
    .map(
      (r) => `<tr>
        <td>${esc(r.name)}</td>
        <td class="num">${r.sessions}</td>
        <td class="num">${fmt(r.tot)}</td>
        <td class="num">${fmt(r.med)}</td>
        <td class="num">${r.cacheRate !== null ? r.cacheRate.toFixed(1) + '%' : '—'}</td>
        <td class="num">${esc(fmtCredits(r.credits))}</td>
        <td class="num">${esc(usd(r.cost))}</td>
      </tr>`
    )
    .join('');
  return `<div class="scroll"><table><thead><tr>
    ${sortTh('strategy', 'strategy', 'Strategy', { num: false })}
    ${sortTh('strategy', 'sessions', 'Sessions')}
    ${sortTh('strategy', 'tokens', 'Tokens')}
    ${sortTh('strategy', 'median', 'Median / session')}
    ${sortTh('strategy', 'cache', 'Cache hit')}
    ${sortTh('strategy', 'credits', 'Credits', { title: 'Copilot plan credits reported by VS Code / Copilot CLI' })}
    ${sortTh('strategy', 'cost', 'Est. API equiv.')}
  </tr></thead><tbody>${rowsHtml || '<tr><td colspan="7">No sessions yet.</td></tr>'}</tbody></table></div>
    <p class="muted">Observational totals only. Use Experiments tab for matched task comparisons.</p>`;
}

function renderInsightCta(a) {
  if (!a) return '';
  if (a.type === 'xray')
    return `<button type="button" class="insight-cta" data-xray="${esc(a.sessionId)}">${esc(a.label)}</button>`;
  if (a.type === 'filter')
    return `<button type="button" class="insight-cta" data-filter-type="${esc(a.key)}" data-filter-val="${esc(a.value)}">${esc(a.label)}</button>`;
  if (a.type === 'tab')
    return `<button type="button" class="insight-cta" data-go-tab="${esc(a.tab)}">${esc(a.label)}</button>`;
  return '';
}

function renderInsightsPanel(insights) {
  if (!insights.length) return '';
  const shown = ui.showAllInsights ? insights : insights.slice(0, 4);
  const toggleBtn =
    insights.length > 4
      ? `<button type="button" class="ghost sm" data-toggle-insights>${ui.showAllInsights ? 'Show top 4' : `Show all (${insights.length})`}</button>`
      : '';

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>Recommendations</h2>
        <div class="panel-sub">Data-driven tips from your active filter slice · local rules, zero LLM calls</div>
      </div>
      ${toggleBtn}
    </div>
    <div class="insights-grid">${shown
      .map(
        (item) => `<article class="insight-card ${esc(item.severity)}">
      <div>
        <div class="insight-top">
          <span class="insight-tag">${esc(item.tag)}</span>
          <span class="insight-metric">${esc(item.metric)}</span>
        </div>
        <div class="insight-title" style="margin-top:6px">${esc(item.title)}</div>
        <div class="insight-detail" style="margin-top:4px">${esc(item.detail)}</div>
      </div>
      ${item.action ? `<div class="insight-foot">${renderInsightCta(item.action)}</div>` : ''}
    </article>`
      )
      .join('')}</div>
  </div>`;
}

function overviewView(sel, filters, reveal) {
  const now = Date.now();
  lastLiveMinute = Math.floor(now / 60000);
  const kpis = computeKpis(sel, state.sessions, now);
  const buckets = buildTimeSeries(sel.events, sel.bounds, now);
  const breakdowns = computeBreakdowns(sel.sessions, state.sessions, 8, filters, now);
  const insights = computeInsights(sel, kpis, breakdowns, filters);
  const heatmap = computeHeatmaps(sel.scopedEvents, now, 52);

  const cmp = kpis.compareLabel || '';
  const kpiHtml = `<div class="grid">
    ${kpiCard({
      id: 'total',
      label: 'Total tokens',
      valueText: compact(kpis.curr.total),
      rawVal: kpis.curr.total,
      formatKind: 'compact',
      deltaHtml: deltaBadge(kpis.deltas.totalPct, {
        neutral: true,
        title: cmp
      }),
      sparkHtml: sparklineSvg(kpis.sparklines.total, 'var(--accent)', 'tot'),
      footLeft:
        kpis.curr.credits !== null
          ? `<strong>${esc(fmtCredits(kpis.curr.credits))} cr</strong> · ${esc(usd(kpis.curr.cost))}`
          : `<strong>${esc(usd(kpis.curr.cost))}</strong> est. API equiv.`,
      footRight: esc(fmt(kpis.curr.total)),
      revealDelay: reveal ? 0 : null
    })}
    ${kpiCard({
      id: 'cache',
      label: 'Cache hit rate',
      valueText: kpis.curr.cacheRate !== null ? `${kpis.curr.cacheRate.toFixed(1)}%` : '—',
      rawVal: kpis.curr.cacheRate,
      formatKind: 'pct',
      deltaHtml: deltaBadge(kpis.deltas.cachePp, { suffix: 'pp', title: cmp }),
      sparkHtml:
        kpis.curr.cacheRate !== null
          ? sparklineSvg(kpis.sparklines.cache, 'var(--blue)', 'cache')
          : '',
      footLeft:
        kpis.curr.cacheRate !== null
          ? `<strong>${esc(usd(kpis.curr.cacheSaved))}</strong> saved`
          : 'Not reported by provider',
      footRight:
        kpis.curr.cacheRate !== null
          ? `${esc(compact(kpis.curr.cached))} cached${kpis.curr.cacheInput < kpis.curr.input ? ' (reported)' : ''}`
          : '',
      revealDelay: reveal ? 40 : null
    })}
    ${kpiCard({
      id: 'output',
      label: 'Output & reasoning',
      valueText: compact(kpis.curr.output),
      rawVal: kpis.curr.output,
      formatKind: 'compact',
      deltaHtml: deltaBadge(kpis.deltas.outputPct, {
        neutral: true,
        title: cmp
      }),
      sparkHtml: sparklineSvg(kpis.sparklines.output, 'var(--purple)', 'out'),
      footLeft: `<strong>${kpis.curr.reasoningRate.toFixed(1)}%</strong> reasoning`,
      footRight: kpis.outInRatio ? `${kpis.outInRatio.toFixed(0)}:1 in/out` : '—',
      revealDelay: reveal ? 80 : null
    })}
    ${kpiCard({
      id: 'pace',
      label: 'Tokens / turn',
      valueText: kpis.turns ? compact(kpis.tokPerTurn) : '—',
      rawVal: kpis.tokPerTurn,
      formatKind: 'compact',
      deltaHtml: deltaBadge(kpis.deltas.tokPerTurnPct, {
        goodWhenDown: true,
        title: `${cmp} (lower = leaner prompts)`
      }),
      sparkHtml: sparklineSvg(kpis.sparklines.turns, 'var(--amber)', 'pace'),
      footLeft: `<strong>${fmt(kpis.sessionsCount)}</strong> sessions`,
      footRight: `${fmt(kpis.turns)} turns`,
      revealDelay: reveal ? 120 : null
    })}
  </div>`;

  const slotMins = Math.round((sel.bounds.slotMs || 15 * 60 * 1000) / 60000);
  const chartTitle = sel.bounds.customDay
    ? `Intraday tokens · ${sel.bounds.customDay}`
    : slotMins === 1
      ? 'Live token consumption (last 60 min)'
      : sel.bounds.isLive
        ? 'Live token consumption today'
        : 'Daily token consumption';
  const chartSub = sel.bounds.intraday
    ? `${slotMins}-min intervals · hover for HUD breakdown`
    : 'Hover for breakdown · click any day bar to zoom into 15-min view';

  const navMeta = $('nav-meta');
  if (kpis.live.activeSessions.length) {
    const topAct = kpis.live.activeSessions[0];
    navMeta.innerHTML = `<button type="button" class="active-session-btn" data-xray="${esc(topAct.id)}" title="Open active session X-Ray"><i class="dot"></i>${kpis.live.activeSessions.length} active · ${esc(topAct.projectName)}</button>`;
  } else {
    navMeta.innerHTML = '';
  }

  return `${renderTelemetryBar(kpis, sel)}
    ${kpiHtml}
    <div class="split">
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2>${esc(chartTitle)}</h2>
            <div class="panel-sub">${esc(chartSub)}</div>
          </div>
          ${sel.bounds.customDay ? '<button type="button" class="ghost sm" data-clear="customDay">← Back to period</button>' : ''}
        </div>
        ${renderTimeSeriesChart(buckets, sel.bounds.intraday, slotMins)}
        <div class="legend">${SERIES.map(([n, c]) => `<span><i class="swatch" style="background:${c}"></i>${n}</span>`).join('')}</div>
      </div>
      ${renderConsumersPanel(breakdowns, filters)}
    </div>
    ${renderInsightsPanel(insights)}
    ${renderHeatmapPanel(heatmap)}
    <div class="panel">
      <div class="panel-head"><h2>Strategy usage</h2></div>
      ${strategyTable(sel.sessions)}
    </div>
    <p class="muted" style="margin-top:12px">Source: ${esc(state.scan.source)}. ${state.sessions.reduce((n, s) => n + s.warnings, 0)} parsing warnings across imported logs.</p>`;
}

function sortedFilteredBranches(items) {
  const q = ui.branchSearch.trim().toLowerCase();
  const filtered = items.filter((b) => {
    if (ui.hideDefaultBranches && b.isDefaultBranch) return false;
    if (!q) return true;
    return (
      b.branch.toLowerCase().includes(q) ||
      b.projectName.toLowerCase().includes(q) ||
      b.project.toLowerCase().includes(q) ||
      b.topModels.some((m) => m.toLowerCase().includes(q))
    );
  });
  const { key, dir } = ui.sorts.branches;
  return filtered.toSorted((a, b) => {
    let cmp = 0;
    if (key === 'branch')
      cmp = compareText(a.branch, b.branch, dir) || compareText(a.projectName, b.projectName, dir);
    else if (key === 'credits') cmp = compareNullable(a.credits, b.credits, dir);
    else if (key === 'saved')
      cmp = compareNullable(
        a.cacheRate !== null ? a.cacheSaved : null,
        b.cacheRate !== null ? b.cacheSaved : null,
        dir
      );
    else if (key === 'tokens') cmp = (a.total - b.total) * dir;
    else if (key === 'sessions') cmp = (a.sessions - b.sessions) * dir;
    else if (key === 'turns') cmp = (a.turns - b.turns) * dir;
    else if (key === 'perSession') cmp = (a.costPerSession - b.costPerSession) * dir;
    else if (key === 'cache') cmp = compareNullable(a.cacheRate, b.cacheRate, dir);
    else cmp = (a.cost - b.cost) * dir;
    return cmp || b.cost - a.cost || compareText(a.branch, b.branch, 1);
  });
}

function renderBranchRows(items) {
  const list = sortedFilteredBranches(items);
  if (!list.length)
    return '<tr><td colspan="11" class="empty">No matching branches in this period.</td></tr>';
  const maxCost = Math.max(0.01, ...list.map((b) => b.cost));
  return list
    .map((b) => {
      const pct = Math.max(3, (b.cost / maxCost) * 100);
      const clickAttr =
        b.sessions === 1
          ? `data-xray="${esc(b.sessionIds[0])}"`
          : `data-open-branch="${esc(b.branch)}" data-open-proj="${esc(b.project)}"`;
      return `<tr class="session-row" ${clickAttr} title="${b.sessions === 1 ? 'Click to open Session X-Ray' : 'Click to view sessions on this branch'}">
      <td class="path mono" style="max-width:260px" title="${esc(b.branch)}">⎇ ${esc(b.branch)}<span class="sess-sub">${esc(b.projectName)} · ${esc(b.topModels.join(', '))}</span></td>
      <td><span class="cost-bar-mini"><i style="width:${pct.toFixed(1)}%"></i></span></td>
      <td class="num cost-strong">${esc(fmtCredits(b.credits))}</td>
      <td class="num cost-strong">${esc(usd(b.cost))}</td>
      <td class="num positive">${b.cacheRate !== null ? esc(usd(b.cacheSaved)) : '—'}</td>
      <td class="num">${esc(compact(b.total))}</td>
      <td class="num">${fmt(b.sessions)}</td>
      <td class="num">${fmt(b.turns)}</td>
      <td class="num">${esc(usd(b.costPerSession))}</td>
      <td class="num">${b.cacheRate !== null ? b.cacheRate.toFixed(0) + '%' : '—'}</td>
      <td><button type="button" class="sm ghost" data-focus-branch="${esc(b.branch)}" data-focus-proj="${esc(b.project)}">Overview</button></td>
    </tr>`;
    })
    .join('');
}

function branchesView(sel) {
  const data = computeBranchCosts(sel.sessions);
  const shown = sortedFilteredBranches(data.items);
  const shownCost = shown.reduce((a, b) => a + b.cost, 0);
  const shownSaved = shown.reduce((a, b) => a + b.cacheSaved, 0);
  const shownSessions = shown.reduce((a, b) => a + b.sessions, 0);
  const avgBranch = shown.length ? shownCost / shown.length : 0;
  const top = shown[0];

  return `<div class="grid">
      <div class="metric"><div class="metric-head"><span class="metric-label">Branch est. cost</span></div><div class="metric-mid"><div class="value">${esc(usd(shownCost))}</div></div><div class="metric-foot"><span><strong>${esc(usd(shownSaved))}</strong> saved by cache</span><span>API-equiv.</span></div></div>
      <div class="metric"><div class="metric-head"><span class="metric-label">Tracked branches</span></div><div class="metric-mid"><div class="value">${fmt(shown.length)}</div></div><div class="metric-foot"><span><strong>${fmt(shownSessions)}</strong> sessions</span><span>${ui.hideDefaultBranches ? 'feature only' : 'incl. main/dev'}</span></div></div>
      <div class="metric"><div class="metric-head"><span class="metric-label">Avg / branch</span></div><div class="metric-mid"><div class="value">${esc(usd(avgBranch))}</div></div><div class="metric-foot"><span><strong>${esc(usd(shownSessions ? shownCost / shownSessions : 0))}</strong> / session</span><span>est.</span></div></div>
      <div class="metric"><div class="metric-head"><span class="metric-label">Top branch</span></div><div class="metric-mid"><div class="value">${top ? esc(usd(top.cost)) : '—'}</div></div><div class="metric-foot"><span title="${esc(top?.branch || '')}"><strong>${esc(top ? top.branch : 'No branch data')}</strong></span><span>${top ? esc(top.projectName) : ''}</span></div></div>
    </div>
    <div class="panel">
      <div class="sessions-bar">
        <div>
          <h2>Feature branch costs (${shown.length})</h2>
          <div class="panel-sub">Estimated API-equivalent cost per git branch · click a row to inspect sessions or open X-Ray.</div>
        </div>
        <div class="branch-tools">
          <label class="toggle-check"><input id="hide-default-branches" type="checkbox" ${ui.hideDefaultBranches ? 'checked' : ''}> Hide main/master</label>
          <input id="branch-search" type="search" value="${esc(ui.branchSearch)}" placeholder="Filter branch, repo, model…">
        </div>
      </div>
      <div class="scroll">
        <table>
          <thead><tr>
            ${sortTh('branches', 'branch', 'Branch / Repo', { num: false })}
            <th>Cost</th>
            ${sortTh('branches', 'credits', 'Credits', { title: 'Copilot plan credits reported by VS Code / Copilot CLI' })}
            ${sortTh('branches', 'cost', 'Est. $')}
            ${sortTh('branches', 'saved', 'Saved $')}
            ${sortTh('branches', 'tokens', 'Tokens')}
            ${sortTh('branches', 'sessions', 'Sess')}
            ${sortTh('branches', 'turns', 'Turns')}
            ${sortTh('branches', 'perSession', '$/Sess')}
            ${sortTh('branches', 'cache', 'Cache')}
            <th></th>
          </tr></thead>
          <tbody id="branches-tbody">${renderBranchRows(data.items)}</tbody>
        </table>
      </div>
      ${data.unattributedSessions ? `<p class="muted" style="margin-top:10px">${fmt(data.unattributedSessions)} sessions in this period (${esc(usd(data.unattributedCost))} est., mostly VS Code copilot-chat) have no git branch recorded in their log.</p>` : ''}
    </div>`;
}

function fmtDeltaBadge(pct, { invertGood = true } = {}) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '';
  const sign = pct > 0 ? '+' : '';
  const cls =
    Math.abs(pct) < 0.05
      ? ''
      : invertGood
        ? pct < 0
          ? 'positive'
          : 'negative'
        : pct > 0
          ? 'positive'
          : 'negative';
  return `<span class="delta-sub ${cls}">${sign}${pct.toFixed(1)}%</span>`;
}

function statusPill(status) {
  const cls =
    status === 'done'
      ? 'copilot'
      : status === 'running'
        ? 'running'
        : status === 'failed' || status === 'error' || status === 'timeout'
          ? 'fail'
          : status === 'cancelled' || status === 'draft'
            ? 'warn'
            : '';
  return `<span class="pill-badge ${cls}">${esc(status)}</span>`;
}

function renderCapsPills(caps) {
  if (!caps) return '';
  return ['copilot', 'claude', 'codex', 'freehand', 'rtk', 'graphify']
    .map((k) => {
      const c = caps[k];
      const ok = Boolean(c?.available);
      const optional = ['claude', 'codex', 'freehand', 'graphify'].includes(k);
      const error = c?.error;
      const reason =
        error === 'ENOENT'
          ? 'Not found on PATH'
          : typeof error === 'number'
            ? `Version check failed (exit ${error})`
            : error
              ? 'Could not run version check'
              : 'Availability unknown';
      const missHint = optional ? `Optional CLI harness: ${reason}` : reason;
      return `<span class="cap-pill ${ok ? 'ok' : 'miss'}" title="${esc(ok ? c.version : missHint)}">${ok ? '✓' : '×'} ${k}</span>`;
    })
    .join('');
}

function renderActivationChips(skillActivation = [], mcpActivation = []) {
  const chips = [];
  for (const s of skillActivation || []) {
    const ok = s.status === 'activated';
    const title = ok
      ? `Skill "${s.name}" invoked ${s.count} time${s.count === 1 ? '' : 's'}`
      : `Skill "${s.name}" was enabled but never triggered`;
    chips.push(
      `<span class="setting-chip ${ok ? 'activated' : 'unused'}" title="${esc(title)}">${ok ? '✓' : '!'} ${esc(s.name)} ${s.count}×</span>`
    );
  }
  for (const m of mcpActivation || []) {
    const ok = m.status === 'activated';
    const title = ok
      ? `MCP "${m.name}" called ${m.count} time${m.count === 1 ? '' : 's'}`
      : `MCP "${m.name}" was enabled but never called`;
    chips.push(
      `<span class="setting-chip ${ok ? 'activated' : 'unused'}" title="${esc(title)}">${ok ? '✓' : '!'} mcp:${esc(m.name)} ${m.count}×</span>`
    );
  }
  return chips;
}

function renderSettingChips(cfg = {}, isBase = false, { skillActivation, mcpActivation } = {}) {
  const chips = [];
  if (isBase) chips.push('<span class="setting-chip base">BASE</span>');
  if (cfg.baseRef) {
    chips.push(
      `<span class="setting-chip" title="Variant baseRef: ${esc(cfg.baseRef)}">ref:${esc(cfg.baseRef.slice(0, 10))}</span>`
    );
  }
  if (cfg.agent) chips.push(`<span class="setting-chip">${esc(cfg.agent)}</span>`);
  if (cfg.model) chips.push(`<span class="setting-chip">${esc(cfg.model)}</span>`);
  if (cfg.effort && cfg.effort !== 'default') {
    chips.push(`<span class="setting-chip">effort:${esc(cfg.effort)}</span>`);
  }
  if (cfg.rtk && cfg.rtk !== 'off') {
    chips.push(`<span class="setting-chip rtk">rtk:${esc(cfg.rtk)}</span>`);
  }
  if (cfg.graphify && cfg.graphify !== 'off') {
    chips.push(`<span class="setting-chip graphify">graphify:${esc(cfg.graphify)}</span>`);
  }
  if (cfg.instructions && cfg.instructions !== 'project') {
    const lbl = cfg.instructions === 'working-tree' ? 'local' : cfg.instructions;
    chips.push(
      `<span class="setting-chip ${cfg.instructions === 'working-tree' ? 'cfg-local' : ''}">instr:${esc(lbl)}</span>`
    );
  }
  if (cfg.includePersonalInstructions) {
    chips.push('<span class="setting-chip">instr:+personal</span>');
  }
  const sk = cfg.skills && typeof cfg.skills === 'object' ? cfg.skills : null;
  if (sk) {
    if (sk.mode === 'none') {
      chips.push('<span class="setting-chip">skills:off</span>');
    } else if (sk.mode === 'select') {
      const list = Array.isArray(sk.enable) ? sk.enable : [];
      chips.push(
        `<span class="setting-chip cfg-skill">skill:${esc(list.length ? `+${list.join(',')}` : 'none')}</span>`
      );
    } else if (sk.useWorkingTree) {
      chips.push('<span class="setting-chip cfg-local">skills:local</span>');
    }
  }
  if (cfg.mcp === 'default') chips.push('<span class="setting-chip">mcp:on</span>');
  else if (cfg.mcp === 'select') {
    const list = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
    chips.push(
      `<span class="setting-chip">mcp:${esc(list.length ? list.join(',') : 'none')}</span>`
    );
  }
  chips.push(...renderActivationChips(skillActivation, mcpActivation));
  return `<div class="setting-chips">${chips.join('')}</div>`;
}

function phaseLabel(phase) {
  if (phase === 'verify_queued') return 'waiting verify';
  if (phase === 'setup') return 'setup';
  if (phase === 'agent') return 'working';
  if (phase === 'verify') return 'verifying';
  if (phase === 'judge') return 'judging';
  return phase || 'queued';
}

function renderLiveAgentStrip(exp, sum) {
  const isRunning = exp.status === 'running' || exp.status === 'queued';
  const arenaLive =
    ui.expArenaProgress && ui.expArenaProgress.experimentId === exp.id ? ui.expArenaProgress : null;
  if (!isRunning && !arenaLive) {
    if (exp.status === 'draft') {
      return `<p class="panel-sub" style="margin-bottom:12px">Draft experiment — review settings and click <strong>Start Experiment</strong> (or run <code>token-lab start ${esc(exp.id)}</code>) when ready.</p>`;
    }
    return exp.status === 'error' && exp.error
      ? `<p class="warning" style="color:var(--coral);margin-bottom:12px">${esc(exp.error)}</p>`
      : '';
  }

  const runs = (exp.runs || []).filter((r) => !r.is_reference || r.status === 'running');
  const activeCount = runs.filter((r) => r.status === 'running' || ui.expLiveRuns.has(r.id)).length;
  const conc = exp.concurrency || 1;

  const cards = runs
    .map((r) => {
      const live = ui.expLiveRuns.get(r.id) || null;
      const running = r.status === 'running' || Boolean(live);
      const phase = live?.phase || r.status;
      const elapsedMs = live?.startedAt
        ? Math.max(0, Date.now() - live.startedAt)
        : r.duration_ms != null
          ? r.duration_ms
          : r.started_at && running
            ? Math.max(0, Date.now() - r.started_at)
            : null;
      const calls = live?.counters?.toolCalls ?? r.tool_calls ?? 0;
      const turns = live?.counters?.turns ?? r.turns ?? 0;
      const tokens = live?.counters?.total ?? r.total_tokens ?? 0;
      const cost = live?.counters?.estCostUsd ?? r.est_cost_usd ?? 0;
      const diffFiles = live?.diffStats?.files ?? r.diff_files ?? 0;
      const diffAdded = live?.diffStats?.added ?? r.diff_added ?? 0;
      const diffDeleted = live?.diffStats?.deleted ?? r.diff_deleted ?? 0;
      const summary =
        live?.latestSummary ||
        (r.status === 'queued'
          ? 'Queued for parallel slot…'
          : r.status === 'done'
            ? `Completed${r.verify_exit_code === 0 ? ' · verify PASS' : r.verify_exit_code != null ? ` · verify FAIL (${r.verify_exit_code})` : ''}`
            : r.error || r.status);
      const isSelected = ui.drawerRunId === r.id;

      return `<button type="button" class="live-agent-card ${running ? 'is-running' : `is-${esc(r.status)}`} ${isSelected ? 'is-inspecting' : ''}" data-live-card="${esc(r.id)}" data-inspect-run="${esc(r.id)}">
        <div class="live-agent-head">
          <div class="live-agent-name">
            ${running ? '<i class="pulse-dot"></i>' : ''}
            <strong>${esc(r.variant_label)}</strong>
            ${exp.repeats > 1 ? `<small class="muted">#${r.repeat_index + 1}</small>` : ''}
          </div>
          <span class="pill-badge ${running ? (phase === 'verify_queued' ? 'warn' : 'running') : r.status === 'done' ? 'copilot' : r.status === 'failed' || r.status === 'timeout' ? 'fail' : ''}" data-live-phase="${esc(r.id)}">${esc(phaseLabel(phase))}</span>
        </div>
        <div class="live-agent-stats mono" data-live-stats="${esc(r.id)}">
          <span data-live-elapsed="${esc(r.id)}" data-started-at="${live?.startedAt || (running && r.started_at) || ''}">${elapsedMs != null ? esc(fmtDur(elapsedMs)) : '—'}</span>
          <span>${calls} calls${turns ? ` · ${turns}t` : ''}</span>
          ${tokens > 0 ? `<span>${esc(compact(tokens))} tok${cost > 0 ? ` · ${esc(usd(cost))}` : ''}</span>` : ''}
          <span>${diffFiles ? `${diffFiles}f +${diffAdded}/-${diffDeleted}` : '0 files'}</span>
        </div>
        <div class="live-agent-tail" data-live-summary="${esc(r.id)}">${esc(summary)}</div>
        <div class="live-agent-foot">
          <span class="muted mono">${esc(r.config?.agent || 'agent')}${r.config?.model ? ` · ${esc(r.config.model)}` : ''} · ${esc(r.id)}</span>
          <span class="xray-cta">X-Ray →</span>
        </div>
      </button>`;
    })
    .join('');

  return `<div class="live-strip-wrap" id="exp-live-banner">
    <div class="live-strip-head">
      <div>
        <span class="live-pill active" style="margin-right:8px"><i class="dot"></i>${esc(!isRunning && arenaLive ? 'ARENA' : exp.status.toUpperCase())}</span>
        <strong>${activeCount}</strong> active · parallel cap <strong>${conc}</strong> ·
        <span class="muted">${sum.completedRuns}/${sum.totalRuns} runs finished</span>
      </div>
      ${
        arenaLive
          ? `<div class="exp-live-tail" id="exp-live-tail">${esc(arenaLive.phase || 'arena')}: ${esc(arenaLive.tail || '')}</div>`
          : '<div class="muted" style="font-size:11.5px">Click any agent card to open live X-Ray (calls, changed files &amp; diff)</div>'
      }
    </div>
    ${cards ? `<div class="live-agent-grid">${cards}</div>` : ''}
  </div>`;
}

function renderSelectedExperiment(exp) {
  const sum = computeExperimentSummary(exp, exp.runs || []);
  const variantColors = buildVariantColorMap(sum.variants);
  const isRunning = exp.status === 'running' || exp.status === 'queued';
  const arenaElig = assessArenaEligibility(exp.runs || [], exp);
  const liveBanner = renderLiveAgentStrip(exp, sum);

  const variantOrder = new Map(sum.variants.map((v, i) => [v.variantId, i]));
  const vSort = ui.sorts.expVariants;
  const sortedVariants = sum.variants.toSorted((a, b) => {
    const { key, dir } = vSort;
    let cmp = 0;
    if (key === 'label') cmp = compareText(a.label, b.label, dir);
    else if (key === 'passed')
      cmp = compareNullable(a.passRate, b.passRate, dir) || (a.passedRuns - b.passedRuns) * dir;
    else if (key === 'duration') cmp = compareNullable(a.medianDurationMs, b.medianDurationMs, dir);
    else if (key === 'speed') cmp = compareNullable(a.medianTokPerSec, b.medianTokPerSec, dir);
    else if (key === 'tokens') cmp = compareNullable(a.medianTokens, b.medianTokens, dir);
    else if (key === 'tokensPerPass')
      cmp = compareNullable(a.tokensPerSuccess, b.tokensPerSuccess, dir);
    else if (key === 'credits') cmp = compareNullable(a.medianCredits, b.medianCredits, dir);
    else if (key === 'cost') cmp = compareNullable(a.medianCostUsd, b.medianCostUsd, dir);
    else if (key === 'tools') cmp = compareNullable(a.medianToolCalls, b.medianToolCalls, dir);
    else if (key === 'rtk') cmp = compareNullable(a.rtkSavedTokens, b.rtkSavedTokens, dir);
    else if (key === 'quality')
      cmp = compareNullable(a.judgeScore ?? a.humanScore, b.judgeScore ?? b.humanScore, dir);
    else cmp = ((variantOrder.get(a.variantId) ?? 0) - (variantOrder.get(b.variantId) ?? 0)) * dir;
    return cmp || (variantOrder.get(a.variantId) ?? 0) - (variantOrder.get(b.variantId) ?? 0);
  });

  const matrixRows = sortedVariants
    .map((v) => {
      const hid = registerHud({
        title: v.label,
        subtitle: `Median across ${v.completedRuns} completed run${v.completedRuns === 1 ? '' : 's'}`,
        stats: {
          uncached: Math.max(0, (v.medianInput || 0) - (v.medianCached || 0)),
          cached: v.medianCached || 0,
          input: v.medianInput || 0,
          cacheRate: v.cacheRate || 0,
          visibleOutput: Math.max(0, (v.medianOutput || 0) - (v.medianReasoning || 0)),
          reasoning: v.medianReasoning || 0,
          total: v.medianTokens || 0
        },
        foot:
          v.medianTokPerSec !== null
            ? `${v.medianTokPerSec.toFixed(1)} out tok/s · ${v.medianTurns ?? 0} turns · ${v.medianToolCalls ?? 0} tool calls`
            : `${v.medianTurns ?? 0} turns · ${v.medianToolCalls ?? 0} tool calls`
      });
      const rtkCell =
        v.rtkSavedTokens !== null
          ? `<span class="positive">-${compact(v.rtkSavedTokens)}</span><span class="delta-sub">${(v.rtkSavedPct || 0).toFixed(0)}% · ${Math.round(v.rtkCommands || 0)} cmds</span>`
          : '—';
      const qualParts = [];
      if (v.medianDiffFiles !== null) {
        qualParts.push(
          `<span class="mono">+${Math.round(v.medianDiffAdded || 0)}/-${Math.round(v.medianDiffDeleted || 0)} · ${Math.round(v.medianDiffFiles)}f${v.medianDiffOverlapPct != null && !v.isReference ? ` · ${v.medianDiffOverlapPct.toFixed(0)}% match` : ''}</span>`
        );
      }
      if (v.judgeScore !== null) {
        qualParts.push(
          `<span class="pill-badge copilot" title="Blind LLM judge">AI ${v.judgeScore.toFixed(1)}/5</span>`
        );
      }
      if (v.qualityPerDollar !== null) {
        qualParts.push(
          `<span class="pill-badge" title="Quality score per USD">${v.qualityPerDollar.toFixed(1)}/$</span>`
        );
      }
      if (v.humanScore !== null) {
        qualParts.push(
          `<span class="pill-badge" title="Manual score">★ ${v.humanScore.toFixed(1)}/5</span>`
        );
      }
      const toolSubParts = [];
      if (v.medianToolErrors != null) toolSubParts.push(`${Math.round(v.medianToolErrors)} err`);
      if (v.medianDuplicateCalls != null) {
        toolSubParts.push(`${Math.round(v.medianDuplicateCalls)} dup`);
      }
      if (v.medianFirstEditMs != null) {
        toolSubParts.push(`1st edit ${fmtDur(v.medianFirstEditMs)}`);
      }
      const toolCell =
        v.medianToolCalls === null
          ? '—'
          : `${Math.round(v.medianToolCalls)}${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaToolCallsPct)}${toolSubParts.length ? `<span class="delta-sub">${esc(toolSubParts.join(' · '))}</span>` : ''}`;
      const color = variantColors.get(v.variantId) || 'var(--accent)';
      return `<tr class="exp-variant-row" data-scatter-variant="${esc(v.variantId)}" style="--variant-color:${color}">
        <td>
          <span class="variant-id-cell"><span class="variant-color-dot${v.isEffectiveBaseline ? ' is-baseline' : ''}" aria-hidden="true"></span><strong>${esc(v.label)}</strong></span> ${v.isReference ? '<span class="pill-badge">Original</span>' : ''}
          ${renderSettingChips(v.config, v.isEffectiveBaseline, {
            skillActivation: v.skillActivation,
            mcpActivation: v.mcpActivation
          })}
        </td>
        <td class="num">
          ${v.passedRuns}/${v.completedRuns}${v.totalRuns > v.completedRuns ? ` <small class="muted">(${v.totalRuns})</small>` : ''}
        </td>
        <td class="num">
          ${v.medianDurationMs === null ? '—' : fmtDur(v.medianDurationMs)}
          ${v.isEffectiveBaseline ? '<span class="delta-sub">baseline</span>' : fmtDeltaBadge(v.deltaDurationPct)}
        </td>
        <td class="num" title="Median output tokens per second (agent wall time, incl. tools)">
          ${v.medianTokPerSec === null ? '—' : fmtSpeed(v.medianTokPerSec)}
          ${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaTokPerSecPct, { invertGood: false })}
        </td>
        <td class="num" data-hud="${hid}">
          ${v.medianTokens === null ? '—' : fmt(v.medianTokens)}
          ${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaTokensPct)}
        </td>
        <td class="num">
          ${v.tokensPerSuccess === null ? '—' : fmt(v.tokensPerSuccess)}
          ${v.isEffectiveBaseline ? '<span class="delta-sub">baseline</span>' : fmtDeltaBadge(v.deltaTokensPerSuccessPct)}
        </td>
        <td class="num">
          ${esc(fmtCredits(v.medianCredits))}
          ${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaCreditsPct)}
        </td>
        <td class="num">
          ${v.medianCostUsd === null ? '—' : usd(v.medianCostUsd)}
          ${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaCostPct)}
        </td>
        <td class="num">${toolCell}</td>
        <td class="num">${rtkCell}</td>
        <td>${qualParts.length ? qualParts.join(' ') : '<span class="muted">—</span>'}</td>
      </tr>`;
    })
    .join('');

  const runSort = ui.sorts.expRuns;
  const runMetricOf = (r) => {
    const live = ui.expLiveRuns.get(r.id) || null;
    const isRunActive = r.status === 'running' || Boolean(live);
    const liveStartedAt = live?.startedAt || (isRunActive && r.started_at) || null;
    const elapsed = liveStartedAt ? Math.max(0, Date.now() - liveStartedAt) : r.duration_ms;
    const output = live?.counters?.output || r.output_tokens || 0;
    const speedMs = isRunActive
      ? liveAgentElapsedMs(live, Date.now(), liveStartedAt)
      : r.duration_ms;
    const speed = calcTokPerSec(output, speedMs);
    const tokens = live?.counters?.total || r.total_tokens || 0;
    const cost = live?.counters?.estCostUsd ?? r.est_cost_usd;
    const credits = live?.counters?.credits ?? r.credits ?? null;
    const files = live?.diffStats?.files ?? r.diff_files ?? 0;
    const added = live?.diffStats?.added ?? r.diff_added ?? 0;
    const deleted = live?.diffStats?.deleted ?? r.diff_deleted ?? 0;
    const verifyRank = !exp.verify_cmd
      ? null
      : r.verify_exit_code === 0
        ? 2
        : r.verify_exit_code !== null
          ? 0
          : 1;
    return {
      r,
      live,
      isRunActive,
      liveStartedAt,
      elapsed,
      output,
      speedMs,
      speed,
      tokens,
      cost,
      credits,
      files,
      added,
      deleted,
      diffChurn: files ? added + deleted : null,
      verifyRank
    };
  };
  const sortedRunMetrics = (exp.runs || []).map(runMetricOf).toSorted((a, b) => {
    const { key, dir } = runSort;
    let cmp = 0;
    if (key === 'id') cmp = compareText(a.r.id, b.r.id, dir);
    else if (key === 'variant')
      cmp =
        compareText(a.r.variant_label, b.r.variant_label, dir) ||
        (a.r.repeat_index - b.r.repeat_index) * dir;
    else if (key === 'status')
      cmp = compareText(a.live?.phase || a.r.status, b.live?.phase || b.r.status, dir);
    else if (key === 'verify') cmp = compareNullable(a.verifyRank, b.verifyRank, dir);
    else if (key === 'duration') cmp = compareNullable(a.elapsed, b.elapsed, dir);
    else if (key === 'speed') cmp = compareNullable(a.speed, b.speed, dir);
    else if (key === 'tokens') cmp = compareNullable(a.tokens || null, b.tokens || null, dir);
    else if (key === 'credits') cmp = compareNullable(a.credits, b.credits, dir);
    else if (key === 'cost') cmp = compareNullable(a.cost, b.cost, dir);
    else if (key === 'diff') cmp = compareNullable(a.diffChurn, b.diffChurn, dir);
    else if (key === 'judge') cmp = compareNullable(a.r.judge_score, b.r.judge_score, dir);
    else if (key === 'human') cmp = compareNullable(a.r.human_score, b.r.human_score, dir);
    else cmp = ((a.r.order_index ?? 0) - (b.r.order_index ?? 0)) * dir;
    return cmp || (a.r.order_index ?? 0) - (b.r.order_index ?? 0);
  });

  const runRows = sortedRunMetrics
    .map(
      ({
        r,
        live,
        isRunActive,
        liveStartedAt,
        elapsed: liveElapsed,
        output: liveOutput,
        speedMs,
        speed: runTokPerSec,
        tokens: liveTokens,
        cost: liveCost,
        credits: liveCredits,
        files: liveFiles,
        added: liveAdded,
        deleted: liveDeleted
      }) => {
        const ok = runPassed(r, exp);
        const showLiveCost = liveCost != null && (!isRunActive || liveTokens > 0 || liveCost > 0);
        const showLiveCredits =
          liveCredits != null && (!isRunActive || liveTokens > 0 || liveCredits > 0);
        const triesSuffix = r.verify_attempts > 1 ? ` · ${r.verify_attempts} tries` : '';
        const verifyBadge = !exp.verify_cmd
          ? '<span class="muted">n/a</span>'
          : r.verify_exit_code === null
            ? live?.phase === 'verify_queued'
              ? '<span class="pill-badge warn">QUEUED</span>'
              : live?.phase === 'verify'
                ? '<span class="pill-badge running">VERIFYING</span>'
                : '<span class="muted">—</span>'
            : r.verify_exit_code === 0
              ? `<span class="pill-badge copilot">PASS${triesSuffix}</span>`
              : `<span class="pill-badge fail">FAIL (${r.verify_exit_code})${triesSuffix}</span>`;
        const variantColor = variantColors.get(r.variant_id) || '';
        return `<tr class="session-row ${isRunActive ? 'is-active' : ''}" data-inspect-run="${esc(r.id)}" data-live-run-row="${esc(r.id)}" data-scatter-variant="${esc(r.variant_id)}"${variantColor ? ` style="--variant-color:${variantColor}"` : ''}>
        <td class="num">${r.order_index + 1}</td>
        <td><button type="button" class="mini-btn run-id-btn" data-copy="${esc(r.id)}" title="Copy run ID ${esc(r.id)}">${esc(r.id)}</button></td>
        <td><strong>${esc(r.variant_label)}</strong> <small class="muted">#${r.repeat_index + 1}</small></td>
        <td data-live-row-status="${esc(r.id)}">${isRunActive && live?.phase ? `<span class="pill-badge ${live.phase === 'verify_queued' ? 'warn' : 'running'}">${esc(phaseLabel(live.phase))}</span>` : statusPill(r.status)}</td>
        <td data-live-row-verify="${esc(r.id)}" data-has-verify="${exp.verify_cmd ? '1' : '0'}">${verifyBadge}</td>
        <td class="num" ${isRunActive ? `data-live-elapsed="${esc(r.id)}" data-started-at="${liveStartedAt || ''}"` : ''}>${liveElapsed != null ? fmtDur(liveElapsed) : '—'}</td>
        <td class="num" ${isRunActive ? `data-live-speed="${esc(r.id)}"` : ''} title="${runTokPerSec != null ? `${fmt(liveOutput)} out tok / ${fmtDur(speedMs)}` : 'Output tokens per second (agent wall time, incl. tools)'}">${fmtSpeed(runTokPerSec)}</td>
        <td class="num" data-live-row-tokens="${esc(r.id)}">${liveTokens ? fmt(liveTokens) : '—'}</td>
        <td class="num" data-live-row-credits="${esc(r.id)}">${showLiveCredits ? esc(fmtCredits(liveCredits)) : '—'}</td>
        <td class="num" data-live-row-cost="${esc(r.id)}">${showLiveCost ? usd(liveCost) : '—'}</td>
        <td class="num" data-live-row-diff="${esc(r.id)}">${liveFiles ? `+${liveAdded}/-${liveDeleted} (${liveFiles}f)` : '—'}</td>
        <td class="num">${r.judge_score != null ? `${r.judge_score.toFixed(1)}/5` : '—'}</td>
        <td class="num">${r.human_score != null ? `★ ${r.human_score}/5` : '—'}</td>
        <td><button type="button" class="mini-btn ${isRunActive ? 'accent' : ''}" data-inspect-run="${esc(r.id)}">${isRunActive ? 'Live X-Ray →' : ok ? 'X-Ray / Diff →' : 'Inspect →'}</button></td>
      </tr>`;
      }
    )
    .join('');

  const shortSha = (exp.base_sha || '').slice(0, 8);
  const baseMeta =
    shortSha && exp.base_ref !== exp.base_sha
      ? `${exp.base_ref} (${shortSha})`
      : exp.base_ref || shortSha;

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>${esc(exp.name)} ${statusPill(exp.status)}</h2>
      </div>
      <div class="exp-presets">
        ${
          isRunning
            ? `<button type="button" class="mini-btn danger" data-exp-cancel="${esc(exp.id)}">Stop</button>`
            : exp.status === 'draft'
              ? `<button type="button" class="mini-btn accent" data-exp-start="${esc(exp.id)}">Start Experiment</button>
                 <button type="button" class="mini-btn" data-exp-edit="${esc(exp.id)}">Edit</button>
                 <button type="button" class="mini-btn" data-exp-clone="${esc(exp.id)}">Clone</button>`
              : `<button type="button" class="mini-btn" data-exp-edit="${esc(exp.id)}">Edit</button>
                 <button type="button" class="mini-btn" data-exp-rerun="${esc(exp.id)}">+1 Repeat</button>
                 <button type="button" class="mini-btn" data-exp-judge="${esc(exp.id)}" ${ui.judgingExpId === exp.id ? 'disabled' : ''}>${ui.judgingExpId === exp.id ? 'Judging…' : 'Run Blind Judge'}</button>
                 ${!exp.arena_result && arenaElig.canComparePassing ? '<button type="button" class="mini-btn accent" data-scroll-arena="1">Compare in Arena</button>' : ''}
                 <button type="button" class="mini-btn" data-exp-clone="${esc(exp.id)}">Clone</button>`
        }
        <button type="button" class="mini-btn danger" data-exp-delete="${esc(exp.id)}">Delete</button>
      </div>
    </div>

    <details class="exp-meta-details" data-details-key="exp-meta:${esc(exp.id)}"${detailsOpenAttr(`exp-meta:${exp.id}`)}>
      <summary>Experiment details</summary>
      <div class="exp-meta-body mono">
        <div>${esc(projectName(exp.repo))} · ${esc(baseMeta)} · parallel ×${exp.concurrency || 1}${exp.verify_cmd ? ` · retries ×${exp.verify_retries ?? 3}` : ''}</div>
        ${exp.verify_cmd ? `<div class="exp-meta-label">Verify command</div><pre>${esc(exp.verify_cmd)}</pre>` : ''}
      </div>
    </details>

    ${renderReplaySourceBar(exp)}

    <details class="exp-prompt-details" data-details-key="exp-prompt:${esc(exp.id)}"${detailsOpenAttr(`exp-prompt:${exp.id}`)}>
      <summary>Task prompt${exp.setup_cmd ? ` · setup: ${esc(exp.setup_cmd)}` : ''}</summary>
      <pre>${esc(exp.prompt)}</pre>
    </details>

    ${liveBanner}

    <div class="scroll">
      <table>
        <thead>
          <tr>
            ${sortTh('expVariants', 'label', 'Variant &amp; Settings', { num: false })}
            ${sortTh('expVariants', 'passed', 'Passed')}
            ${sortTh('expVariants', 'duration', 'Time (med)')}
            ${sortTh('expVariants', 'speed', 'Speed (med)', { title: 'Median output tokens per second (agent wall time, incl. tools)' })}
            ${sortTh('expVariants', 'tokens', 'Tokens (med)')}
            ${sortTh('expVariants', 'tokensPerPass', 'Tokens / pass*')}
            ${sortTh('expVariants', 'credits', 'Credits', { title: 'Median Copilot plan credits reported by Copilot CLI' })}
            ${sortTh('expVariants', 'cost', 'Est. $')}
            ${sortTh('expVariants', 'tools', 'Tools', { title: 'Median tool calls, errors, duplicate calls, and time to first edit' })}
            ${sortTh('expVariants', 'rtk', 'RTK saved')}
            ${sortTh('expVariants', 'quality', 'Quality &amp; Diff', { num: false })}
          </tr>
        </thead>
        <tbody>${matrixRows}</tbody>
      </table>
    </div>
    <p class="muted" style="margin-top:8px">*Failed runs charge their tokens to the variant. Hover Med Tokens for fresh/cached/output/reasoning breakdown. Click any run below to inspect diff, check logs, judge rubric, and add manual 1–5 rating.</p>

    ${renderExperimentScatter(sum, { colorMap: variantColors, registerHud })}

    <div class="drawer-section">
      <h3>Individual runs (${(exp.runs || []).length})</h3>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              ${sortTh('expRuns', 'order', '#')}
              ${sortTh('expRuns', 'id', 'Run ID', { num: false })}
              ${sortTh('expRuns', 'variant', 'Variant', { num: false })}
              ${sortTh('expRuns', 'status', 'Status', { num: false })}
              ${sortTh('expRuns', 'verify', 'Verify', { num: false })}
              ${sortTh('expRuns', 'duration', 'Time')}
              ${sortTh('expRuns', 'speed', 'Speed', { title: 'Output tokens per second (agent wall time, incl. tools)' })}
              ${sortTh('expRuns', 'tokens', 'Tokens')}
              ${sortTh('expRuns', 'credits', 'Credits', { title: 'Copilot plan credits reported by Copilot CLI' })}
              ${sortTh('expRuns', 'cost', 'Est. $')}
              ${sortTh('expRuns', 'diff', 'Diff')}
              ${sortTh('expRuns', 'judge', 'AI Judge')}
              ${sortTh('expRuns', 'human', 'Human')}
              <th></th>
            </tr>
          </thead>
          <tbody>${runRows}</tbody>
        </table>
      </div>
    </div>

    ${renderArenaSection(exp, ui, runDetailCache, {
      capabilities: expState.capabilities,
      getKnownModels: knownModelList,
      defaultAgent: defaultAgent()
    })}
  </div>`;
}

function renderManualCohortsSection(sessions) {
  const cohorts = computeManualCohorts(sessions, {
    crossModel: ui.manualCrossModel
  });
  const cSort = ui.sorts.cohorts;
  const sortStats = (stats) =>
    stats.toSorted((a, b) => {
      const { key, dir } = cSort;
      let cmp = 0;
      if (key === 'runs') cmp = (a.n - b.n) * dir;
      else if (key === 'passed')
        cmp =
          ((a.n ? a.passed / a.n : 0) - (b.n ? b.passed / b.n : 0)) * dir ||
          (a.passed - b.passed) * dir;
      else if (key === 'duration') cmp = compareNullable(a.medDurationMs, b.medDurationMs, dir);
      else if (key === 'tokens') cmp = compareNullable(a.med, b.med, dir);
      else if (key === 'credits') cmp = compareNullable(a.medCredits, b.medCredits, dir);
      else if (key === 'cost') cmp = compareNullable(a.medCost, b.medCost, dir);
      else if (key === 'tokensPerPass') cmp = compareNullable(a.per, b.per, dir);
      else if (key === 'delta') cmp = compareNullable(a.deltaPct, b.deltaPct, dir);
      else cmp = compareText(a.name, b.name, dir);
      return cmp || compareText(a.name, b.name, 1);
    });
  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>Manual tagged cohorts</h2>
        <div class="panel-sub">Sessions labelled in the Sessions tab with matching Task ID + Pass/Fail outcome.</div>
      </div>
      <label class="toggle-check">
        <input type="checkbox" id="manual-cross-model" ${ui.manualCrossModel ? 'checked' : ''} />
        Compare across models
      </label>
    </div>
    ${
      cohorts.length
        ? cohorts
            .map(
              (c) => `<div style="margin-top:14px">
              <div class="panel-head" style="margin-bottom:6px">
                <h3>${esc(c.task)}</h3>
                <span class="muted">${esc(c.projectLabel)} · ${esc(c.modelLabel)}</span>
              </div>
              <div class="scroll">
                <table>
                  <thead>
                    <tr>
                      ${sortTh('cohorts', 'strategy', 'Strategy', { num: false })}
                      ${sortTh('cohorts', 'runs', 'Runs')}
                      ${sortTh('cohorts', 'passed', 'Passed')}
                      ${sortTh('cohorts', 'duration', 'Med Time')}
                      ${sortTh('cohorts', 'tokens', 'Med Tokens')}
                      ${sortTh('cohorts', 'credits', 'Credits', { title: 'Median Copilot plan credits reported by VS Code / Copilot CLI' })}
                      ${sortTh('cohorts', 'cost', 'Est. $')}
                      ${sortTh('cohorts', 'tokensPerPass', 'Tokens / pass*')}
                      ${sortTh('cohorts', 'delta', 'vs baseline*')}
                    </tr>
                  </thead>
                  <tbody>
                    ${sortStats(c.stats)
                      .map(
                        (x) => `<tr>
                        <td>${esc(x.name)}</td>
                        <td class="num">${x.n}</td>
                        <td class="num">${x.passed}/${x.n}</td>
                        <td class="num">${x.medDurationMs != null ? fmtDur(x.medDurationMs) : '—'}</td>
                        <td class="num">${fmt(x.med)}</td>
                        <td class="num">${esc(fmtCredits(x.medCredits))}</td>
                        <td class="num">${usd(x.medCost)}</td>
                        <td class="num">${x.per === null ? '—' : fmt(x.per)}</td>
                        <td class="num ${x.deltaPct < 0 ? 'positive' : x.deltaPct > 0 ? 'negative' : ''}">${x.deltaPct === null ? '—' : (x.deltaPct > 0 ? '+' : '') + x.deltaPct.toFixed(1) + '%'}</td>
                      </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>`
            )
            .join('')
        : '<div class="empty">No manually tagged experiment sessions yet. Open Sessions to label a baseline and candidate, or click <strong>+ New Experiment</strong> above to run an automated A/B matrix.</div>'
    }
  </div>`;
}

function visibleExperiments(project = $('project')?.value || '') {
  return filterExperiments(expState.experiments || [], {
    project,
    models: ui.expModels,
    matchMode: ui.expMatchMode,
    query: ui.expSearch
  });
}

function renderExpTopActions(selectedCount, totalCount) {
  if (selectedCount > 0) {
    return `<span class="exp-bulk-count"><strong>${selectedCount}</strong> selected</span>
      ${
        selectedCount < totalCount
          ? `<button type="button" class="mini-btn" data-exp-select-all="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>Select all (${totalCount})</button>`
          : ''
      }
      <button type="button" class="mini-btn" data-exp-clear-select="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>Clear</button>
      <button type="button" class="mini-btn danger exp-bulk-del-btn" data-exp-bulk-delete="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>${ui.bulkDeletingExps ? 'Deleting…' : `Delete ${selectedCount}`}</button>`;
  }
  return `<div class="exp-caps">${renderCapsPills(expState.capabilities)}</div>
    <button type="button" class="mini-btn accent" id="open-replay-modal">Replay PR / Branch</button>
    <button type="button" class="mini-btn" id="open-exp-modal">+ New A/B Experiment</button>`;
}

function renderExpBulkBar(selectedCount, totalCount) {
  if (selectedCount <= 0) return '';
  return `<div class="exp-bulk-bar" id="exp-bulk-bar" role="region" aria-label="Selected experiments actions">
    <span class="exp-bulk-count"><strong>${selectedCount}</strong> selected</span>
    <span class="exp-bulk-hint muted">Shift+click or drag · Esc to clear</span>
    <div class="exp-bulk-actions">
      ${
        selectedCount < totalCount
          ? `<button type="button" class="mini-btn" data-exp-select-all="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>Select all (${totalCount})</button>`
          : ''
      }
      <button type="button" class="mini-btn" data-exp-clear-select="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>Clear</button>
      <button type="button" class="mini-btn danger exp-bulk-del-btn" data-exp-bulk-delete="1" ${ui.bulkDeletingExps ? 'disabled' : ''}>${ui.bulkDeletingExps ? 'Deleting…' : `Delete ${selectedCount}`}</button>
    </div>
  </div>`;
}

function experimentsView(project) {
  const allExps = expState.experiments || [];
  const projectExps = filterExperimentsByProject(allExps, project);
  const exps = visibleExperiments(project);
  const hasSearch = Boolean(ui.expSearch.trim() || ui.expModels.size);
  const modelPills = collectExperimentModels(projectExps, {
    selectedModels: ui.expModels,
    matchMode: ui.expMatchMode,
    query: ui.expSearch
  });
  const selectedModelKeys = new Set([...ui.expModels].map((m) => m.toLowerCase()));
  const visibleIds = new Set(exps.map((e) => e.id));
  for (const id of ui.selectedExpIds) {
    if (!visibleIds.has(id)) ui.selectedExpIds.delete(id);
  }
  if (ui.expAnchorId && !visibleIds.has(ui.expAnchorId)) {
    ui.expAnchorId = null;
  }
  const projectSessions = project
    ? state.sessions.filter((s) => sameProjectPath(s.project, project))
    : state.sessions;
  if (exps.length && !exps.some((e) => e.id === ui.selectedExpId)) {
    ui.selectedExpId = exps[0].id;
  }
  const selected = exps.find((e) => e.id === ui.selectedExpId) || null;

  const filterBarHtml =
    projectExps.length || hasSearch
      ? `<div class="exp-filter-bar">
          <div class="exp-search-row">
            <input
              id="exp-search"
              type="search"
              value="${esc(ui.expSearch)}"
              placeholder="Search models (e.g. opus + gpt-5), name, PR, branch…"
              aria-label="Search experiments"
            />
            ${
              ui.expModels.size > 0
                ? `<div class="seg" role="group" aria-label="Model combination match mode">
                    <button type="button" class="${ui.expMatchMode === 'all' ? 'active' : ''}" data-exp-match-mode="all" title="Match experiments containing all selected models (and possibly others)">Includes all</button>
                    <button type="button" class="${ui.expMatchMode === 'exact' ? 'active' : ''}" data-exp-match-mode="exact" title="Match experiments with only this exact set of models">Exact set</button>
                  </div>`
                : ''
            }
            ${
              hasSearch
                ? `<span class="exp-filter-count mono">${exps.length}/${projectExps.length} shown</span>
                   <button type="button" class="mini-btn" data-exp-clear-filters="1">Clear</button>`
                : ''
            }
          </div>
          ${
            modelPills.length
              ? `<div class="exp-model-pills" role="group" aria-label="Filter experiments by model combination">
                  <span class="exp-model-pills-label">Models</span>
                  ${modelPills
                    .map(
                      (p) =>
                        `<button type="button" class="exp-model-pill ${p.selected ? 'active' : ''} ${!p.selected && p.matchCount === 0 ? 'is-zero' : ''}" data-exp-model="${esc(p.model)}" aria-pressed="${p.selected ? 'true' : 'false'}" title="${p.selected ? `Remove ${esc(p.model)} filter` : `Filter to runs including ${esc(p.model)} (${p.matchCount} matching)`}">${esc(p.model)}${p.selected ? ' <span class="exp-model-pill-x" aria-hidden="true">×</span>' : ` <span class="exp-model-pill-cnt">${p.matchCount}</span>`}</button>`
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>`
      : '';

  const listHtml = exps.length
    ? `<div class="exp-list">${exps
        .map((e) => {
          const sum = computeExperimentSummary(e, e.runs || []);
          const isMulti = ui.selectedExpIds.has(e.id);
          const models = experimentModels(e);
          const shownModels = models.slice(0, 4);
          const extraModels = models.length - shownModels.length;
          const modelsHtml = shownModels.length
            ? `<div class="exp-card-models">${shownModels
                .map(
                  (m) =>
                    `<span class="exp-card-model ${selectedModelKeys.has(m.toLowerCase()) ? 'active' : ''}" title="${esc(m)}">${esc(m)}</span>`
                )
                .join(
                  ''
                )}${extraModels > 0 ? `<span class="exp-card-model">+${extraModels}</span>` : ''}</div>`
            : '';
          return `<div class="exp-card ${e.id === selected?.id ? 'selected' : ''} ${isMulti ? 'multi-selected' : ''}" data-exp-id="${esc(e.id)}">
            <button type="button" class="exp-card-select" data-select-exp="${esc(e.id)}" aria-pressed="${isMulti ? 'true' : 'false'}">
              <div class="exp-card-title">${esc(e.name)}</div>
              <div class="exp-card-meta">
                <span>${esc(projectName(e.repo))}</span>
                ${statusPill(e.status)}
              </div>
              <div class="exp-card-meta">
                <span>${e.mode === 'replay' ? 'Replay · ' : ''}${e.variants.length} var · ${sum.passedRuns}/${sum.totalRuns} pass</span>
                <span>${fmtDate(e.created_at)}</span>
              </div>
              ${modelsHtml}
            </button>
            <button type="button" class="exp-card-delete" data-exp-delete="${esc(e.id)}" aria-label="${isMulti && ui.selectedExpIds.size > 1 ? `Delete ${ui.selectedExpIds.size} selected experiments` : `Delete ${esc(e.name)}`}" title="${isMulti && ui.selectedExpIds.size > 1 ? `Delete ${ui.selectedExpIds.size} selected experiments` : 'Delete experiment'}">×</button>
          </div>`;
        })
        .join('')}</div>`
    : hasSearch && projectExps.length
      ? `<p class="muted" style="margin-top:10px">No matching experiments.${ui.expModels.size > 0 && ui.expMatchMode === 'exact' ? ' Try switching to <strong>Includes all</strong> or clearing filters.' : ''} <button type="button" class="mini-btn" style="margin-left:6px" data-exp-clear-filters="1">Clear search</button></p>`
      : project && allExps.length
        ? `<p class="muted" style="margin-top:10px">No experiments for <strong>${esc(projectName(project))}</strong>. Clear the Project filter to view all ${allExps.length}, or create one above.</p>`
        : '<p class="muted" style="margin-top:10px">No experiments yet. Click <strong>Replay PR / Branch</strong> to recreate a real PR and run a blind adversarial battle, or <strong>+ New A/B Experiment</strong> for custom prompts.</p>';

  return `<div class="panel">
      <div class="exp-top-bar">
        <div>
          <h2>Experiments &amp; PR Replay Arena</h2>
          <div class="panel-sub">Replay branches or Pull Requests in isolated git worktrees, gate on tests, and run blind adversarial reviews.</div>
        </div>
        <div class="exp-presets" id="exp-top-actions">
          ${renderExpTopActions(ui.selectedExpIds.size, exps.length)}
        </div>
      </div>
      ${filterBarHtml}
      ${listHtml}
    </div>
    ${renderExpBulkBar(ui.selectedExpIds.size, exps.length)}
    ${selected ? renderSelectedExperiment(selected) : ''}
    ${renderManualCohortsSection(projectSessions)}`;
}

function highscoresView(project) {
  const allExps = expState.experiments || [];
  const board = computeExperimentHighscores(allExps, {
    project,
    mode: ui.hsMode,
    agent: ui.hsAgent,
    groupBy: ui.hsGroupBy,
    minRuns: ui.hsMinRuns,
    scoredOnly: ui.hsScoredOnly,
    query: ui.hsSearch,
    sort: ui.sorts.highscores
  });

  const { entries, totalEntries, totalExperiments, totalRuns, availableAgents, leaders } = board;
  const hasFilters = Boolean(
    ui.hsSearch.trim() || ui.hsMode !== 'all' || ui.hsAgent || ui.hsMinRuns > 1 || ui.hsScoredOnly
  );

  const agentPills =
    availableAgents.length > 1 || ui.hsAgent
      ? (() => {
          const list =
            ui.hsAgent && !availableAgents.includes(ui.hsAgent)
              ? [...availableAgents, ui.hsAgent]
              : availableAgents;
          return `<div class="exp-model-pills" role="group" aria-label="Filter highscores by agent">
            <span class="exp-model-pills-label">Agent</span>
            ${list
              .map((ag) => {
                const active = ui.hsAgent === ag;
                return `<button type="button" class="exp-model-pill ${active ? 'active' : ''}" data-hs-agent="${esc(ag)}" aria-pressed="${active ? 'true' : 'false'}">${esc(ag)}${active ? ' <span class="exp-model-pill-x" aria-hidden="true">×</span>' : ''}</button>`;
              })
              .join('')}
          </div>`;
        })()
      : '';

  const top2Card = leaders.arena
    ? `<div class="metric">
        <div class="metric-head"><span class="metric-label">Arena champion</span></div>
        <div class="metric-mid"><div class="value">${leaders.arena.arenaWinRate.toFixed(0)}%</div></div>
        <div class="metric-foot">
          <span title="${esc(leaders.arena.model)}"><strong>${esc(leaders.arena.model)}</strong></span>
          <span>${leaders.arena.arenaWins}/${leaders.arena.arenaBattles} wins</span>
        </div>
      </div>`
    : `<div class="metric">
        <div class="metric-head"><span class="metric-label">Top quality</span></div>
        <div class="metric-mid"><div class="value">${leaders.quality ? `${leaders.quality.qualityScore.toFixed(1)}/5` : '—'}</div></div>
        <div class="metric-foot">
          <span title="${esc(leaders.quality?.model || '')}"><strong>${esc(leaders.quality ? leaders.quality.model : 'No scores yet')}</strong></span>
          <span>${leaders.quality ? `${leaders.quality.runs} runs` : 'run Arena or Judge'}</span>
        </div>
      </div>`;

  const valueVal = leaders.bestValue
    ? leaders.bestValue.costPerSuccess > 0
      ? usd(leaders.bestValue.costPerSuccess)
      : compact(leaders.bestValue.tokensPerSuccess)
    : '—';
  const valueUnit = leaders.bestValue
    ? leaders.bestValue.costPerSuccess > 0
      ? '/ pass'
      : 'tok / pass'
    : 'no passing runs';

  const podiumHtml = `<div class="grid">
    <div class="metric">
      <div class="metric-head"><span class="metric-label">#1 Overall</span></div>
      <div class="metric-mid"><div class="value">${leaders.overall ? leaders.overall.score.toFixed(1) : '—'}</div></div>
      <div class="metric-foot">
        <span title="${esc(leaders.overall?.model || '')}"><strong>${esc(leaders.overall ? leaders.overall.model : 'No runs yet')}</strong></span>
        <span>${leaders.overall ? `${leaders.overall.passRate.toFixed(0)}% pass · ${leaders.overall.runs}r` : ''}</span>
      </div>
    </div>
    ${top2Card}
    <div class="metric">
      <div class="metric-head"><span class="metric-label">Fastest passing</span></div>
      <div class="metric-mid"><div class="value">${leaders.fastest ? esc(fmtDur(leaders.fastest.medianDurationMs)) : '—'}</div></div>
      <div class="metric-foot">
        <span title="${esc(leaders.fastest?.model || '')}"><strong>${esc(leaders.fastest ? leaders.fastest.model : 'No passing runs')}</strong></span>
        <span>${leaders.fastest ? `median (${leaders.fastest.runs}r)` : ''}</span>
      </div>
    </div>
    <div class="metric">
      <div class="metric-head"><span class="metric-label">Best value</span></div>
      <div class="metric-mid"><div class="value">${esc(valueVal)}</div></div>
      <div class="metric-foot">
        <span title="${esc(leaders.bestValue?.model || '')}"><strong>${esc(leaders.bestValue ? leaders.bestValue.model : 'No passing runs')}</strong></span>
        <span>${esc(valueUnit)}</span>
      </div>
    </div>
  </div>`;

  const rowsHtml = entries
    .map((e, idx) => {
      const rank = idx + 1;
      const rankCls = rank <= 3 ? `hs-rank rank-${rank}` : 'hs-rank';
      const qualSub = [];
      if (e.avgArenaScore !== null) qualSub.push(`Arena ${e.avgArenaScore.toFixed(1)}`);
      if (e.avgJudgeScore !== null) qualSub.push(`AI ${e.avgJudgeScore.toFixed(1)}`);
      if (e.avgHumanScore !== null) qualSub.push(`★ ${e.avgHumanScore.toFixed(1)}`);
      const agentBadges = e.agents
        .map((ag) => `<span class="pill-badge ${esc(ag)}">${esc(ag)}</span>`)
        .join(' ');
      const settingBadges = e.settingsTags.length
        ? `<div class="setting-chips">${e.settingsTags.map((t) => `<span class="setting-chip ${t.startsWith('rtk:') ? 'rtk' : t.startsWith('graphify:') ? 'graphify' : ''}">${esc(t)}</span>`).join('')}</div>`
        : '';
      const passCls = e.passRate >= 80 ? 'copilot' : e.passRate >= 50 ? 'warn' : 'fail';
      const openAttr = e.hasExplicitModel
        ? `data-hs-open-model="${esc(e.model)}"`
        : `data-hs-open-query="${esc(e.agents[0] || '')}"`;

      return `<tr class="hs-row">
        <td class="num"><span class="${rankCls}">#${rank}</span></td>
        <td>
          <div class="hs-model-cell">
            <strong class="mono">${esc(e.model)}</strong>
            ${agentBadges}
          </div>
          ${settingBadges}
        </td>
        <td class="num">
          <div class="hs-score-cell">
            <strong class="mono">${e.score.toFixed(1)}</strong>
            <span class="hs-score-bar" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, e.score)).toFixed(1)}%"></i></span>
          </div>
        </td>
        <td class="num">
          <span class="pill-badge ${passCls}">${e.passRate !== null ? `${e.passRate.toFixed(0)}%` : '—'}</span>
          <span class="delta-sub">${e.passedRuns}/${e.runs}</span>
        </td>
        <td class="num">
          ${
            e.arenaBattles > 0
              ? `<span class="pill-badge ${e.arenaWinRate >= 50 ? 'copilot' : ''}">${e.arenaWinRate.toFixed(0)}%</span>
                 <span class="delta-sub">${e.arenaWins}/${e.arenaBattles} wins</span>`
              : '<span class="muted">—</span>'
          }
        </td>
        <td class="num">
          ${
            e.qualityScore !== null
              ? `<strong class="mono">${e.qualityScore.toFixed(1)}/5</strong>
                 <span class="delta-sub">${esc(qualSub.join(' · '))}</span>`
              : '<span class="muted">—</span>'
          }
        </td>
        <td class="num mono">${e.medianDurationMs !== null ? esc(fmtDur(e.medianDurationMs)) : '—'}</td>
        <td class="num">
          <span class="mono">${e.medianTokens !== null ? esc(compact(e.medianTokens)) : '—'}</span>
          ${e.tokensPerSuccess !== null ? `<span class="delta-sub">${esc(compact(e.tokensPerSuccess))}/pass</span>` : ''}
        </td>
        <td class="num">
          <span class="cost-strong mono">${esc(fmtCredits(e.creditsPerSuccess))}</span>
          ${e.medianCredits !== null ? `<span class="delta-sub">${esc(fmtCredits(e.medianCredits))} med</span>` : ''}
        </td>
        <td class="num">
          <span class="cost-strong mono">${e.costPerSuccess !== null ? esc(usd(e.costPerSuccess)) : '—'}</span>
          ${e.medianCostUsd !== null ? `<span class="delta-sub">${esc(usd(e.medianCostUsd))} med</span>` : ''}
        </td>
        <td class="num">
          <span class="mono">${fmt(e.runs)}</span>
          <span class="delta-sub">${e.experiments} exp</span>
        </td>
        <td><button type="button" class="mini-btn" ${openAttr} title="View experiments with ${esc(e.model)}">Runs →</button></td>
      </tr>`;
    })
    .join('');

  const bodyHtml =
    !totalEntries && !hasFilters
      ? `<div class="empty" style="margin-top:14px">
        ${project ? `No completed experiment runs for <strong>${esc(projectName(project))}</strong> yet.` : 'No completed experiment runs yet.'}
        <div style="margin-top:10px"><button type="button" class="mini-btn accent" data-go-tab="experiments">Go to Experiments →</button></div>
      </div>`
      : !entries.length
        ? `<p class="muted" style="margin-top:12px">No models match current highscore filters. <button type="button" class="mini-btn" style="margin-left:6px" data-hs-clear="1">Clear filters</button></p>`
        : `<div class="scroll" style="margin-top:12px">
          <table>
            <thead>
              <tr>
                <th class="num">#</th>
                ${sortTh('highscores', 'model', ui.hsGroupBy === 'config' ? 'Model & Settings' : 'Model', { num: false })}
                ${sortTh('highscores', 'score', 'Score', { title: 'Weighted score: 45% pass rate, 30% quality (Arena/Judge/Stars), 15% arena win rate, 10% efficiency' })}
                ${sortTh('highscores', 'passRate', 'Pass %')}
                ${sortTh('highscores', 'arenaWinRate', 'Arena')}
                ${sortTh('highscores', 'quality', 'Quality')}
                ${sortTh('highscores', 'duration', 'Time (med)')}
                ${sortTh('highscores', 'tokens', 'Tokens (med)')}
                ${sortTh('highscores', 'credits', 'Credits / pass', { title: 'Copilot plan credits per passing run (median shown below)' })}
                ${sortTh('highscores', 'cost', 'Cost / pass')}
                ${sortTh('highscores', 'runs', 'Runs')}
                <th></th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>`;

  return `${podiumHtml}
    <div class="panel">
      <div class="exp-top-bar">
        <div>
          <h2>Experiment Highscores (${entries.length})</h2>
          <div class="panel-sub">Aggregated across ${totalExperiments} experiment${totalExperiments === 1 ? '' : 's'} · ${fmt(totalRuns)} completed run${totalRuns === 1 ? '' : 's'} · click any column header to sort.</div>
        </div>
        <div class="seg" role="group" aria-label="Leaderboard grouping">
          <button type="button" class="${ui.hsGroupBy === 'model' ? 'active' : ''}" data-hs-group="model">By model</button>
          <button type="button" class="${ui.hsGroupBy === 'config' ? 'active' : ''}" data-hs-group="config">Model + settings</button>
        </div>
      </div>

      <div class="exp-filter-bar">
        <div class="exp-search-row">
          <input
            id="hs-search"
            type="search"
            value="${esc(ui.hsSearch)}"
            placeholder="Filter models, agents, settings, experiments…"
            aria-label="Filter highscores"
          />
          <div class="seg" role="group" aria-label="Experiment type filter">
            <button type="button" class="${ui.hsMode === 'all' ? 'active' : ''}" data-hs-mode="all">All</button>
            <button type="button" class="${ui.hsMode === 'ab' ? 'active' : ''}" data-hs-mode="ab">A/B</button>
            <button type="button" class="${ui.hsMode === 'replay' ? 'active' : ''}" data-hs-mode="replay">PR Replay</button>
          </div>
          <div class="seg" role="group" aria-label="Minimum completed runs">
            ${[1, 2, 3, 5]
              .map(
                (n) =>
                  `<button type="button" class="${ui.hsMinRuns === n ? 'active' : ''}" data-hs-min-runs="${n}" title="Require at least ${n} completed run${n === 1 ? '' : 's'}">${n}+ runs</button>`
              )
              .join('')}
          </div>
          <label class="hs-check">
            <input type="checkbox" id="hs-scored-only" ${ui.hsScoredOnly ? 'checked' : ''} />
            <span>Scored only</span>
          </label>
          ${
            hasFilters
              ? `<span class="exp-filter-count mono">${entries.length}/${totalEntries} shown</span>
                 <button type="button" class="mini-btn" data-hs-clear="1">Clear</button>`
              : ''
          }
        </div>
        ${agentPills}
      </div>

      ${bodyHtml}
      <p class="muted" style="margin-top:10px">Score (0–100) weights available signals: 45% pass rate · 30% quality (Arena / Blind Judge / Manual ★) · 15% Arena win rate · 10% relative cost/token efficiency. Original PR reference runs are excluded from model entries.</p>
    </div>`;
}

function sortedFilteredSessions(sessions) {
  const q = ui.sessionSearch.trim().toLowerCase();
  const filtered = q
    ? sessions.filter(
        (s) =>
          (s.project || '').toLowerCase().includes(q) ||
          (s.title || '').toLowerCase().includes(q) ||
          (s.branch || '').toLowerCase().includes(q) ||
          modelOf(s).toLowerCase().includes(q) ||
          (s.provider || '').toLowerCase().includes(q) ||
          (s.strategy || '').toLowerCase().includes(q) ||
          (s.task || '').toLowerCase().includes(q)
      )
    : sessions;

  const { key, dir } = ui.sorts.sessions;
  return filtered.toSorted((a, b) => {
    let cmp = 0;
    if (key === 'provider') cmp = compareText(a.provider || 'codex', b.provider || 'codex', dir);
    else if (key === 'project')
      cmp = compareText(projectName(a.project), projectName(b.project), dir);
    else if (key === 'model') cmp = compareText(modelOf(a), modelOf(b), dir);
    else if (key === 'tokens') cmp = (a.visibleStats.total - b.visibleStats.total) * dir;
    else if (key === 'credits')
      cmp = compareNullable(a.visibleStats.credits, b.visibleStats.credits, dir);
    else if (key === 'cost') cmp = (a.visibleStats.cost - b.visibleStats.cost) * dir;
    else if (key === 'turns') cmp = (a.visibleTurns - b.visibleTurns) * dir;
    else if (key === 'perTurn') {
      const pa = a.visibleTurns ? a.visibleStats.total / a.visibleTurns : 0;
      const pb = b.visibleTurns ? b.visibleStats.total / b.visibleTurns : 0;
      cmp = (pa - pb) * dir;
    } else if (key === 'cache')
      cmp = compareNullable(a.visibleStats.cacheRate, b.visibleStats.cacheRate, dir);
    else if (key === 'strategy')
      cmp =
        compareText(a.strategy || 'Untagged', b.strategy || 'Untagged', dir) ||
        compareText(a.task || '', b.task || '', dir);
    else cmp = ((a.started || 0) - (b.started || 0)) * dir;
    return cmp || (b.started || 0) - (a.started || 0);
  });
}

function renderSessionRows(sessions) {
  const now = Date.now();
  const list = sortedFilteredSessions(sessions);
  if (!list.length) return '<tr><td colspan="13" class="empty">No matching sessions.</td></tr>';
  return list
    .map((s) => {
      const prov = s.provider || 'codex';
      const active = now - s.lastEventTime <= 15 * 60 * 1000;
      const perTurn = s.visibleTurns ? s.visibleStats.total / s.visibleTurns : 0;
      const outcomeTag =
        s.outcome && s.outcome !== 'unknown'
          ? ` <span class="pill-badge ${s.outcome === 'pass' ? 'copilot' : 'warn'}">${esc(s.outcome)}</span>`
          : '';
      const revTag = s.revision
        ? ` <small class="mono" title="Captured ${esc(s.revision.captured)}">${esc(s.revision.hash.slice(0, 8))}</small>`
        : '';
      return `<tr class="session-row ${active ? 'is-active' : ''}" data-xray="${esc(s.id)}">
      <td class="mono">${esc(fmtDate(s.started))}</td>
      <td><span class="pill-badge ${esc(prov)}">${esc(prov)}</span></td>
      <td class="path" title="${esc(s.title ? `${s.title}\n${s.project}` : s.project)}">${esc(projectName(s.project))}${s.title ? `<span class="sess-sub">${esc(s.title)}</span>` : s.branch ? `<span class="sess-sub mono">${esc(s.branch)}</span>` : ''}</td>
      <td class="path mono" title="${esc(modelOf(s))}">${esc(modelOf(s))}</td>
      <td>${rowSparkSvg(s.visible)}</td>
      <td class="num">${esc(compact(s.visibleStats.total))}</td>
      <td class="num cost-strong">${esc(fmtCredits(s.visibleStats.credits))}</td>
      <td class="num cost-strong">${esc(usd(s.visibleStats.cost))}</td>
      <td class="num">${fmt(s.visibleTurns)}</td>
      <td class="num">${esc(compact(perTurn))}</td>
      <td class="num">${s.visibleStats.cacheRate !== null ? s.visibleStats.cacheRate.toFixed(0) + '%' : '—'}</td>
      <td class="path">${esc(s.strategy || 'Untagged')}${revTag}${s.task ? ` · <small class="mono">${esc(s.task)}</small>` : ''}${outcomeTag}</td>
      <td><button type="button" class="sm" data-edit="${esc(s.id)}">Label</button></td>
    </tr>`;
    })
    .join('');
}

function sessionsView(sel) {
  return `<div class="panel">
    <div class="sessions-bar">
      <div>
        <h2>Sessions (${sel.sessions.length})</h2>
        <div class="panel-sub">Click any row to open Session X-Ray (per-prompt cost, context growth, files touched &amp; VS Code links).</div>
      </div>
      <input id="session-search" type="search" value="${esc(ui.sessionSearch)}" placeholder="Filter title, project, branch, model, strategy…">
    </div>
    <div class="scroll">
      <table>
        <thead><tr>
          ${sortTh('sessions', 'started', 'Started', { num: false })}
          ${sortTh('sessions', 'provider', 'Provider', { num: false })}
          ${sortTh('sessions', 'project', 'Project', { num: false })}
          ${sortTh('sessions', 'model', 'Model', { num: false })}
          <th>Shape</th>
          ${sortTh('sessions', 'tokens', 'Tokens')}
          ${sortTh('sessions', 'credits', 'Credits', { title: 'Copilot plan credits reported by VS Code / Copilot CLI' })}
          ${sortTh('sessions', 'cost', 'Est. $')}
          ${sortTh('sessions', 'turns', 'Turns')}
          ${sortTh('sessions', 'perTurn', 'Tok/Turn')}
          ${sortTh('sessions', 'cache', 'Cache')}
          ${sortTh('sessions', 'strategy', 'Strategy / Task', { num: false })}
          <th></th>
        </tr></thead>
        <tbody id="sessions-tbody">${renderSessionRows(sel.sessions)}</tbody>
      </table>
    </div>
  </div>`;
}

function renderXrayChart(xray) {
  const pts = xray.points;
  if (!pts.length) return '<div class="empty">No token events recorded in this session.</div>';

  const W = 620,
    H = 178,
    padT = 16,
    padB = 8,
    plotH = H - padT - padB;
  const n = pts.length;
  const cumulative = ui.xrayMode === 'cumulative';
  const max = Math.max(1, ...pts.map((p) => (cumulative ? p.cumTotal : p.total)));
  const xs = pts.map((_, i) => (n === 1 ? W / 2 : Number(((i / (n - 1)) * W).toFixed(2))));
  const ys = (v) => Number((padT + plotH * (1 - v / max)).toFixed(2));

  const grid = [0.25, 0.5, 0.75, 1]
    .map(
      (f) =>
        `<line x1="0" x2="${W}" y1="${ys(max * f)}" y2="${ys(max * f)}" stroke="var(--border)" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"/>`
    )
    .join('');

  let layersHtml = '';
  if (cumulative) {
    const linePts = pts.map((p, i) => `${xs[i]},${ys(p.cumTotal)}`).join(' ');
    const areaPts = `0,${H - padB} ${linePts} ${xs.at(-1)},${H - padB}`;
    layersHtml = `<polygon points="${areaPts}" fill="var(--accent)" fill-opacity="0.18"/>
      <polyline points="${linePts}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`;
  } else if (n <= 40) {
    const bw = Math.max(4, Math.min(22, (W / n) * 0.72));
    layersHtml = pts
      .map((p, i) => {
        const cx = n === 1 ? W / 2 : (i + 0.5) * (W / n);
        let yCursor = H - padB;
        return SERIES.map(([, color, fn]) => {
          const val = fn(p);
          if (!val) return '';
          const h = Math.max(1, (val / max) * plotH);
          yCursor -= h;
          return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${yCursor.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${color}" fill-opacity="0.88"/>`;
        }).join('');
      })
      .join('');
  } else {
    let base = pts.map(() => 0);
    const layers = [];
    for (const [, color, fn] of SERIES) {
      const vals = pts.map(fn);
      const top = vals.map((v, i) => base[i] + v);
      if (vals.some((v) => v > 0)) {
        const topPts = top.map((v, i) => `${xs[i]},${ys(v)}`).join(' ');
        const botPts = base
          .map((v, i) => `${xs[i]},${ys(v)}`)
          .toReversed()
          .join(' ');
        layers.push(
          `<polygon points="${topPts} ${botPts}" fill="${color}" fill-opacity="0.28"/><polyline points="${topPts}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke"/>`
        );
      }
      base = top;
    }
    layersHtml = layers.join('');
  }

  const posX = (i) => (cumulative || n > 40 ? xs[i] : n === 1 ? W / 2 : (i + 0.5) * (W / n));

  const switchMarkers = xray.switches
    .map((sw) => {
      const x = posX(sw.index);
      return `<line x1="${x}" x2="${x}" y1="${padT}" y2="${H - padB}" stroke="var(--amber)" stroke-width="1.2" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>
      <circle cx="${x}" cy="${padT}" r="3" fill="var(--amber)"/>`;
    })
    .join('');

  const peakMarker =
    !cumulative && xray.peakInput.index >= 0
      ? `<circle cx="${posX(xray.peakInput.index)}" cy="${ys(pts[xray.peakInput.index].total)}" r="3.5" fill="var(--blue)" stroke="var(--bg)" stroke-width="1.5"/>`
      : '';

  const slices = pts
    .map((p, i) => {
      const xi = posX(i);
      const x0 = i === 0 ? 0 : (posX(i - 1) + xi) / 2;
      const x1 = i === n - 1 ? W : (xi + posX(i + 1)) / 2;
      const hid = registerHud(
        {
          title: `Event #${p.index} · ${fmtTime(p.time)}`,
          subtitle: p.model + (p.switched ? ' (switched)' : ''),
          stats: p,
          foot: `Cum: ${compact(p.cumTotal)} · est. ${usd(p.cost)}`
        },
        'd'
      );
      return `<g class="slice" data-hud="${hid}"><line class="guide" x1="${xi}" x2="${xi}" y1="${padT}" y2="${H - padB}" vector-effect="non-scaling-stroke"/><rect class="hit" x="${x0.toFixed(2)}" y="0" width="${Math.max(1, x1 - x0).toFixed(2)}" height="${H}"/></g>`;
    })
    .join('');

  return `<div class="xray-chart">
    <span class="axis-max">${esc(compact(max))}</span>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Session context growth chart">${grid}${layersHtml}${switchMarkers}${peakMarker}${slices}</svg>
  </div>
  <div class="axis-row"><span>#1 · ${esc(fmtTime(pts[0].time))}</span><span>${n} events</span><span>#${n} · ${esc(fmtTime(pts.at(-1).time))}</span></div>`;
}

const IMG_CHIP_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><circle cx="6" cy="6.2" r="1.1"/><path d="M14 11l-3.2-3.2a1 1 0 0 0-1.4 0L4.5 12.7"/></svg>';

function promptAttachmentUrl(sessionId, attIndex) {
  return `/api/session/attachment?id=${encodeURIComponent(sessionId)}&att=${encodeURIComponent(attIndex)}`;
}

function renderPromptInlineImage(imgKey, src, name) {
  return `<div class="prompt-img-inline" data-prompt-img-box="${esc(imgKey)}">
    <button type="button" class="prompt-img-zoom" data-img-zoom-src="${esc(src)}" data-img-zoom-name="${esc(name)}" title="Click to view full size">
      <img src="${esc(src)}" alt="${esc(name)}" loading="lazy" data-prompt-img-el="1" />
    </button>
  </div>`;
}

function renderPreviewHtml(preview, session) {
  if (!preview) return '<div class="muted mono">Reading local session log…</div>';
  if (preview.error) return `<div class="muted">Preview unavailable: ${esc(preview.error)}</div>`;
  if (preview.missing)
    return '<div class="muted">Original log file no longer on disk (stats preserved in SQLite).</div>';

  const files = preview.files || [];
  const prompts = preview.prompts || [];
  if (!files.length && !prompts.length) {
    if (session?.provider === 'cursor') {
      return '<div class="muted">Cursor keeps the latest context size for this chat. Prompt text is not imported.</div>';
    }
    return '<div class="muted">No user prompts or file edits recorded in this log.</div>';
  }

  const filesHtml = files.length
    ? `<div class="muted mono" style="margin-bottom:6px">FILES TOUCHED (${files.length}) · click to open in VS Code</div>
       <div class="file-chips">${files
         .map((f) => {
           const href = vscodeUrl(f.path);
           const label = shortRel(f.path, session.project);
           const cls = `file-chip ${f.op === 'create' ? 'created' : ''}`;
           return href
             ? `<a class="${cls}" href="${esc(href)}" title="${esc(f.path)}">${esc(label)} <span class="cnt">×${f.count}</span></a>`
             : `<span class="${cls}" title="${esc(f.path)}">${esc(label)} <span class="cnt">×${f.count}</span></span>`;
         })
         .join('')}</div>`
    : '';

  const attributed = attributePromptCosts(prompts, session.events || []);
  const maxPromptCost = Math.max(0.0001, ...attributed.items.map((p) => p.cost));
  const topPromptIdx =
    attributed.items.length >= 2
      ? attributed.items.reduce((best, p) => (p.cost > best.cost ? p : best), attributed.items[0])
          .index
      : -1;

  const promptsHtml = attributed.items.length
    ? `<div class="muted mono" style="margin-bottom:6px">USER PROMPTS &amp; COST (${preview.promptCount || attributed.items.length}${preview.promptCount > attributed.items.length ? `, showing first ${attributed.items.length}` : ''})</div>
       <div class="prompt-list">${attributed.items
         .map((p) => {
           const isTop = p.index === topPromptIdx && p.cost > 0;
           const barPct = p.cost > 0 ? Math.max(3, (p.cost / maxPromptCost) * 100) : 0;
           const meta =
             p.calls > 0
               ? `<span class="prompt-cost">${esc(usd(p.cost))}</span><span>${esc(compact(p.total))}</span><span>${p.calls} ${p.calls === 1 ? 'call' : 'calls'}</span>${p.input && p.cached ? `<span>${p.cacheRate.toFixed(0)}% cache</span>` : ''}`
               : '<span>no usage logged</span>';
           const imgs = p.images || [];
           const chipsHtml = imgs.length
             ? `<div class="prompt-imgs">${imgs
                 .map((img) => {
                   const imgKey = `${session.id}:${img.index}`;
                   const src = promptAttachmentUrl(session.id, img.index);
                   const open = ui.expandedPromptImages.has(imgKey);
                   return `<button type="button" class="prompt-img-chip ${open ? 'active' : ''}" data-prompt-img="${esc(imgKey)}" data-prompt-img-src="${esc(src)}" data-prompt-img-name="${esc(img.name)}" aria-expanded="${open ? 'true' : 'false'}" title="Click to toggle inline screenshot">${IMG_CHIP_ICON}<span class="prompt-img-name">${esc(img.name)}</span></button>`;
                 })
                 .join('')}</div>`
             : '';
           const openPreviewsHtml = imgs.length
             ? `<div class="prompt-img-previews">${imgs
                 .filter((img) => ui.expandedPromptImages.has(`${session.id}:${img.index}`))
                 .map((img) =>
                   renderPromptInlineImage(
                     `${session.id}:${img.index}`,
                     promptAttachmentUrl(session.id, img.index),
                     img.name
                   )
                 )
                 .join('')}</div>`
             : '';
           return `<div class="prompt-item ${isTop ? 'top-cost' : ''}">
           <div class="prompt-head">
             <span class="p-idx">#${p.index}${p.time ? ' · ' + esc(fmtTime(p.time)) : ''}${isTop ? ' · priciest' : ''}</span>
             <span class="prompt-meta">${meta}</span>
           </div>
           ${p.text ? `<div class="p-txt">${esc(p.text)}</div>` : ''}
           ${chipsHtml}
           ${openPreviewsHtml}
           ${barPct ? `<div class="prompt-bar"><i style="width:${barPct.toFixed(1)}%"></i></div>` : ''}
         </div>`;
         })
         .join('')}</div>`
    : '';

  return filesHtml + promptsHtml;
}

async function loadSessionPreview(session) {
  const cacheKey = `${session.id}:${session.events.length}`;
  if (previewCache.has(cacheKey)) return;
  try {
    const r = await fetch(`/api/session/preview?id=${encodeURIComponent(session.id)}`);
    const data = r.ok ? await r.json() : { error: `HTTP ${r.status}` };
    previewCache.set(cacheKey, data);
    if (!data.error) lastSessionPreview.set(session.id, data);
    if (ui.drawerSessionId !== session.id) return;
    const box = $('drawer-preview');
    if (box) {
      const prevPromptScroll = box.querySelector('.prompt-list')?.scrollTop ?? 0;
      box.innerHTML = renderPreviewHtml(data, session);
      const nextPrompt = box.querySelector('.prompt-list');
      if (nextPrompt && prevPromptScroll) nextPrompt.scrollTop = prevPromptScroll;
    }
    if (data.title && !session.title) {
      const h2 = $('drawer-title');
      if (h2) h2.textContent = data.title;
    }
    if (data.branch && !session.branch) {
      const eb = document.querySelector('#drawer .eyebrow');
      if (eb && !eb.querySelector('.branch-pill')) {
        eb.insertAdjacentHTML(
          'beforeend',
          `<span class="branch-pill">⎇ ${esc(data.branch)}</span>`
        );
      }
    }
  } catch (err) {
    previewCache.set(cacheKey, { error: err.message });
    if (ui.drawerSessionId === session.id) {
      const box = $('drawer-preview');
      if (box) box.innerHTML = renderPreviewHtml({ error: err.message }, session);
    }
  }
}

function extractFilesFromPatch(patch) {
  if (!patch) return [];
  const chunks = String(patch).split(/(?=^diff --git )/m);
  const files = [];
  for (const chunk of chunks) {
    const m = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    if (!m) continue;
    const isNew = /\nnew file mode /.test(chunk);
    const isDel = /\ndeleted file mode /.test(chunk);
    const isRen = /\nrename from /.test(chunk);
    let added = 0;
    let deleted = 0;
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) deleted++;
    }
    files.push({
      path: m[2],
      status: isNew ? 'A' : isDel ? 'D' : isRen ? 'R' : 'M',
      added,
      deleted
    });
  }
  return files;
}

function renderDiffHtml(patch) {
  if (!patch) return '<div class="empty">No file changes recorded yet.</div>';
  let fileIdx = 0;
  const lines = patch.split(/\r?\n/).map((line) => {
    const isDiffHdr = line.startsWith('diff --git ');
    const cls =
      isDiffHdr || line.startsWith('+++') || line.startsWith('---')
        ? 'hdr'
        : line.startsWith('@@')
          ? 'hunk'
          : line.startsWith('+')
            ? 'add'
            : line.startsWith('-')
              ? 'del'
              : '';
    const anchor = isDiffHdr ? ` id="diff-file-${fileIdx++}"` : '';
    return `<span class="diff-line ${cls}"${anchor}>${esc(line)}</span>`;
  });
  return `<div class="diff-box">${lines.join('')}</div>`;
}

function renderChangedFilesList(files) {
  if (!files?.length) return '';
  return `<div class="xray-files-list">
    <div class="xray-files-head">Changed files (${files.length})</div>
    ${files
      .map(
        (f, idx) => `<button type="button" class="xray-file-row" data-jump-file="${idx}">
          <span class="xray-file-st st-${esc(f.status || 'M')}">${esc(f.status || 'M')}</span>
          <span class="xray-file-path mono">${esc(f.path)}</span>
          <span class="xray-file-stat mono"><span class="positive">+${f.added || 0}</span> <span class="negative">-${f.deleted || 0}</span></span>
        </button>`
      )
      .join('')}
  </div>`;
}

function traceMatchesFilter(ev, filter) {
  if (filter === 'all') return true;
  if (filter === 'tools') return ev.kind === 'tool_call';
  if (filter === 'files') {
    return (
      (ev.filePaths && ev.filePaths.length > 0) ||
      /(?:edit|write|create|patch|replace|file_change|delete)/i.test(ev.tool || '')
    );
  }
  if (filter === 'errors') return ev.status === 'error';
  return true;
}

function renderTraceItemHtml(ev, runId = ui.drawerRunId) {
  const isRunning = ev.status === 'running';
  const isError = ev.status === 'error';
  const badgeCls = isRunning ? 'running' : isError ? 'fail' : ev.kind === 'phase' ? 'copilot' : '';
  const toolTag =
    ev.tool || (ev.kind === 'message' ? 'assistant' : ev.kind === 'phase' ? 'phase' : 'call');
  const filePills = ev.filePaths?.length
    ? `<div class="xray-trace-files">${ev.filePaths.map((p) => `<span class="xray-trace-file mono">${esc(p)}</span>`).join('')}</div>`
    : '';
  const hasDetail = Boolean(ev.detail || ev.output);
  const traceKey = `xray-trace:${runId || ''}:${ev.seq}`;
  const detailsHtml = hasDetail
    ? `<details class="xray-trace-details" data-details-key="${esc(traceKey)}"${detailsOpenAttr(traceKey)}>
        <summary>${ev.output ? 'View input &amp; output' : 'View details'}</summary>
        ${ev.detail ? `<div class="xray-trace-sub">Input / Args</div><pre>${esc(ev.detail)}</pre>` : ''}
        ${ev.output ? `<div class="xray-trace-sub">Output</div><pre>${esc(ev.output)}</pre>` : ''}
      </details>`
    : '';
  return `<div class="xray-trace-item kind-${esc(ev.kind)} ${isRunning ? 'is-running' : ''} ${isError ? 'is-error' : ''}" data-trace-seq="${ev.seq}">
    <div class="xray-trace-top">
      <div class="xray-trace-left">
        <span class="xray-trace-time mono">+${esc(fmtDur(ev.elapsedMs || 0))}</span>
        <span class="pill-badge ${badgeCls}">${isRunning ? '<i class="pulse-dot inline"></i>' : ''}${esc(toolTag)}</span>
        <span class="xray-trace-summary">${esc(ev.summary || toolTag)}</span>
      </div>
      <div class="xray-trace-right mono">
        ${ev.durationMs != null ? `<span class="muted">${ev.durationMs < 1000 ? `${ev.durationMs}ms` : fmtDur(ev.durationMs)}</span>` : ''}
        ${isError ? '<span class="pill-badge fail">ERR</span>' : isRunning ? '<span class="muted">running…</span>' : ''}
      </div>
    </div>
    ${filePills}
    ${detailsHtml}
  </div>`;
}

function mergeTraceEvents(existing, incoming) {
  if (!incoming?.length) return existing || [];
  const bySeq = new Map((existing || []).map((e) => [e.seq, e]));
  for (const ev of incoming) {
    bySeq.set(ev.seq, ev);
  }
  return [...bySeq.values()].toSorted((a, b) => a.seq - b.seq).slice(-400);
}

const pendingLiveSnapshots = new Set();

async function loadLiveRunSnapshot(runId, { silent = false } = {}) {
  if (pendingLiveSnapshots.has(runId)) return;
  pendingLiveSnapshots.add(runId);
  const prev = liveRunSnapshots.get(runId);
  const includeDiff = ui.runDrawerTab === 'diff';
  try {
    const r = await fetch(
      `/api/experiments/runs/${encodeURIComponent(runId)}/live${includeDiff ? '' : '?diff=0'}`
    );
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.live) {
      const mergedEvents = mergeTraceEvents(prev?.events || [], data.events || []);
      liveRunSnapshots.set(runId, {
        ...data,
        events: mergedEvents,
        fetchedAt: Date.now()
      });
      ui.expLiveRuns.set(runId, {
        runId: data.runId,
        experimentId: data.experimentId,
        variantId: data.variantId,
        variantLabel: data.variantLabel,
        repeatIndex: data.repeatIndex,
        agent: data.agent,
        model: data.model,
        phase: data.phase,
        startedAt: data.startedAt,
        elapsedMs: data.elapsedMs,
        counters: data.counters,
        diffStats: data.diffStats,
        filesChanged: data.files || [],
        latestSummary: data.latestSummary,
        eventCount: mergedEvents.length
      });
      if (ui.drawerRunId === runId && !silent) renderRunDrawer();
      else if (ui.drawerRunId === runId) patchOpenRunDrawerDiff(runId);
    } else if (data.run) {
      liveRunSnapshots.delete(runId);
      ui.expLiveRuns.delete(runId);
      runDetailCache.set(runId, data.run);
      if (ui.drawerRunId === runId) renderRunDrawer();
    }
  } catch (err) {
    if (!prev && ui.drawerRunId === runId) {
      runDetailCache.set(runId, { error: err.message });
      renderRunDrawer();
    }
  } finally {
    pendingLiveSnapshots.delete(runId);
    if (
      !includeDiff &&
      ui.drawerRunId === runId &&
      ui.runDrawerTab === 'diff' &&
      liveRunSnapshots.has(runId)
    ) {
      void loadLiveRunSnapshot(runId, { silent: true });
    }
  }
}

async function loadRunDetail(runId) {
  if (ui.expLiveRuns.has(runId)) {
    return loadLiveRunSnapshot(runId);
  }
  try {
    const r = await fetch(`/api/experiments/runs/${encodeURIComponent(runId)}`);
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    const data = await r.json();
    runDetailCache.set(runId, data.run);
    if (data.run?.status === 'running') {
      if (ui.drawerRunId === runId) ui.runDrawerTab = 'activity';
      await loadLiveRunSnapshot(runId);
      return;
    }
    if (ui.drawerRunId === runId) renderDrawer();
  } catch (err) {
    runDetailCache.set(runId, { error: err.message });
    if (ui.drawerRunId === runId) renderDrawer();
  }
}

function scheduleLiveDiffRefresh(runId) {
  if (ui.drawerRunId !== runId) return;
  if (liveDiffRefreshTimer) return;
  liveDiffRefreshTimer = setTimeout(() => {
    liveDiffRefreshTimer = null;
    if (ui.drawerRunId === runId && ui.expLiveRuns.has(runId)) {
      void loadLiveRunSnapshot(runId, { silent: true });
    }
  }, 1800);
}

function findRunSummaryById(runId) {
  for (const exp of expState.experiments || []) {
    const found = (exp.runs || []).find((r) => r.id === runId);
    if (found) return { exp, run: found };
  }
  return { exp: null, run: null };
}

function patchOpenRunDrawerDiff(runId) {
  if (ui.drawerRunId !== runId || ui.runDrawerTab !== 'diff') return;
  const snap = liveRunSnapshots.get(runId);
  const wrap = $('xray-diff-wrap');
  if (!snap || !wrap) return;
  const diffBox = wrap.querySelector('.diff-box');
  const prevScroll = diffBox?.scrollTop ?? 0;
  wrap.innerHTML = `${renderChangedFilesList(snap.files || [])}${renderDiffHtml(snap.diff?.patch || '')}`;
  const nextBox = wrap.querySelector('.diff-box');
  if (nextBox && prevScroll) nextBox.scrollTop = prevScroll;
  const tabBtn = document.querySelector('[data-run-tab="diff"]');
  if (tabBtn) tabBtn.textContent = `Files & Diff (${snap.diff?.files ?? snap.files?.length ?? 0})`;
}

function detailsOpenAttr(key, defaultOpen = false) {
  const open = ui.detailsOpen.has(key) ? Boolean(ui.detailsOpen.get(key)) : defaultOpen;
  return open ? ' open' : '';
}

function captureDetailsState(root) {
  const savedScrolls = new Map();
  if (!root) return savedScrolls;
  for (const det of root.querySelectorAll('details[data-details-key]')) {
    const key = det.dataset.detailsKey;
    ui.detailsOpen.set(key, det.open);
    if (det.open) {
      const scrolls = [...det.querySelectorAll('pre')].map((pre) => ({
        top: pre.scrollTop,
        left: pre.scrollLeft
      }));
      if (scrolls.some((s) => s.top || s.left)) savedScrolls.set(key, scrolls);
    }
  }
  return savedScrolls;
}

function restoreDetailsState(root, savedScrolls) {
  if (!root) return;
  for (const det of root.querySelectorAll('details[data-details-key]')) {
    const key = det.dataset.detailsKey;
    if (ui.detailsOpen.has(key)) {
      const wantOpen = Boolean(ui.detailsOpen.get(key));
      if (det.open !== wantOpen) det.open = wantOpen;
    }
    const scrolls = savedScrolls?.get(key);
    if (det.open && scrolls) {
      const pres = det.querySelectorAll('pre');
      for (let i = 0; i < scrolls.length && i < pres.length; i++) {
        if (scrolls[i].top) pres[i].scrollTop = scrolls[i].top;
        if (scrolls[i].left) pres[i].scrollLeft = scrolls[i].left;
      }
    }
  }
}

function captureDetailsPreScrolls(itemEl) {
  const det = itemEl?.querySelector('details');
  if (!det?.open) return null;
  return [...det.querySelectorAll('pre')].map((pre) => ({
    top: pre.scrollTop,
    left: pre.scrollLeft
  }));
}

function restoreDetailsPreScrolls(itemEl, scrolls) {
  if (!scrolls) return;
  const det = itemEl?.querySelector('details');
  if (!det) return;
  det.open = true;
  const pres = det.querySelectorAll('pre');
  for (let i = 0; i < scrolls.length && i < pres.length; i++) {
    if (scrolls[i].top) pres[i].scrollTop = scrolls[i].top;
    if (scrolls[i].left) pres[i].scrollLeft = scrolls[i].left;
  }
}

function syncOpenRunDrawerAfterExperimentsUpdate() {
  const runId = ui.drawerRunId;
  if (!runId) return;
  const drawer = $('drawer');
  const { run: summaryRun } = findRunSummaryById(runId);
  const isLive = Boolean(ui.expLiveRuns.has(runId) || summaryRun?.status === 'running');
  const action = shouldRefreshRunDrawer({
    wasRendered:
      !drawer.hidden && drawer.dataset.runId === runId && drawer.dataset.runLoaded === '1',
    wasLive: drawer.dataset.runLive === '1',
    isLive,
    hasLiveSnap: liveRunSnapshots.has(runId),
    cached: runDetailCache.get(runId) || null,
    summaryRun
  });
  if (action === 'render') {
    renderRunDrawer();
  } else if (action === 'reload') {
    runDetailCache.delete(runId);
    void loadRunDetail(runId);
  }
}

function patchOpenRunDrawerActivity(runId, changedEvents) {
  if (ui.drawerRunId !== runId) return;
  const live = ui.expLiveRuns.get(runId);
  const snap = liveRunSnapshots.get(runId);
  const events = snap?.events || [];

  const phaseEl = $('xray-live-phase');
  if (phaseEl && live?.phase) {
    phaseEl.textContent = phaseLabel(live.phase);
    phaseEl.className = `pill-badge ${live.phase === 'verify_queued' ? 'warn' : 'running'}`;
  }
  const kpiTools = $('xray-kpi-tools');
  if (kpiTools && live?.counters) {
    const tps = calcTokPerSec(live.counters.output || 0, liveAgentElapsedMs(live));
    kpiTools.textContent = `${tps != null ? `${fmtSpeed(tps)} · ` : ''}${live.counters.turns} turns · ${live.counters.toolCalls} calls`;
  }
  const kpiTok = $('xray-kpi-tokens');
  if (kpiTok && live?.counters) {
    kpiTok.textContent = live.counters.total ? fmt(live.counters.total) : '…';
  }
  const kpiCost = $('xray-kpi-cost');
  if (kpiCost && live?.counters) {
    const hasUsage = live.counters.total > 0 || (live.counters.estCostUsd || 0) > 0;
    kpiCost.textContent = `${live.counters.input ? `${((live.counters.cached / live.counters.input) * 100).toFixed(0)}% cache · ` : ''}${hasUsage ? usd(live.counters.estCostUsd) : '—'}`;
  }
  const kpiDiff = $('xray-kpi-diff');
  if (kpiDiff && live?.diffStats) {
    kpiDiff.textContent = `+${live.diffStats.added}/-${live.diffStats.deleted}`;
  }
  const kpiFiles = $('xray-kpi-files');
  if (kpiFiles && live?.diffStats) {
    kpiFiles.textContent = `${live.diffStats.files} files`;
  }
  const actTabBtn = document.querySelector('[data-run-tab="activity"]');
  if (actTabBtn) actTabBtn.textContent = `Activity (${events.length})`;
  const diffTabBtn = document.querySelector('[data-run-tab="diff"]');
  if (diffTabBtn && live?.diffStats) {
    diffTabBtn.textContent = `Files & Diff (${live.diffStats.files})`;
  }

  if (ui.runDrawerTab !== 'activity') return;
  const list = $('xray-activity-list');
  if (!list || !changedEvents?.length) return;
  const nearBottom = isNearBottom(list);
  let mutated = false;

  for (const ev of changedEvents) {
    const matches = traceMatchesFilter(ev, ui.runActivityFilter);
    const existing = list.querySelector(`[data-trace-seq="${ev.seq}"]`);
    if (!matches) {
      if (existing) {
        existing.remove();
        mutated = true;
      }
      continue;
    }
    const html = renderTraceItemHtml(ev, runId);
    if (existing) {
      const savedScrolls = captureDetailsPreScrolls(existing);
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      const nextEl = tmp.firstElementChild;
      existing.replaceWith(nextEl);
      restoreDetailsPreScrolls(nextEl, savedScrolls);
      mutated = true;
    } else {
      list.querySelector('.empty')?.remove();
      list.insertAdjacentHTML('beforeend', html);
      mutated = true;
    }
  }
  if (nearBottom && mutated) list.scrollTop = list.scrollHeight;
}

function renderRunDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  const runId = ui.drawerRunId;
  const { exp, run: summaryRun } = findRunSummaryById(runId);
  const liveSummary = ui.expLiveRuns.get(runId) || null;
  const liveSnap = liveRunSnapshots.get(runId) || null;
  const isLive = Boolean(liveSummary || summaryRun?.status === 'running');
  const cached = runDetailCache.get(runId);

  if (isLive && (drawer.dataset.runId !== runId || drawer.dataset.runLive !== '1')) {
    ui.runDrawerTab = 'activity';
  }
  if (isLive && !liveSnap && !cached?.error) void loadLiveRunSnapshot(runId);
  if (isLive && !liveSnap && cached?.error) {
    drawer.dataset.runId = runId;
    drawer.dataset.runLoaded = '0';
    drawer.dataset.runLive = '1';
    $('drawer-body').innerHTML = `<div class="drawer-head">
      <div>
        <div class="eyebrow">LIVE AGENT X-RAY · ${esc(runId)}</div>
        <h2 id="drawer-title">${esc(liveSummary?.variantLabel || summaryRun?.variant_label || 'Connecting…')}</h2>
      </div>
      <div class="drawer-actions">
        <button type="button" class="mini-btn run-id-btn" data-copy="${esc(runId)}" title="Copy run ID">⌘ ${esc(runId)}</button>
        <button type="button" id="drawer-close">Close</button>
      </div>
    </div><div class="empty">${esc(cached.error)}</div>`;
    drawer.hidden = false;
    backdrop.hidden = false;
    return;
  }

  if (!isLive && !cached) {
    drawer.dataset.runId = runId;
    drawer.dataset.runLoaded = '0';
    drawer.dataset.runLive = '0';
    $('drawer-body').innerHTML = `<div class="drawer-head">
      <div>
        <div class="eyebrow">AGENT X-RAY · ${esc(runId)}</div>
        <h2 id="drawer-title">Loading run…</h2>
      </div>
      <div class="drawer-actions">
        <button type="button" class="mini-btn run-id-btn" data-copy="${esc(runId)}" title="Copy run ID">⌘ ${esc(runId)}</button>
        <button type="button" id="drawer-close">Close</button>
      </div>
    </div><div class="empty">Fetching diff, trace, verify output &amp; judge details…</div>`;
    drawer.hidden = false;
    backdrop.hidden = false;
    void loadRunDetail(runId);
    return;
  }
  if (!isLive && cached.error && !cached.id) {
    drawer.dataset.runId = runId;
    drawer.dataset.runLoaded = '0';
    drawer.dataset.runLive = '0';
    $('drawer-body').innerHTML = `<div class="drawer-head">
      <div>
        <div class="eyebrow">AGENT X-RAY · ${esc(runId)}</div>
        <h2 id="drawer-title">Run unavailable</h2>
      </div>
      <div class="drawer-actions">
        <button type="button" class="mini-btn run-id-btn" data-copy="${esc(runId)}" title="Copy run ID">⌘ ${esc(runId)}</button>
        <button type="button" id="drawer-close">Close</button>
      </div>
    </div><div class="empty">${esc(cached.error)}</div>`;
    drawer.hidden = false;
    backdrop.hidden = false;
    return;
  }

  const run = cached ||
    summaryRun || {
      id: runId,
      variant_label: liveSummary?.variantLabel || '',
      order_index: 0,
      repeat_index: 0,
      config: {}
    };
  const cfg = run.config || {};
  const judge = run.judge || null;
  const rtk = run.rtk_stats || null;

  const traceEvents = isLive ? liveSnap?.events || [] : Array.isArray(run.trace) ? run.trace : [];
  const diffPatch = isLive ? liveSnap?.diff?.patch || '' : run.diff_patch || '';
  const changedFiles = isLive ? liveSnap?.files || [] : extractFilesFromPatch(diffPatch);
  const diffFilesCount = isLive
    ? (liveSummary?.diffStats?.files ?? liveSnap?.diff?.files ?? changedFiles.length)
    : run.diff_files || changedFiles.length;
  const diffAdded = isLive
    ? (liveSummary?.diffStats?.added ?? liveSnap?.diff?.added ?? 0)
    : run.diff_added || 0;
  const diffDeleted = isLive
    ? (liveSummary?.diffStats?.deleted ?? liveSnap?.diff?.deleted ?? 0)
    : run.diff_deleted || 0;
  const liveStartedAt = liveSummary?.startedAt || liveSnap?.startedAt || run.started_at || null;
  const elapsedMs =
    isLive && liveStartedAt ? Math.max(0, Date.now() - liveStartedAt) : run.duration_ms;
  const turns = isLive ? (liveSummary?.counters?.turns ?? 0) : run.turns || 0;
  const toolCalls = isLive ? (liveSummary?.counters?.toolCalls ?? 0) : run.tool_calls || 0;
  const totalTokens = isLive ? (liveSummary?.counters?.total ?? 0) : run.total_tokens || 0;
  const outputTokens = isLive ? (liveSummary?.counters?.output ?? 0) : run.output_tokens || 0;
  const speedMs = isLive
    ? liveAgentElapsedMs(liveSummary, Date.now(), liveStartedAt)
    : run.duration_ms;
  const runTps = calcTokPerSec(outputTokens, speedMs);
  const inputTokens = isLive ? (liveSummary?.counters?.input ?? 0) : run.input_tokens || 0;
  const cachedTokens = isLive ? (liveSummary?.counters?.cached ?? 0) : run.cached_tokens || 0;
  const estCostUsd = isLive ? (liveSummary?.counters?.estCostUsd ?? 0) : run.est_cost_usd;
  const curPhase = liveSummary?.phase || liveSnap?.phase || run.status;

  const judgeHtml = !judge
    ? '<div class="empty">Not judged yet. Click <strong>Run Blind Judge</strong> on the experiment to grade this run with a read-only rubric.</div>'
    : judge.error
      ? `<p class="warning" style="color:var(--coral)">Judge error: ${esc(judge.error)}</p>`
      : `<div>
          <div class="judge-grid${judge.efficiency != null ? ' five-col' : ''}">
            <div class="mini-kpi"><div class="k">Overall</div><div class="v positive">${judge.overall}/5</div></div>
            <div class="mini-kpi"><div class="k">Correctness</div><div class="v">${judge.correctness}/5</div></div>
            <div class="mini-kpi"><div class="k">Completeness</div><div class="v">${judge.completeness}/5</div></div>
            <div class="mini-kpi"><div class="k">Cleanliness</div><div class="v">${judge.cleanliness}/5</div></div>
            ${judge.efficiency != null ? `<div class="mini-kpi"><div class="k">Efficiency</div><div class="v">${judge.efficiency}/5</div></div>` : ''}
          </div>
          <div class="work-box">
            <p style="color:var(--text);margin-bottom:8px">${esc(judge.summary || '')}</p>
            ${
              judge.issues?.length
                ? `<ul style="margin:6px 0 0 18px;color:var(--amber)">${judge.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`
                : '<p class="muted">No issues flagged.</p>'
            }
            <p class="muted" style="margin-top:8px">Judge: ${esc(judge.judgeAgent || '')} (${esc(judge.judgeModel || '')})${judge.usage?.total ? ` · judge tokens: ${fmt(judge.usage.total)} (${usd(judge.usage.estCostUsd)}) — tracked separately` : ''}</p>
          </div>
        </div>`;

  const traceMetrics =
    run.trace_metrics && typeof run.trace_metrics === 'object'
      ? run.trace_metrics
      : traceEvents.length
        ? analyzeRunTrace(traceEvents, cfg)
        : null;

  const toolAnalyticsHtml = (() => {
    if (!traceMetrics && !run.config_snapshot) return '';
    const cats = traceMetrics?.categories || {};
    const catDefs = [
      ['read', 'Read', 'var(--blue)'],
      ['search', 'Search', 'var(--cached)'],
      ['edit', 'Edit', 'var(--accent)'],
      ['shell', 'Shell', 'var(--amber)'],
      ['skill', 'Skill', 'var(--purple)'],
      ['mcp', 'MCP', '#5bd0c8'],
      ['other', 'Other', 'var(--border-hi)']
    ];
    const totalCat = catDefs.reduce((acc, [k]) => acc + (cats[k] || 0), 0);
    const barHtml = totalCat
      ? `<div class="tool-cat-bar">${catDefs
          .filter(([k]) => (cats[k] || 0) > 0)
          .map(
            ([k]) =>
              `<div class="tool-cat-seg ${k}" style="width:${(((cats[k] || 0) / totalCat) * 100).toFixed(1)}%"></div>`
          )
          .join('')}</div>
         <div class="tool-cat-legend">${catDefs
           .filter(([k]) => (cats[k] || 0) > 0)
           .map(
             ([k, lbl, col]) =>
               `<span><i class="tool-cat-dot" style="background:${col}"></i>${lbl} ${cats[k]}</span>`
           )
           .join('')}</div>`
      : '';
    const actChips = renderActivationChips(
      traceMetrics?.skillActivation,
      traceMetrics?.mcpActivation
    );
    const snap = run.config_snapshot;
    const snapText = snap?.overlaidFiles?.length
      ? `Overlaid: ${snap.overlaidFiles.map((f) => `${f.relPath}${f.deleted ? ' (D)' : f.hash ? ` (${f.hash.slice(0, 7)})` : ''}`).join(', ')}`
      : '';
    const statsSummary = traceMetrics
      ? `${traceMetrics.totalCalls} calls · ${traceMetrics.errorCount} err (${traceMetrics.errorRatePct}%) · ${traceMetrics.duplicateCalls} dup${traceMetrics.firstEditMs != null ? ` · 1st edit ${fmtDur(traceMetrics.firstEditMs)}` : ''}`
      : '';
    return `<div class="tool-analytics-strip">
      <div class="tool-analytics-head">
        <span>Tool Analytics${statsSummary ? ` · ${esc(statsSummary)}` : ''}</span>
        ${actChips.length ? `<div class="setting-chips" style="margin-top:0">${actChips.join('')}</div>` : ''}
      </div>
      ${barHtml}
      ${snapText ? `<div class="muted mono" style="font-size:10.5px">${esc(snapText)}</div>` : ''}
    </div>`;
  })();

  const finalResponse = String(run.final_response ?? '').trim();
  const responseTabHtml = finalResponse
    ? `<div class="xray-diff-toolbar">
        <span class="muted mono" style="font-size:11.5px">Final assistant response (${fmt(finalResponse.length)} chars)${diffFilesCount === 0 ? ' · output-only run' : ''}</span>
        <button type="button" class="mini-btn" data-copy="${esc(finalResponse)}">Copy response</button>
      </div>
      <div class="response-box" data-xray-scroll="response">${esc(finalResponse)}</div>`
    : `<div class="empty">${isLive ? 'Final response will be captured when the agent completes.' : 'No assistant text response recorded for this run.'}</div>`;

  const filteredTrace = traceEvents.filter((ev) => traceMatchesFilter(ev, ui.runActivityFilter));
  const activityHtml = `${toolAnalyticsHtml}<div class="xray-activity-bar">
      <div class="seg">
        ${[
          ['all', `All (${traceEvents.length})`],
          ['tools', `Tools (${traceEvents.filter((e) => e.kind === 'tool_call').length})`],
          ['files', `Files (${traceEvents.filter((e) => traceMatchesFilter(e, 'files')).length})`],
          ['errors', `Errors (${traceEvents.filter((e) => e.status === 'error').length})`]
        ]
          .map(
            ([k, lbl]) =>
              `<button type="button" class="${ui.runActivityFilter === k ? 'active' : ''}" data-activity-filter="${k}">${lbl}</button>`
          )
          .join('')}
      </div>
      ${isLive ? '<span class="muted mono" style="font-size:11px">Streaming live</span>' : ''}
    </div>
    <div id="xray-activity-list" class="xray-activity-list" data-run-id="${esc(runId)}" data-rendered-filter="${esc(ui.runActivityFilter)}">
      ${
        filteredTrace.length
          ? filteredTrace.map((ev) => renderTraceItemHtml(ev, runId)).join('')
          : `<div class="empty">${isLive ? 'Waiting for first tool call or message from agent…' : 'No activity trace recorded for this run.'}</div>`
      }
    </div>`;

  const diffTabHtml = ui.runDrawerTab !== 'diff' ? '' : `<div class="xray-diff-toolbar">
      <span class="muted mono" style="font-size:11.5px">${isLive ? 'Live read-only worktree snapshot (auto-updates on file edits)' : `Captured diff · ${diffFilesCount} file${diffFilesCount === 1 ? '' : 's'}`}</span>
      <div class="exp-presets">
        ${isLive ? `<button type="button" class="mini-btn" data-refresh-live-diff="${esc(runId)}">↻ Refresh diff</button>` : ''}
        ${diffPatch ? `<button type="button" class="mini-btn" data-copy="${esc(diffPatch)}">Copy diff</button>` : ''}
      </div>
    </div>
    <div id="xray-diff-wrap" data-run-id="${esc(runId)}">
      ${renderChangedFilesList(changedFiles)}
      ${renderDiffHtml(diffPatch)}
    </div>`;

  const verifyTabHtml = isLive
    ? `<div class="diff-box" data-xray-scroll="verify">${esc(
        curPhase === 'verify_queued'
          ? 'Agent finished coding — waiting in queue for serialized verify slot…'
          : curPhase === 'verify'
            ? `Running verification command: ${exp?.verify_cmd || ''}`
            : 'Verification runs automatically after the agent finishes coding.'
      )}</div>`
    : `<div class="diff-box" data-xray-scroll="verify">${esc(run.verify_output || '(no verification output)')}</div>`;

  const tabBody =
    ui.runDrawerTab === 'activity'
      ? activityHtml
      : ui.runDrawerTab === 'response'
        ? responseTabHtml
        : ui.runDrawerTab === 'diff'
          ? diffTabHtml
          : ui.runDrawerTab === 'verify'
            ? verifyTabHtml
            : judgeHtml;

  const rateBtns = [1, 2, 3, 4, 5]
    .map(
      (n) =>
        `<button type="button" class="mini-btn ${run.human_score === n ? 'active' : ''}" data-rate-score="${n}">★ ${n}</button>`
    )
    .join('');

  const wasOpen = !drawer.hidden;
  const sameRun = wasOpen && drawer.dataset.runId === runId;
  const prevList = wasOpen ? $('xray-activity-list') : null;
  const sameActivityList = Boolean(
    prevList &&
    prevList.dataset.runId === runId &&
    prevList.dataset.renderedFilter === ui.runActivityFilter
  );
  const activityScroll = resolveActivityScroll({ prevList, sameList: sameActivityList, isLive });
  const openTraceDetails = sameActivityList ? new Map() : null;
  if (openTraceDetails) {
    for (const el of prevList.querySelectorAll('[data-trace-seq]')) {
      const scrolls = captureDetailsPreScrolls(el);
      if (scrolls) openTraceDetails.set(el.dataset.traceSeq, scrolls);
    }
  }
  const prevDiffScroll =
    wasOpen && $('xray-diff-wrap')?.dataset.runId === runId
      ? ($('xray-diff-wrap').querySelector('.diff-box')?.scrollTop ?? 0)
      : 0;
  const prevTabScrollEl = sameRun ? $('drawer-body')?.querySelector('[data-xray-scroll]') : null;
  const prevTabScroll = prevTabScrollEl
    ? { key: prevTabScrollEl.dataset.xrayScroll, top: prevTabScrollEl.scrollTop }
    : null;
  const prevDrawerScroll = sameRun ? drawer.scrollTop : 0;

  drawer.dataset.runId = runId;
  drawer.dataset.runLoaded = '1';
  drawer.dataset.runLive = isLive ? '1' : '0';
  $('drawer-body').innerHTML = `
    <div class="drawer-head">
      <div>
        <div class="eyebrow">${isLive ? 'LIVE AGENT X-RAY' : 'AGENT X-RAY'} · #${(run.order_index ?? 0) + 1} · REPEAT ${(run.repeat_index ?? 0) + 1} · ${esc(run.id)}</div>
        <h2 id="drawer-title">${esc(run.variant_label)} ${isLive ? `<span class="pill-badge ${curPhase === 'verify_queued' ? 'warn' : 'running'}" id="xray-live-phase">${esc(phaseLabel(curPhase))}</span>` : statusPill(run.status)}</h2>
        ${renderSettingChips(cfg, run.is_baseline)}
      </div>
      <div class="drawer-actions">
        <button type="button" class="mini-btn run-id-btn" data-copy="${esc(run.id)}" title="Copy run ID ${esc(run.id)}">⌘ ${esc(run.id)}</button>
        ${diffPatch ? `<button type="button" class="mini-btn" data-copy="${esc(diffPatch)}">Copy diff</button>` : ''}
        <button type="button" id="drawer-close">Close</button>
      </div>
    </div>

    ${run.error ? `<p class="warning" style="color:var(--coral);margin-bottom:12px">${esc(run.error)}</p>` : ''}

    <div class="drawer-kpis">
      <div class="mini-kpi">
        <div class="k">Time</div>
        <div class="v" ${isLive ? `data-live-elapsed="${esc(runId)}" data-started-at="${liveStartedAt || ''}"` : ''}>${elapsedMs != null ? fmtDur(elapsedMs) : '—'}</div>
        <div class="s" id="xray-kpi-tools">${runTps != null ? `${esc(fmtSpeed(runTps))} · ` : ''}${!isLive && run.first_token_ms != null ? `TTFT ${fmtDur(run.first_token_ms)} · ` : ''}${turns} turns · ${toolCalls} calls</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Tokens</div>
        <div class="v" id="xray-kpi-tokens">${totalTokens ? fmt(totalTokens) : isLive ? '…' : '0'}</div>
        <div class="s" id="xray-kpi-cost">${inputTokens ? `${((cachedTokens / inputTokens) * 100).toFixed(0)}% cache · ` : ''}${!isLive || totalTokens > 0 || (estCostUsd || 0) > 0 ? usd(estCostUsd) : '—'}</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Verify</div>
        <div class="v">${isLive ? esc(phaseLabel(curPhase).toUpperCase()) : run.verify_exit_code === null ? '—' : run.verify_exit_code === 0 ? 'PASS' : `EXIT ${run.verify_exit_code}`}</div>
        <div class="s">${run.verify_duration_ms != null ? fmtDur(run.verify_duration_ms) : exp?.verify_cmd ? (isLive ? 'serialized after agent' : 'not run') : 'no check cmd'}</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Diff${rtk ? ' · RTK' : ''}</div>
        <div class="v" id="xray-kpi-diff">+${diffAdded}/-${diffDeleted}</div>
        <div class="s" id="xray-kpi-files">${diffFilesCount} files${rtk ? ` · RTK -${compact(rtk.savedTokens)} (${(rtk.savingsPct || 0).toFixed(0)}%)` : ''}</div>
      </div>
    </div>

    ${
      !isLive
        ? `<div class="rate-bar">
            <span class="muted mono">Manual rating:</span>
            <div class="rate-stars">${rateBtns}</div>
            <input type="text" id="run-rate-notes" value="${esc(run.human_notes || '')}" placeholder="Notes on code quality…" />
            <button type="button" class="mini-btn" id="run-rate-save" data-rate-run="${esc(run.id)}">Save</button>
          </div>`
        : ''
    }

    <div class="panel-head" style="margin-bottom:10px">
      <div class="seg">
        <button type="button" class="${ui.runDrawerTab === 'activity' ? 'active' : ''}" data-run-tab="activity">Activity (${traceEvents.length})</button>
        <button type="button" class="${ui.runDrawerTab === 'response' ? 'active' : ''}" data-run-tab="response">Response</button>
        <button type="button" class="${ui.runDrawerTab === 'diff' ? 'active' : ''}" data-run-tab="diff">Files &amp; Diff (${diffFilesCount})</button>
        <button type="button" class="${ui.runDrawerTab === 'verify' ? 'active' : ''}" data-run-tab="verify">Verify log</button>
        <button type="button" class="${ui.runDrawerTab === 'judge' ? 'active' : ''}" data-run-tab="judge">Blind Judge${judge?.overall ? ` (${judge.overall}/5)` : ''}</button>
      </div>
      ${run.worktree_path ? `<span class="muted mono" style="font-size:11px">${esc(run.worktree_path)}</span>` : ''}
    </div>

    ${tabBody}
  `;

  drawer.hidden = false;
  backdrop.hidden = false;
  drawer.scrollTop = prevDrawerScroll;
  if (prevDiffScroll) {
    const nextDiffBox = $('xray-diff-wrap')?.querySelector('.diff-box');
    if (nextDiffBox) nextDiffBox.scrollTop = prevDiffScroll;
  }
  if (prevTabScroll?.top) {
    const nextTabBox = $('drawer-body')?.querySelector(
      `[data-xray-scroll="${CSS.escape(prevTabScroll.key)}"]`
    );
    if (nextTabBox) nextTabBox.scrollTop = prevTabScroll.top;
  }
  const nextList = $('xray-activity-list');
  if (nextList) {
    if (openTraceDetails?.size) {
      for (const [seq, scrolls] of openTraceDetails) {
        const item = nextList.querySelector(`[data-trace-seq="${CSS.escape(seq)}"]`);
        restoreDetailsPreScrolls(item, scrolls);
      }
    }
    if (activityScroll.stickToBottom) nextList.scrollTop = nextList.scrollHeight;
    else if (activityScroll.scrollTop !== null) nextList.scrollTop = activityScroll.scrollTop;
  }
}

function renderDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  clearHudPrefix('d');
  if (ui.drawerRunId) {
    delete drawer.dataset.sessionId;
    delete drawer.dataset.sessionSig;
    renderRunDrawer();
    return;
  }
  delete drawer.dataset.runId;
  drawer.dataset.runLoaded = '0';
  drawer.dataset.runLive = '0';
  if (!ui.drawerSessionId) {
    delete drawer.dataset.sessionId;
    delete drawer.dataset.sessionSig;
    drawer.hidden = true;
    backdrop.hidden = true;
    return;
  }
  const session = state.sessions.find((s) => s.id === ui.drawerSessionId);
  if (!session) {
    ui.drawerSessionId = null;
    delete drawer.dataset.sessionId;
    delete drawer.dataset.sessionSig;
    drawer.hidden = true;
    backdrop.hidden = true;
    return;
  }

  const cacheKey = `${session.id}:${session.events.length}`;
  const preview = previewCache.get(cacheKey) || null;
  const displayPreview = preview || lastSessionPreview.get(session.id) || null;
  const branch = session.branch || displayPreview?.branch || '';
  const sessionSig = sessionDrawerSignature(session, ui.xrayMode);
  const branchTot = computeBranchTotalForSession(state.sessions, {
    ...session,
    branch
  });

  if (!drawer.hidden && drawer.dataset.sessionSig === sessionSig) {
    const branchBtn = drawer.querySelector('.callout-pill.branch-link');
    if (branchBtn && branchTot) {
      const nextText = `⎇ Branch total (${branchTot.sessions}s): ${usd(branchTot.cost)} · ${compact(branchTot.total)}`;
      if (branchBtn.textContent !== nextText) branchBtn.textContent = nextText;
    }
    if (!preview) void loadSessionPreview(session);
    return;
  }

  const sameSession = !drawer.hidden && drawer.dataset.sessionId === session.id;
  const prevDrawerScroll = sameSession ? drawer.scrollTop : 0;
  const prevPromptScroll = sameSession ? (drawer.querySelector('.prompt-list')?.scrollTop ?? 0) : 0;
  const prevLogScroll = sameSession ? (drawer.querySelector('.event-log')?.scrollTop ?? 0) : 0;
  const xray = computeSessionXray(session);
  const s = xray.stats;
  const title = session.title || displayPreview?.title || '';

  const repoHref = vscodeUrl(session.project);
  const logHref = xray.provider === 'cursor' ? null : vscodeUrl(session.file);
  const resumeCmd =
    xray.provider === 'copilot'
      ? `copilot --resume ${session.id}`
      : xray.provider === 'codex'
        ? `codex resume ${session.id}`
        : xray.provider === 'freehand'
          ? `freehand --resume ${session.id.replace(/^freehand:/, '')}`
          : null;

  const ideBtns = [
    repoHref
      ? `<a class="ide-btn primary-link" href="${esc(repoHref)}" title="Open project folder in VS Code">↗ Open repo in VS Code</a>`
      : '',
    logHref
      ? `<a class="ide-btn" href="${esc(logHref)}" title="Open raw session log in VS Code">↗ Open log in VS Code</a>`
      : '',
    resumeCmd
      ? `<button type="button" class="ide-btn" data-copy="${esc(resumeCmd)}" title="${esc(resumeCmd)}">⌘ Copy resume cmd</button>`
      : '',
    xray.provider === 'copilot-chat' && title
      ? `<button type="button" class="ide-btn" data-copy="${esc(title)}" title="Copy chat title to search in VS Code Chat History">⌘ Copy chat title</button>`
      : ''
  ]
    .filter(Boolean)
    .join('');

  const callouts = [
    `<span class="callout-pill peak">Peak prompt: ${esc(compact(xray.peakInput.value))} (#${xray.peakInput.index + 1})</span>`,
    s.cacheRate !== null
      ? `<span class="callout-pill cache">Cache saved: ${esc(usd(s.cacheSaved))} (${s.cacheRate.toFixed(1)}%)</span>`
      : `<span class="callout-pill">Cache: not reported (${esc(xray.provider)})</span>`,
    ...(branchTot
      ? [
          `<button type="button" class="callout-pill branch-link" data-focus-branch="${esc(branchTot.branch)}" data-focus-proj="${esc(branchTot.project)}" title="Filter Overview to entire branch">⎇ Branch total (${branchTot.sessions}s): ${esc(usd(branchTot.cost))} · ${esc(compact(branchTot.total))}</button>`
        ]
      : []),
    ...(xray.switches.length
      ? [`<span class="callout-pill switch">Model switches: ${xray.switches.length}</span>`]
      : []),
    ...(session.strategy
      ? [`<span class="callout-pill">Strategy: ${esc(session.strategy)}</span>`]
      : [])
  ].join('');

  const byModelHtml =
    xray.byModel.length > 1
      ? `<div class="drawer-section">
        <h3>Models in session</h3>
        <div class="scroll"><table><thead><tr><th>Model</th><th class="num">Events</th><th class="num">Tokens</th><th class="num">Cache</th><th class="num">Credits</th><th class="num">Est. cost</th></tr></thead><tbody>${xray.byModel.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${m.count}</td><td class="num">${esc(compact(m.total))}</td><td class="num">${m.cacheRate !== null ? m.cacheRate.toFixed(0) + '%' : '—'}</td><td class="num">${esc(fmtCredits(m.credits))}</td><td class="num">${esc(usd(m.cost))}</td></tr>`).join('')}</tbody></table></div>
      </div>`
      : '';

  const logRows = xray.points
    .map(
      (p) => `<tr>
    <td class="num">${p.index}</td>
    <td class="mono">${esc(fmtTime(p.time))}</td>
    <td class="mono">${esc(p.model)}${p.switched ? ' <span class="pill-badge warn">switch</span>' : ''}</td>
    <td class="num">${esc(compact(p.uncached))}</td>
    <td class="num">${p.cacheRate !== null ? esc(compact(p.cached)) : '—'}</td>
    <td class="num">${esc(compact(p.output))}</td>
    <td class="num">${p.cacheRate !== null ? p.cacheRate.toFixed(0) + '%' : '—'}</td>
    <td class="num">${esc(fmtCredits(p.credits))}</td>
    <td class="num">${esc(usd(p.cost))}</td>
  </tr>`
    )
    .join('');

  $('drawer-body').innerHTML = `
    <div class="drawer-head">
      <div style="min-width:0">
        <div class="eyebrow">SESSION X-RAY · ${esc(xray.provider.toUpperCase())}${branch ? `<span class="branch-pill">⎇ ${esc(branch)}</span>` : ''}</div>
        <h2 id="drawer-title">${esc(title || xray.projectName)}</h2>
        <div class="muted mono" style="margin-top:3px;word-break:break-all">${title ? `${esc(xray.projectName)} · ` : ''}${esc(xray.project)}</div>
        <div class="muted" style="margin-top:4px">${esc(fmtDate(xray.started))} · duration ${esc(fmtDur(xray.durationMs))}</div>
      </div>
      <div class="drawer-actions">
        <button type="button" class="sm" data-edit="${esc(session.id)}">Label</button>
        <button type="button" class="sm ghost" id="drawer-close" aria-label="Close Session X-Ray">Close ×</button>
      </div>
    </div>

    ${ideBtns ? `<div class="ide-bar">${ideBtns}</div>` : ''}

    <div class="drawer-kpis">
      <div class="mini-kpi"><div class="k">Total tokens</div><div class="v">${esc(compact(s.total))}</div><div class="s">${s.credits !== null ? `${esc(fmtCredits(s.credits))} cr · ` : ''}${esc(usd(s.cost))} est.</div></div>
      <div class="mini-kpi"><div class="k">Cache hit</div><div class="v">${s.cacheRate !== null ? s.cacheRate.toFixed(1) + '%' : '—'}</div><div class="s">${s.cacheRate !== null ? `${esc(compact(s.cached))} cached` : 'not reported'}</div></div>
      <div class="mini-kpi"><div class="k">Turns / pace</div><div class="v">${fmt(xray.turns)}</div><div class="s">${esc(compact(xray.avgPerTurn))}/turn</div></div>
      <div class="mini-kpi"><div class="k">Reasoning</div><div class="v">${s.output ? s.reasoningRate.toFixed(0) + '%' : '—'}</div><div class="s">${esc(compact(s.reasoning))} tok</div></div>
    </div>

    <div class="callouts">${callouts}</div>

    <div class="panel-head" style="margin-bottom:8px">
      <h3>${ui.xrayMode === 'turn' ? 'Context growth per event' : 'Cumulative session burn'}</h3>
      <div class="seg">
        <button type="button" class="${ui.xrayMode === 'turn' ? 'active' : ''}" data-xray-mode="turn">Per event</button>
        <button type="button" class="${ui.xrayMode === 'cumulative' ? 'active' : ''}" data-xray-mode="cumulative">Cumulative</button>
      </div>
    </div>
    ${renderXrayChart(xray)}
    <div class="legend">${SERIES.map(([n, c]) => `<span><i class="swatch" style="background:${c}"></i>${n}</span>`).join('')}${xray.switches.length ? '<span><i class="swatch" style="background:var(--amber)"></i>Model switch</span>' : ''}</div>

    <div class="drawer-section">
      <h3>What you worked on <span class="muted" style="text-transform:none;font-weight:400">(read on demand from local log)</span></h3>
      <div id="drawer-preview" class="work-box">${renderPreviewHtml(displayPreview, session)}</div>
    </div>

    ${byModelHtml}

    <div class="drawer-section">
      <h3>Event timeline (${xray.points.length})</h3>
      <div class="event-log">
        <table><thead><tr><th class="num">#</th><th>Time</th><th>Model</th><th class="num">Fresh in</th><th class="num">Cached</th><th class="num">Out</th><th class="num">Cache</th><th class="num">Credits</th><th class="num">Est. $</th></tr></thead><tbody>${logRows}</tbody></table>
      </div>
    </div>
  `;

  drawer.dataset.sessionId = session.id;
  drawer.dataset.sessionSig = sessionSig;
  drawer.hidden = false;
  backdrop.hidden = false;
  drawer.scrollTop = prevDrawerScroll;
  const promptEl = drawer.querySelector('.prompt-list');
  if (promptEl && prevPromptScroll) promptEl.scrollTop = prevPromptScroll;
  const logEl = drawer.querySelector('.event-log');
  if (logEl && prevLogScroll) logEl.scrollTop = prevLogScroll;
  if (!preview) void loadSessionPreview(session);
}

function render({ reveal = false } = {}) {
  const activeId = document.activeElement?.id;
  const searchFocused =
    activeId === 'session-search' ||
    activeId === 'branch-search' ||
    activeId === 'exp-search' ||
    activeId === 'hs-search';
  const selStart = searchFocused ? document.activeElement.selectionStart : null;
  const selEnd = searchFocused ? document.activeElement.selectionEnd : null;

  clearHudPrefix('h');
  hideHud();

  const filters = currentFilters();
  const sel = selectData(state.sessions, filters);
  for (const id of FILTER_IDS) syncCombo(id);
  renderChips();

  const contentEl = $('content');
  const savedDetailsScrolls = captureDetailsState(contentEl);
  contentEl.innerHTML =
    ui.tab === 'overview'
      ? overviewView(sel, filters, reveal)
      : ui.tab === 'branches'
        ? branchesView(sel)
        : ui.tab === 'experiments'
          ? experimentsView(filters.project)
          : ui.tab === 'highscores'
            ? highscoresView(filters.project)
            : sessionsView(sel);
  restoreDetailsState(contentEl, savedDetailsScrolls);

  if (searchFocused) {
    const inp = $(activeId);
    if (inp) {
      inp.focus();
      if (selStart !== null) inp.setSelectionRange(selStart, selEnd);
    }
  }
  if (ui.tab === 'overview') animateKpis();
  if (ui.drawerSessionId) renderDrawer();
}

function defaultAgent() {
  const c = expState.capabilities;
  if (c?.copilot?.available) return 'copilot';
  if (c?.claude?.available) return 'claude';
  if (c?.codex?.available) return 'codex';
  if (c?.freehand?.available) return 'freehand';
  return 'copilot';
}

function agentOptions(caps = expState.capabilities || {}) {
  return AGENT_OPTIONS.map((a) => [a, caps[a]?.available === false ? `${a} (missing)` : a]);
}

function syncExpHarnessUi() {
  const chk = $('exp-advanced-harness');
  if (chk) chk.checked = expAdvancedHarness;
  const judgeAgentField = $('exp-judge-agent-field');
  if (judgeAgentField) judgeAgentField.hidden = !expAdvancedHarness;
  const judgeFields = $('exp-judge-fields');
  if (judgeFields) judgeFields.classList.toggle('single-col', !expAdvancedHarness);
}

let expConfigCtx = null;
let expConfigCtxReqSeq = 0;

function defaultSkillsObj(raw = null) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const mode = ['none', 'default', 'select'].includes(s.mode) ? s.mode : 'default';
  return {
    mode,
    enable: Array.isArray(s.enable) ? [...s.enable] : [],
    disable: Array.isArray(s.disable) ? [...s.disable] : [],
    useWorkingTree: Boolean(s.useWorkingTree)
  };
}

function renderDirtyConfigBanner() {
  const banner = $('exp-dirty-config-banner');
  if (!banner) return;
  const dirty = expConfigCtx?.dirtyFiles || [];
  if (!dirty.length) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const pills = dirty
    .slice(0, 6)
    .map((f) => {
      const tag = f.status === '?' ? '+' : f.status;
      return `<span class="setting-chip ${f.status === 'D' ? 'unused' : 'cfg-local'}">${esc(f.relPath)} (${esc(tag)})</span>`;
    })
    .join('');
  const extra =
    dirty.length > 6
      ? `<span class="muted mono" style="font-size:11px">+${dirty.length - 6} more</span>`
      : '';
  banner.innerHTML = `
    <div class="exp-dirty-files">
      <span class="setting-chip activated">LOCAL CONFIG EDITS</span>
      ${pills}
      ${extra}
    </div>
    <button type="button" class="mini-btn accent" data-exp-preset="local">Test local edits vs HEAD</button>
  `;
  banner.hidden = false;
}

async function loadExpConfigContext(repoPath, baseRef = 'HEAD') {
  const clean = String(repoPath || '').trim();
  const reqSeq = ++expConfigCtxReqSeq;
  try {
    const r = await fetch(
      `/api/experiments/config-context?repo=${encodeURIComponent(clean)}&baseRef=${encodeURIComponent(baseRef || 'HEAD')}`
    );
    const data = await r.json();
    if (reqSeq !== expConfigCtxReqSeq) return;
    if (!r.ok) {
      expConfigCtx = null;
      renderDirtyConfigBanner();
      return;
    }
    expConfigCtx = data;
    renderDirtyConfigBanner();
    if ($('exp-modal')?.open) {
      syncDraftVariantsFromDom();
      renderDraftVariants();
    }
  } catch {
    if (reqSeq === expConfigCtxReqSeq) {
      expConfigCtx = null;
      renderDirtyConfigBanner();
    }
  }
}

function buildPresetVariants(kind) {
  const ag = defaultAgent();
  const rtkAvail = Boolean(expState.capabilities?.rtk?.available);
  const graphifyAvail = Boolean(expState.capabilities?.graphify?.available);
  const baseVariant = (overrides = {}) => ({
    label: 'Variant',
    isBaseline: false,
    agent: ag,
    model: '',
    effort: 'default',
    rtk: 'off',
    graphify: 'off',
    instructions: 'project',
    customInstructions: '',
    includePersonalInstructions: false,
    skills: defaultSkillsObj(),
    mcp: 'off',
    mcpServers: [],
    uiDetailsOpen: false,
    uiSkillFilter: '',
    ...overrides
  });
  if (kind === 'local') {
    const dirty = expConfigCtx?.dirtyFiles || [];
    const hasDirtyInstr = dirty.some((f) => f.kind === 'instruction');
    const hasDirtySkill = dirty.some((f) => f.kind === 'skill');
    const summaryParts = [];
    if (hasDirtyInstr) summaryParts.push('instructions');
    if (hasDirtySkill) summaryParts.push('skills');
    const suffix = summaryParts.length ? ` (${summaryParts.join(' + ')})` : '';
    return [
      baseVariant({
        label: 'Baseline · HEAD',
        isBaseline: true,
        instructions: 'project',
        skills: defaultSkillsObj({ mode: 'default', useWorkingTree: false })
      }),
      baseVariant({
        label: `Local edits${suffix}`,
        isBaseline: false,
        instructions: hasDirtyInstr ? 'working-tree' : 'project',
        skills: defaultSkillsObj({ mode: 'default', useWorkingTree: hasDirtySkill })
      })
    ];
  }
  if (kind === 'skills') {
    const firstSkill = expConfigCtx?.skills?.[0] || null;
    return [
      baseVariant({
        label: 'Baseline · No Skills',
        isBaseline: true,
        skills: defaultSkillsObj({ mode: 'none' })
      }),
      baseVariant({
        label: firstSkill ? `+ Skill: ${firstSkill.name}` : '+ Selected Skill',
        isBaseline: false,
        skills: defaultSkillsObj({
          mode: 'select',
          enable: firstSkill ? [firstSkill.name] : [],
          useWorkingTree: Boolean(firstSkill?.dirty)
        }),
        uiDetailsOpen: true
      })
    ];
  }
  if (kind === 'same-model-harnesses' || kind === 'harnesses') {
    const caps = expState.capabilities || {};
    const avail = AGENT_OPTIONS.filter((a) => caps[a]?.available);
    const agents = avail.length >= 2 ? avail : [...AGENT_OPTIONS];
    const names = {
      copilot: 'Copilot CLI',
      claude: 'Claude Code',
      codex: 'Codex CLI',
      freehand: 'Freehand'
    };
    const sharedModel =
      kind === 'same-model-harnesses'
        ? draftVariants?.[0]?.model ||
          modelsForAgent(agents[0], state.sessions, expState.capabilities).find(
            (m) => m && m !== 'auto'
          ) ||
          ''
        : '';
    return agents.map((agent, idx) => {
      const model =
        kind === 'same-model-harnesses'
          ? sharedModel
          : modelsForAgent(agent, state.sessions, expState.capabilities).find(
              (m) => m && m !== 'auto'
            ) || '';
      return baseVariant({
        label: model ? `${names[agent] || agent} · ${model}` : names[agent] || agent,
        isBaseline: idx === 0,
        agent,
        model
      });
    });
  }
  if (kind === 'rtk') {
    return [
      baseVariant({ label: 'Baseline (RTK off)', isBaseline: true, rtk: 'off' }),
      baseVariant({ label: 'RTK Standard', rtk: rtkAvail ? 'on' : 'off' }),
      baseVariant({ label: 'RTK Ultra', rtk: rtkAvail ? 'ultra' : 'off' })
    ];
  }
  if (kind === 'graphify') {
    return [
      baseVariant({ label: 'Baseline (Graphify off)', isBaseline: true, graphify: 'off' }),
      baseVariant({ label: 'Graphify On', graphify: graphifyAvail ? 'on' : 'off' })
    ];
  }
  if (kind === 'models') {
    return [
      baseVariant({
        label: 'Claude Sonnet 4.6',
        isBaseline: true,
        model: ag === 'copilot' ? 'claude-sonnet-4.6' : 'claude-sonnet-4-6',
        effort: 'medium'
      }),
      baseVariant({
        label: 'GPT-5.4',
        model: 'gpt-5.4',
        effort: 'medium'
      })
    ];
  }
  if (kind === 'effort') {
    return [
      baseVariant({ label: 'Effort Low', isBaseline: true, effort: 'low' }),
      baseVariant({ label: 'Effort High', effort: 'high' })
    ];
  }
  if (kind === 'mcp') {
    const servers = expConfigCtx?.mcpServers || [];
    const firstMcp = servers.find((s) => s.source !== 'builtin') || servers[0] || null;
    return [
      baseVariant({ label: 'MCP Off', isBaseline: true, mcp: 'off', mcpServers: [] }),
      baseVariant({
        label: firstMcp ? `+ MCP: ${firstMcp.name}` : 'MCP Selected',
        mcp: firstMcp ? 'select' : 'default',
        mcpServers: firstMcp ? [firstMcp.name] : [],
        uiDetailsOpen: Boolean(firstMcp)
      })
    ];
  }
  return [
    baseVariant({ label: 'No Instructions', isBaseline: true, instructions: 'none' }),
    baseVariant({
      label: 'Caveman Concise',
      instructions: 'custom',
      customInstructions:
        'Be terse and surgical. Minimal diff, no filler prose, no unrequested refactors.'
    })
  ];
}

function syncDraftVariantsFromDom() {
  const container = $('exp-variants');
  if (!container) return;
  const cards = [...container.querySelectorAll('.var-card')];
  if (!cards.length) return;
  const fallbackAgent = defaultAgent();
  draftVariants = cards.map((card, i) => {
    const prev = draftVariants[i] || {};
    const prevSkills = defaultSkillsObj(prev.skills);
    const skillsMode = card.querySelector('[data-vf="skillsMode"]')?.value || prevSkills.mode;
    const useWtEl = card.querySelector('[data-vf="skillsUseWorkingTree"]');
    const personalEl = card.querySelector('[data-vf="includePersonalInstructions"]');
    const mcpVal = card.querySelector('[data-vf="mcp"]')?.value || 'off';
    return {
      id: prev.id || '',
      label: card.querySelector('[data-vf="label"]')?.value || `Variant ${i + 1}`,
      isBaseline: Boolean(card.querySelector('[data-vf="isBaseline"]')?.checked),
      ...(prev.baseRef ? { baseRef: prev.baseRef } : {}),
      agent: expAdvancedHarness
        ? card.querySelector('[data-vf="agent"]')?.value || fallbackAgent
        : fallbackAgent,
      model: card.querySelector('[data-vf="model"]')?.value || '',
      effort: card.querySelector('[data-vf="effort"]')?.value || 'default',
      rtk: card.querySelector('[data-vf="rtk"]')?.value || 'off',
      graphify: card.querySelector('[data-vf="graphify"]')?.value || 'off',
      instructions: card.querySelector('[data-vf="instructions"]')?.value || 'project',
      customInstructions: card.querySelector('[data-vf="customInstructions"]')?.value || '',
      includePersonalInstructions: personalEl
        ? Boolean(personalEl.checked)
        : Boolean(prev.includePersonalInstructions),
      skills: {
        mode: skillsMode,
        enable: skillsMode === 'select' ? [...prevSkills.enable] : [],
        disable: skillsMode === 'default' ? [...prevSkills.disable] : [],
        useWorkingTree: useWtEl ? Boolean(useWtEl.checked) : prevSkills.useWorkingTree
      },
      mcp: mcpVal,
      mcpServers: mcpVal === 'select' ? [...(prev.mcpServers || [])] : [],
      uiDetailsOpen: Boolean(prev.uiDetailsOpen),
      uiSkillFilter:
        card.querySelector('[data-var-skill-search]')?.value ?? prev.uiSkillFilter ?? ''
    };
  });
}

function makeEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'value') node.value = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k.startsWith('data-')) node.setAttribute(k, String(v));
    else node.setAttribute(k, String(v));
  }
  for (const ch of children) {
    if (ch) node.append(ch);
  }
  return node;
}

function makeSelect(field, title, current, options) {
  return createCombo({
    value: current,
    options,
    title,
    ariaLabel: title,
    inputAttrs: { 'data-vf': field }
  });
}

function renderDraftVariants() {
  const container = $('exp-variants');
  if (!container) return;
  const caps = expState.capabilities || {};
  const fallbackAgent = defaultAgent();
  const availSkills = expConfigCtx?.skills || [];
  const availMcps = expConfigCtx?.mcpServers || [];
  const hasDirtySkills = Boolean(expConfigCtx?.dirtyFiles?.some((f) => f.kind === 'skill'));
  const hasPersonalInstr = Boolean(expConfigCtx?.hasPersonalInstructions);

  const cards = draftVariants.map((v, i) => {
    const sk = defaultSkillsObj(v.skills);
    const knownModels = knownModelList(v.agent || fallbackAgent);
    const baseLabel = makeEl(
      'label',
      {
        title: 'Baseline variant',
        style: 'margin:0;flex-direction:row;align-items:center;gap:4px'
      },
      [
        makeEl('input', {
          type: 'radio',
          name: 'expBaselineRadio',
          'data-vf': 'isBaseline',
          checked: v.isBaseline
        }),
        makeEl('span', {
          className: 'mono',
          style: 'font-size:10px',
          textContent: 'BASE'
        })
      ]
    );

    const detailsNeeded = sk.mode === 'select' || v.mcp === 'select' || Boolean(v.uiDetailsOpen);

    const row = makeEl(
      'div',
      { className: expAdvancedHarness ? 'var-row' : 'var-row no-harness' },
      [
        baseLabel,
        makeEl('input', {
          'data-vf': 'label',
          value: v.label,
          placeholder: 'Label'
        }),
        expAdvancedHarness ? makeSelect('agent', 'Agent CLI', v.agent, agentOptions(caps)) : null,
        createCombo({
          value: v.model,
          options: knownModels,
          searchable: true,
          allowCustom: true,
          emptyLabel: 'Default (auto)',
          placeholder: 'Model (default)',
          searchPlaceholder: 'Filter or type model…',
          title: 'Model',
          ariaLabel: 'Model',
          inputAttrs: { 'data-vf': 'model' }
        }),
        makeEl('div', { style: 'display:flex;gap:4px' }, [
          makeEl('button', {
            type: 'button',
            className: `mini-btn${detailsNeeded ? ' active' : ''}`,
            'data-var-details': i,
            title: 'Pick skills, MCP servers & personal instructions',
            textContent: detailsNeeded ? 'Hide Skills & MCP' : 'Skills & MCP'
          }),
          makeEl('button', {
            type: 'button',
            className: 'mini-btn',
            'data-var-dup': i,
            title: 'Duplicate',
            textContent: '⧉'
          }),
          makeEl('button', {
            type: 'button',
            className: 'mini-btn danger',
            'data-var-del': i,
            title: 'Remove',
            disabled: draftVariants.length <= 1,
            textContent: '×'
          })
        ])
      ]
    );

    const knobs = makeEl('div', { className: 'var-knobs' }, [
      makeSelect('effort', 'Reasoning effort', v.effort, [
        ['default', 'effort: auto'],
        ['low', 'effort: low'],
        ['medium', 'effort: medium'],
        ['high', 'effort: high'],
        ['xhigh', 'effort: xhigh']
      ]),
      makeSelect('rtk', 'RTK compression', v.rtk, [
        ['off', 'RTK: off'],
        ['on', 'RTK: on'],
        ['ultra', 'RTK: ultra']
      ]),
      makeSelect('graphify', 'Graphify knowledge graph', v.graphify || 'off', [
        ['off', 'Graphify: off'],
        ['on', 'Graphify: on']
      ]),
      makeSelect('instructions', 'Instructions mode', v.instructions, [
        ['project', 'instr: HEAD'],
        ['working-tree', 'instr: local edits'],
        ['none', 'instr: none'],
        ['custom', 'instr: custom']
      ]),
      makeSelect('skillsMode', 'Skills mode', sk.mode, [
        ['default', 'skills: repo'],
        ['none', 'skills: off'],
        ['select', 'skills: select']
      ]),
      makeSelect('mcp', 'MCP servers', v.mcp, [
        ['off', 'MCP: off'],
        ['default', 'MCP: all'],
        ['select', 'MCP: select']
      ])
    ]);

    const card = makeEl(
      'div',
      {
        className: `var-card${v.isBaseline ? ' is-base' : ''}`,
        'data-var-idx': i
      },
      [row, knobs]
    );

    if (v.instructions === 'custom') {
      card.append(
        makeEl('textarea', {
          className: 'var-custom-instr',
          'data-vf': 'customInstructions',
          rows: '2',
          placeholder: 'Custom instructions appended for this variant (excluded from git diff)…',
          value: v.customInstructions || ''
        })
      );
    }

    if (detailsNeeded) {
      const q = String(v.uiSkillFilter || '')
        .trim()
        .toLowerCase();
      const filteredSkills = availSkills.filter(
        (s) =>
          !q ||
          s.name.toLowerCase().includes(q) ||
          (s.description || '').toLowerCase().includes(q) ||
          s.source.includes(q)
      );

      const skillChipEls = filteredSkills.length
        ? filteredSkills.map((s) => {
            const selected = sk.mode === 'select' && sk.enable.includes(s.name);
            const btn = makeEl(
              'button',
              {
                type: 'button',
                className: `cfg-pick-chip${selected ? ' on' : ''}`,
                'data-var-skill': `${i}::${s.name}`,
                title: s.description || s.relDir || s.dir
              },
              [
                makeEl('span', { textContent: s.name }),
                makeEl('span', { className: 'chip-src', textContent: s.source }),
                s.dirty ? makeEl('span', { className: 'chip-dirty', textContent: 'edited' }) : null
              ]
            );
            return btn;
          })
        : [
            makeEl('span', {
              className: 'muted mono',
              style: 'font-size:11px',
              textContent: availSkills.length ? 'No matching skills' : 'No skills discovered'
            })
          ];

      const mcpChipEls = availMcps.length
        ? availMcps.map((m) => {
            const selected = v.mcp === 'select' && (v.mcpServers || []).includes(m.name);
            return makeEl(
              'button',
              {
                type: 'button',
                className: `cfg-pick-chip${selected ? ' on' : ''}`,
                'data-var-mcp': `${i}::${m.name}`,
                title: `${m.source} (${m.type})`
              },
              [
                makeEl('span', { textContent: m.name }),
                makeEl('span', { className: 'chip-src', textContent: m.source })
              ]
            );
          })
        : [
            makeEl('span', {
              className: 'muted mono',
              style: 'font-size:11px',
              textContent: 'No MCP servers configured'
            })
          ];

      const flags = makeEl('div', { className: 'var-config-flags' }, [
        hasDirtySkills || sk.useWorkingTree
          ? makeEl('label', { className: 'check' }, [
              makeEl('input', {
                type: 'checkbox',
                'data-vf': 'skillsUseWorkingTree',
                checked: sk.useWorkingTree
              }),
              document.createTextNode('Overlay dirty repo skill edits')
            ])
          : null,
        hasPersonalInstr || v.includePersonalInstructions
          ? makeEl('label', { className: 'check' }, [
              makeEl('input', {
                type: 'checkbox',
                'data-vf': 'includePersonalInstructions',
                checked: Boolean(v.includePersonalInstructions)
              }),
              document.createTextNode('Include personal instructions (~/.copilot)')
            ])
          : null
      ]);

      const details = makeEl('div', { className: 'var-config-details' }, [
        makeEl('div', { className: 'var-config-grid' }, [
          makeEl('div', {}, [
            makeEl('div', { className: 'var-config-subhead' }, [
              makeEl('span', {
                textContent: `Skills (${sk.mode === 'select' ? `${sk.enable.length} selected` : sk.mode})`
              }),
              availSkills.length > 6
                ? makeEl('input', {
                    type: 'search',
                    className: 'var-config-search',
                    'data-var-skill-search': i,
                    placeholder: 'Filter skills…',
                    value: v.uiSkillFilter || ''
                  })
                : null
            ]),
            makeEl('div', { className: 'cfg-pick-chips' }, skillChipEls)
          ]),
          makeEl('div', {}, [
            makeEl('div', { className: 'var-config-subhead' }, [
              makeEl('span', {
                textContent: `MCP Servers (${v.mcp === 'select' ? `${(v.mcpServers || []).length} selected` : v.mcp})`
              })
            ]),
            makeEl('div', { className: 'cfg-pick-chips' }, mcpChipEls)
          ])
        ]),
        flags.childNodes.length ? flags : null
      ]);
      card.append(details);
    }

    return card;
  });

  container.replaceChildren(...cards);
}

function syncExpModalModeUi() {
  const isEdit = Boolean(editingExpId);
  const editingExp = isEdit ? expState.experiments.find((x) => x.id === editingExpId) : null;
  const isDraftEdit = editingExp?.status === 'draft';
  const titleEl = $('exp-modal-title');
  const saveBtn = $('exp-save');
  const submitBtn = $('exp-submit');
  if (titleEl) titleEl.textContent = isEdit ? 'Edit A/B Experiment' : 'New A/B Experiment';
  if (saveBtn) {
    saveBtn.hidden = false;
    saveBtn.disabled = false;
    saveBtn.textContent = isEdit ? 'Save Changes' : 'Save as Draft';
  }
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = isEdit
      ? isDraftEdit
        ? 'Save & Start'
        : 'Save & Re-run'
      : 'Start Experiment';
  }
}

let expScriptsReqSeq = 0;
let expLastAutoVerifyCmd = '';
let expLastAutoSetupCmd = '';

async function loadExpRepoScripts(repoPath, { preserveValue = false } = {}) {
  const clean = String(repoPath || '').trim();
  const reqSeq = ++expScriptsReqSeq;
  if (!clean) {
    setComboOptions('exp-verify-combo', [], { clearInvalid: false });
    return;
  }
  try {
    const r = await fetch(`/api/scm/scripts?repo=${encodeURIComponent(clean)}`);
    const data = await r.json();
    if (reqSeq !== expScriptsReqSeq) return;
    setComboOptions('exp-verify-combo', buildVerifyScriptOptions(data.scripts || []), {
      clearInvalid: false
    });
    const f = $('expform');
    if (f && !preserveValue) {
      const curVerify = f.elements.verifyCmd.value;
      if (!curVerify || curVerify === expLastAutoVerifyCmd) {
        const nextVerify = data.prefs?.verifyCmd || '';
        setComboValue('exp-verify-combo', nextVerify);
        expLastAutoVerifyCmd = nextVerify;
      }
      const curSetup = f.elements.setupCmd.value;
      if (!curSetup || curSetup === expLastAutoSetupCmd) {
        const nextSetup =
          data.prefs?.setupCmd || (data.packageManager === 'pnpm' ? 'pnpm i --prefer-offline' : '');
        f.elements.setupCmd.value = nextSetup;
        expLastAutoSetupCmd = nextSetup;
      }
    }
  } catch {
    if (reqSeq === expScriptsReqSeq) {
      setComboOptions('exp-verify-combo', [], { clearInvalid: false });
    }
  }
}

function openExpModal(sourceExp = null, { isEdit = false } = {}) {
  const f = $('expform');
  editingExpId = isEdit && sourceExp ? sourceExp.id : null;
  expLastAutoVerifyCmd = '';
  expLastAutoSetupCmd = '';
  const recentRepos = [
    ...new Set(
      state.sessions
        .toSorted((a, b) => (b.started || 0) - (a.started || 0))
        .map((s) => s.project)
        .filter((p) => p && p !== 'unknown')
    )
  ];
  const repos = recentRepos.toSorted();
  // Prefer the active project filter, else the most recently used nested repo (avoiding bare /Users/<user> home dir).
  const defaultRepo =
    $('project').value ||
    recentRepos.find((p) => p.split('/').filter(Boolean).length >= 3) ||
    recentRepos[0] ||
    '';
  const baseAgent = defaultAgent();
  const judgeAgent = sourceExp?.judge?.agent || baseAgent;
  setComboOptions(
    'exp-repo-combo',
    repos.map((r) => ({ value: r, label: projectName(r), sub: r }))
  );
  setComboOptions('exp-verify-combo', [], { clearInvalid: false });
  setComboOptions('exp-judge-agent-combo', agentOptions(expState.capabilities));
  setComboOptions('exp-judge-model-combo', knownModelList(judgeAgent));
  $('exp-caps-pills').innerHTML = renderCapsPills(expState.capabilities);
  $('exp-form-error').textContent = '';

  if (sourceExp) {
    f.elements.name.value = isEdit ? sourceExp.name || '' : `${sourceExp.name} (copy)`;
    setComboValue('exp-repo-combo', sourceExp.repo || '');
    f.elements.baseRef.value = sourceExp.base_ref || 'HEAD';
    f.elements.repeats.value = sourceExp.repeats || 1;
    if (f.elements.concurrency) f.elements.concurrency.value = sourceExp.concurrency || 1;
    f.elements.timeoutMin.value = Math.min(
      60,
      Math.max(1, Math.round((sourceExp.timeout_sec || 3600) / 60))
    );
    f.elements.prompt.value = sourceExp.prompt || '';
    f.elements.setupCmd.value = sourceExp.setup_cmd || '';
    setComboValue('exp-verify-combo', sourceExp.verify_cmd || '');
    if (f.elements.verifyRetries) f.elements.verifyRetries.value = sourceExp.verify_retries ?? 3;
    f.elements.judgeEnabled.checked = Boolean(sourceExp.judge?.enabled);
    setComboValue('exp-judge-agent-combo', sourceExp.judge?.agent || baseAgent);
    setComboValue('exp-judge-model-combo', sourceExp.judge?.model || '');
    f.elements.keepWorktrees.checked = Boolean(sourceExp.keep_worktrees);
    draftVariants = (sourceExp.variants || []).map((v) => ({
      ...v,
      skills: defaultSkillsObj(v.skills),
      mcpServers: Array.isArray(v.mcpServers) ? [...v.mcpServers] : [],
      includePersonalInstructions: Boolean(v.includePersonalInstructions),
      uiDetailsOpen: v.skills?.mode === 'select' || v.mcp === 'select',
      uiSkillFilter: '',
      id: isEdit ? v.id || '' : ''
    }));
    expAdvancedHarness =
      baseAgent !== 'copilot' ||
      draftVariants.some((v) => (v.agent || 'copilot') !== baseAgent) ||
      Boolean(sourceExp.judge?.agent && sourceExp.judge.agent !== baseAgent);
  } else {
    f.reset();
    f.elements.baseRef.value = 'HEAD';
    f.elements.repeats.value = 1;
    if (f.elements.concurrency) f.elements.concurrency.value = 1;
    if (f.elements.verifyRetries) f.elements.verifyRetries.value = 3;
    f.elements.timeoutMin.value = 60;
    setComboValue('exp-repo-combo', defaultRepo);
    setComboValue('exp-verify-combo', '');
    setComboValue('exp-judge-agent-combo', baseAgent);
    setComboValue('exp-judge-model-combo', '');
    draftVariants = buildPresetVariants('rtk');
    expAdvancedHarness = baseAgent !== 'copilot';
  }
  $('exp-judge-fields').style.display = f.elements.judgeEnabled.checked ? '' : 'none';
  syncExpModalModeUi();
  syncExpHarnessUi();
  syncExpConcurrencyWarning();
  renderDraftVariants();
  $('exp-modal').showModal();
  void loadExpRepoScripts(f.elements.repo.value, { preserveValue: Boolean(sourceExp) });
  void loadExpConfigContext(f.elements.repo.value, f.elements.baseRef.value || 'HEAD');
}

function openEdit(id) {
  editing = state.sessions.find((s) => s.id === id);
  if (!editing) return;
  const f = $('tagform');
  setComboValue('tag-strategy-combo', editing.strategy || '');
  f.elements.task.value = editing.task || '';
  setComboValue('tag-outcome-combo', editing.outcome || 'unknown');
  f.elements.capture.checked = false;
  $('sessionlabel').textContent = `${editing.project} · ${fmtDate(editing.started)}`;
  $('formerror').textContent = '';
  $('edit').showModal();
}

/* Floating Chart HUD */
function showHud(id, clientX, clientY) {
  const data = hudStore.get(id);
  if (!data) return hideHud();
  const hud = $('hud');
  const s = data.stats;
  const rows = s
    ? `<div class="hud-row"><span class="k"><i class="swatch" style="background:var(--blue)"></i>Fresh input</span><span>${fmt(s.uncached)}</span></div>
       <div class="hud-row"><span class="k"><i class="swatch" style="background:var(--cached)"></i>Cached input</span><span>${s.cacheRate !== null ? `${fmt(s.cached)} (${s.cacheRate.toFixed(0)}%)` : 'Not reported'}</span></div>
       <div class="hud-row"><span class="k"><i class="swatch" style="background:var(--accent)"></i>Visible output</span><span>${fmt(s.visibleOutput)}</span></div>
       <div class="hud-row"><span class="k"><i class="swatch" style="background:var(--purple)"></i>Reasoning</span><span>${fmt(s.reasoning)}</span></div>`
    : '';
  hud.innerHTML = `<div class="hud-title"><span>${esc(data.title)}</span><span>${s ? esc(compact(s.total)) : ''}</span></div>
    ${data.subtitle ? `<div class="muted" style="margin-bottom:5px">${esc(data.subtitle)}</div>` : ''}
    ${rows}
    ${data.foot ? `<div class="hud-foot"><span>${esc(data.foot)}</span></div>` : ''}`;
  hud.hidden = false;
  const rect = hud.getBoundingClientRect();
  let left = clientX + 14;
  let top = clientY + 14;
  if (left + rect.width > window.innerWidth - 10) left = Math.max(10, clientX - rect.width - 14);
  if (top + rect.height > window.innerHeight - 10) top = Math.max(10, clientY - rect.height - 14);
  hud.style.left = `${left}px`;
  hud.style.top = `${top}px`;
}

function hideHud() {
  const hud = $('hud');
  if (!hud.hidden) hud.hidden = true;
}

/* Data Loading + SSE */
function trackNewEvents(sessions) {
  const nextKeys = new Set();
  const newlyAdded = new Set();
  for (const s of sessions) {
    const evs = s.events || [];
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      const k = `${s.id}:${e.time}:${(e.input || 0) + (e.output || 0)}:${i}`;
      nextKeys.add(k);
      if (initializedEvents && !seenEvents.has(k)) newlyAdded.add(k);
    }
  }
  seenEvents = nextKeys;
  initializedEvents = true;
  freshEvents = newlyAdded;
  if (newlyAdded.size) {
    setTimeout(() => {
      freshEvents = new Set();
    }, 3000);
  }
  return newlyAdded.size;
}

function refreshProjectOptions(clearInvalid = false) {
  opts('project', collectProjectOptions(state.sessions, expState.experiments), clearInvalid);
}

function alignProjectFilterToRepo(repo) {
  const cur = $('project').value;
  if (cur && repo && !sameProjectPath(cur, repo)) {
    $('project').value = repo;
    persistSelections();
  }
}

async function load({ forceRender = false, reveal = false } = {}) {
  try {
    const r = await fetch('/api/data');
    if (!r.ok) throw Error('HTTP ' + r.status);
    const next = await r.json();
    const versionChanged = next.version !== state.version || !state.sessions.length;
    state = next;
    updateStatusText(state.scan);

    if (versionChanged || forceRender) {
      const added = trackNewEvents(state.sessions);
      const clearInvalid = Boolean(state.scan?.last) && !state.scan?.scanning;
      opts(
        'provider',
        [...new Set(state.sessions.map((s) => s.provider || 'codex'))].toSorted(),
        clearInvalid
      );
      refreshProjectOptions(clearInvalid && experimentsLoaded);
      opts(
        'branch',
        [...new Set(state.sessions.map((s) => s.branch).filter(Boolean))].toSorted(),
        clearInvalid
      );
      opts(
        'model',
        [...new Set(state.sessions.flatMap((s) => s.events.map((e) => e.model)))].toSorted(),
        clearInvalid
      );
      if (added > 0) updateLivePill(true);
      render({ reveal });
    }
  } catch (e) {
    $('status').textContent = e.message;
  }
}

async function loadExperiments({ refreshCaps = false } = {}) {
  try {
    const reqs = [fetch('/api/experiments')];
    if (refreshCaps || !expState.capabilities) {
      const url = '/api/experiments/capabilities';
      reqs.push(fetch(refreshCaps ? `${url}?refresh=1` : url));
    }
    const [expRes, capsRes] = await Promise.all(reqs);
    if (expRes.ok) {
      const data = await expRes.json();
      expState.experiments = data.experiments || [];
      expState.activeId = data.activeId || null;
      const activeIds = new Set();
      for (const lr of data.liveRuns || []) {
        activeIds.add(lr.runId);
        ui.expLiveRuns.set(lr.runId, { ...ui.expLiveRuns.get(lr.runId), ...lr });
      }
      for (const key of ui.expLiveRuns.keys()) {
        if (!activeIds.has(key)) ui.expLiveRuns.delete(key);
      }
      syncElapsedTicker();
      experimentsLoaded = true;
      refreshProjectOptions(Boolean(state.scan?.last) && !state.scan?.scanning);
    }
    if (capsRes?.ok) {
      expState.capabilities = await capsRes.json();
    }
    if (ui.tab === 'experiments' || ui.tab === 'highscores') render();
    if (ui.drawerRunId) syncOpenRunDrawerAfterExperimentsUpdate();
  } catch {}
}

function syncElapsedTicker() {
  const hasLive = ui.expLiveRuns.size > 0;
  if (hasLive && !liveElapsedTicker) {
    liveElapsedTicker = setInterval(() => {
      if (!ui.expLiveRuns.size) {
        clearInterval(liveElapsedTicker);
        liveElapsedTicker = null;
        return;
      }
      const now = Date.now();
      for (const el of document.querySelectorAll('[data-live-elapsed]')) {
        const started = Number(el.dataset.startedAt || 0);
        if (started > 0) el.textContent = fmtDur(Math.max(0, now - started));
      }
      for (const el of document.querySelectorAll('[data-live-speed]')) {
        const live = ui.expLiveRuns.get(el.dataset.liveSpeed);
        if (!live) continue;
        const speedMs = liveAgentElapsedMs(live, now);
        const tps = calcTokPerSec(live.counters?.output || 0, speedMs);
        el.textContent = fmtSpeed(tps);
      }
    }, 1000);
  } else if (!hasLive && liveElapsedTicker) {
    clearInterval(liveElapsedTicker);
    liveElapsedTicker = null;
  }
}

function patchLiveRunRow(d) {
  if (!d?.runId || d.experimentId !== ui.selectedExpId) return false;
  const idEsc = CSS.escape(d.runId);
  const row = document.querySelector(`[data-live-run-row="${idEsc}"]`);
  if (!row) return false;
  const statusEl = row.querySelector(`[data-live-row-status="${idEsc}"]`);
  if (statusEl && d.phase) {
    statusEl.innerHTML = `<span class="pill-badge ${d.phase === 'verify_queued' ? 'warn' : 'running'}">${esc(phaseLabel(d.phase))}</span>`;
  }
  const verifyEl = row.querySelector(`[data-live-row-verify="${idEsc}"]`);
  if (verifyEl && verifyEl.dataset.hasVerify === '1' && d.phase) {
    verifyEl.innerHTML =
      d.phase === 'verify_queued'
        ? '<span class="pill-badge warn">QUEUED</span>'
        : d.phase === 'verify'
          ? '<span class="pill-badge running">VERIFYING</span>'
          : '<span class="muted">—</span>';
  }
  const elapsedEl = row.querySelector(`[data-live-elapsed="${idEsc}"]`);
  if (elapsedEl) {
    if (d.startedAt) elapsedEl.dataset.startedAt = String(d.startedAt);
    const elapsedMs = d.startedAt ? Math.max(0, Date.now() - d.startedAt) : d.elapsedMs;
    if (elapsedMs != null) elapsedEl.textContent = fmtDur(elapsedMs);
  }
  if (d.counters) {
    const tok = d.counters.total || 0;
    const out = d.counters.output || 0;
    const cost = d.counters.estCostUsd;
    const speedEl = row.querySelector(`[data-live-speed="${idEsc}"]`);
    if (speedEl) {
      const speedMs = liveAgentElapsedMs(d);
      const tps = calcTokPerSec(out, speedMs);
      speedEl.textContent = fmtSpeed(tps);
      if (tps != null) speedEl.title = `${fmt(out)} out tok / ${fmtDur(speedMs)}`;
    }
    const tokEl = row.querySelector(`[data-live-row-tokens="${idEsc}"]`);
    if (tokEl) tokEl.textContent = tok ? fmt(tok) : '—';
    const credits = d.counters.credits;
    const creditsEl = row.querySelector(`[data-live-row-credits="${idEsc}"]`);
    if (creditsEl) {
      creditsEl.textContent =
        credits != null && (tok > 0 || credits > 0) ? fmtCredits(credits) : '—';
    }
    const costEl = row.querySelector(`[data-live-row-cost="${idEsc}"]`);
    if (costEl) costEl.textContent = cost != null && (tok > 0 || cost > 0) ? usd(cost) : '—';
  }
  if (d.diffStats) {
    const diffEl = row.querySelector(`[data-live-row-diff="${idEsc}"]`);
    if (diffEl) {
      const df = d.diffStats.files || 0;
      diffEl.textContent = df
        ? `+${d.diffStats.added || 0}/-${d.diffStats.deleted || 0} (${df}f)`
        : '—';
    }
  }
  return true;
}

function patchLiveAgentCard(d) {
  if (!d?.runId || d.experimentId !== ui.selectedExpId) return false;
  patchLiveRunRow(d);
  const card = document.querySelector(`[data-live-card="${CSS.escape(d.runId)}"]`);
  if (!card) return false;
  const phaseEl = card.querySelector(`[data-live-phase="${CSS.escape(d.runId)}"]`);
  if (phaseEl && d.phase) {
    phaseEl.textContent = phaseLabel(d.phase);
    phaseEl.className = `pill-badge ${d.phase === 'verify_queued' ? 'warn' : 'running'}`;
  }
  const summaryEl = card.querySelector(`[data-live-summary="${CSS.escape(d.runId)}"]`);
  if (summaryEl && d.latestSummary) summaryEl.textContent = d.latestSummary;
  const statsEl = card.querySelector(`[data-live-stats="${CSS.escape(d.runId)}"]`);
  if (statsEl && d.counters) {
    const elapsedMs = d.startedAt ? Math.max(0, Date.now() - d.startedAt) : d.elapsedMs;
    const calls = d.counters.toolCalls || 0;
    const turns = d.counters.turns || 0;
    const tokens = d.counters.total || 0;
    const cost = d.counters.estCostUsd || 0;
    const df = d.diffStats?.files || 0;
    const da = d.diffStats?.added || 0;
    const dd = d.diffStats?.deleted || 0;
    statsEl.innerHTML = `<span data-live-elapsed="${esc(d.runId)}" data-started-at="${d.startedAt || ''}">${elapsedMs != null ? esc(fmtDur(elapsedMs)) : '—'}</span>
      <span>${calls} calls${turns ? ` · ${turns}t` : ''}</span>
      ${tokens > 0 ? `<span>${esc(compact(tokens))} tok${cost > 0 ? ` · ${esc(usd(cost))}` : ''}</span>` : ''}
      <span>${df ? `${df}f +${da}/-${dd}` : '0 files'}</span>`;
  }
  return true;
}

function patchLiveBanner(ev) {
  if (ev.kind === 'arena_progress') {
    const text = `${ev.phase || 'arena'}: ${ev.tail || ''}`;
    const noteEl = document.querySelector(
      `[data-arena-live-note="${CSS.escape(ev.experimentId)}"]`
    );
    if (noteEl) noteEl.textContent = text;
    const tailEl = $('exp-live-tail');
    if (tailEl && ev.experimentId === ui.selectedExpId) {
      tailEl.textContent = text;
      return true;
    }
    return false;
  }
  return patchLiveAgentCard(ev);
}

function hotSwapCss() {
  const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
  if (!links.length) return false;
  for (const link of links) {
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin) continue;
    url.searchParams.set('t', String(Date.now()));
    const next = link.cloneNode();
    next.href = url.toString();
    next.addEventListener('load', () => link.remove(), { once: true });
    next.addEventListener('error', () => next.remove(), { once: true });
    link.after(next);
  }
  return true;
}

function connectStream() {
  const wantLive = isLiveView() ? '1' : '0';
  if (sse && sseLiveParam === wantLive) return;
  if (sse) {
    sse.close();
    sse = null;
  }
  if (typeof EventSource === 'undefined') return;
  sseLiveParam = wantLive;
  try {
    const es = new EventSource(`/api/events?live=${wantLive}`);
    sse = es;
    es.addEventListener('ready', (ev) => {
      sseConnected = true;
      updateLivePill(false);
      try {
        const d = JSON.parse(ev.data);
        if (d.bootId) {
          if (serverBootId && serverBootId !== d.bootId) {
            location.reload();
            return;
          }
          serverBootId = d.bootId;
        }
        updateStatusText(d.scan);
        if (d.version && d.version !== state.version) void load();
      } catch {}
    });
    es.addEventListener('reload', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.cssOnly && hotSwapCss()) return;
      } catch {}
      location.reload();
    });
    es.addEventListener('scan', (ev) => {
      try {
        updateStatusText(JSON.parse(ev.data).scan);
      } catch {}
      const curMin = Math.floor(Date.now() / 60000);
      if (
        ui.tab === 'overview' &&
        $('period').value === 'live1h' &&
        !ui.customDay &&
        curMin !== lastLiveMinute &&
        !$('edit').open &&
        !$('exp-modal').open
      ) {
        lastLiveMinute = curMin;
        render();
      }
    });
    es.addEventListener('update', () => {
      updateLivePill(true);
      if (!$('edit').open && !$('exp-modal').open) void load();
    });
    es.addEventListener('experiment', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.kind === 'run_activity') {
          const prevLive = ui.expLiveRuns.get(d.runId);
          const diffChanged =
            prevLive?.diffStats?.files !== d.diffStats?.files ||
            prevLive?.diffStats?.added !== d.diffStats?.added ||
            prevLive?.diffStats?.deleted !== d.diffStats?.deleted;
          const agentElapsedMs =
            d.phase === 'agent' || d.phase === 'setup'
              ? null
              : (prevLive?.agentElapsedMs ??
                (prevLive?.startedAt
                  ? Math.max(0, Date.now() - prevLive.startedAt)
                  : (d.elapsedMs ?? prevLive?.elapsedMs ?? null)));
          const summary = {
            runId: d.runId,
            experimentId: d.experimentId,
            variantId: d.variantId,
            variantLabel: d.variantLabel,
            repeatIndex: d.repeatIndex,
            agent: d.agent,
            model: d.model,
            phase: d.phase,
            startedAt: d.startedAt,
            elapsedMs: d.elapsedMs,
            agentElapsedMs,
            counters: d.counters,
            diffStats: d.diffStats,
            filesChanged: d.filesChanged || prevLive?.filesChanged || [],
            latestSummary: d.latestSummary,
            eventCount: d.eventCount
          };
          ui.expLiveRuns.set(d.runId, summary);
          syncElapsedTicker();

          const snap = liveRunSnapshots.get(d.runId);
          if (snap) {
            snap.phase = d.phase;
            snap.elapsedMs = d.elapsedMs;
            snap.counters = d.counters;
            snap.diffStats = d.diffStats;
            if (d.filesChanged?.length) snap.files = d.filesChanged;
            if (d.events?.length) snap.events = mergeTraceEvents(snap.events, d.events);
          }

          const patchedCard = patchLiveAgentCard(summary);
          if (ui.drawerRunId === d.runId) {
            patchOpenRunDrawerActivity(d.runId, d.events || []);
            const hasFileEvent = (d.events || []).some((e) => traceMatchesFilter(e, 'files'));
            if (ui.runDrawerTab === 'diff' && (diffChanged || hasFileEvent)) {
              scheduleLiveDiffRefresh(d.runId);
            }
          }
          if (!patchedCard && ui.tab === 'experiments' && d.experimentId === ui.selectedExpId) {
            if (!ui.drawerRunId) render();
          }
          return;
        }
        if (d.kind === 'run_progress') {
          const cur = ui.expLiveRuns.get(d.runId);
          if (cur) {
            cur.phase = d.phase || cur.phase;
            cur.elapsedMs = d.elapsedMs ?? cur.elapsedMs;
            if (cur.phase === 'agent' || cur.phase === 'setup') {
              cur.agentElapsedMs = null;
            } else if (Number.isFinite(d.elapsedMs) && d.elapsedMs > 0) {
              cur.agentElapsedMs = d.elapsedMs;
            }
            if (d.tail) cur.latestSummary = d.tail;
            patchLiveAgentCard(cur);
          }
          return;
        }
        if (d.kind === 'arena_progress') {
          ui.expArenaProgress = { ...ui.expArenaProgress, ...d };
          if (!patchLiveBanner(d) && ui.tab === 'experiments') render();
          return;
        }
        if (d.kind === 'run_started') {
          if (d.live) {
            ui.expLiveRuns.set(d.runId, d.live);
          } else {
            ui.expLiveRuns.set(d.runId, {
              runId: d.runId,
              experimentId: d.experimentId,
              variantLabel: d.variantLabel,
              repeatIndex: d.repeatIndex,
              phase: 'setup',
              startedAt: Date.now(),
              elapsedMs: 0,
              counters: { turns: 0, toolCalls: 0, total: 0, estCostUsd: 0 },
              diffStats: { files: 0, added: 0, deleted: 0 },
              latestSummary: 'Starting worktree…'
            });
          }
          syncElapsedTicker();
        } else if (d.kind === 'run_done') {
          ui.expLiveRuns.delete(d.runId);
          liveRunSnapshots.delete(d.runId);
          syncElapsedTicker();
        } else if (d.kind === 'experiment_done' || d.kind === 'arena_done') {
          if (d.kind === 'experiment_done') {
            for (const [rid, lr] of ui.expLiveRuns.entries()) {
              if (lr.experimentId === d.experimentId) {
                ui.expLiveRuns.delete(rid);
                liveRunSnapshots.delete(rid);
              }
            }
            syncElapsedTicker();
          }
          if (ui.expArenaProgress?.experimentId === d.experimentId) {
            ui.expArenaProgress = null;
          }
        }
        if (d.runId) runDetailCache.delete(d.runId);
        if (d.kind === 'external_sync') runDetailCache.clear();
        if (d.kind === 'arena_done') {
          if (d.experimentId) {
            for (const [rid, cached] of runDetailCache.entries()) {
              if (cached?.experiment_id === d.experimentId) runDetailCache.delete(rid);
            }
          } else {
            runDetailCache.clear();
          }
        }
        if (!$('exp-modal').open && !$('replay-modal')?.open) void loadExperiments();
      } catch {}
    });
    es.addEventListener('error', () => {
      sseConnected = false;
      updateLivePill(false);
    });
  } catch {
    sseConnected = false;
    updateLivePill(false);
  }
}

const expDrag = {
  active: false,
  dragging: false,
  pointerId: null,
  startClientX: 0,
  startClientY: 0,
  startPageX: 0,
  startPageY: 0,
  additive: false,
  baseIds: new Set(),
  marqueeEl: null,
  suppressClick: false
};

function syncExpDragDom() {
  const count = ui.selectedExpIds.size;
  const total = visibleExperiments().length;
  for (const card of document.querySelectorAll('.exp-list .exp-card[data-exp-id]')) {
    const on = ui.selectedExpIds.has(card.dataset.expId);
    card.classList.toggle('multi-selected', on);
    const btn = card.querySelector('.exp-card-select');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const delBtn = card.querySelector('.exp-card-delete');
    if (delBtn) {
      delBtn.title = on && count > 1 ? `Delete ${count} selected experiments` : 'Delete experiment';
    }
  }
  const topActions = $('exp-top-actions');
  if (topActions) topActions.innerHTML = renderExpTopActions(count, total);
  const existing = $('exp-bulk-bar');
  const html = renderExpBulkBar(count, total);
  if (!html) {
    existing?.remove();
  } else if (existing) {
    existing.outerHTML = html;
  } else {
    $('content')?.insertAdjacentHTML('beforeend', html);
  }
}

async function bulkDeleteExperiments(ids) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (!uniqueIds.length || ui.bulkDeletingExps) return;
  ui.bulkDeletingExps = true;
  render();
  try {
    const r = await fetch('/api/experiments', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: uniqueIds })
    });
    if (r.status === 404) {
      // Fallback if running server predates batch DELETE /api/experiments route.
      for (const id of uniqueIds) {
        const res = await fetch(`/api/experiments/${encodeURIComponent(id)}`, {
          method: 'DELETE'
        });
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      }
    } else if (!r.ok) {
      const err = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    for (const id of uniqueIds) ui.selectedExpIds.delete(id);
    if (ui.selectedExpId && uniqueIds.includes(ui.selectedExpId)) ui.selectedExpId = null;
    if (ui.expAnchorId && uniqueIds.includes(ui.expAnchorId)) ui.expAnchorId = null;
  } catch (err) {
    $('status').textContent = `Delete failed: ${err.message}`;
  } finally {
    ui.bulkDeletingExps = false;
    await loadExperiments();
    render();
  }
}

function finishExpDrag(commit) {
  if (!expDrag.active) return;
  const wasDragging = expDrag.dragging;
  expDrag.active = false;
  expDrag.dragging = false;
  expDrag.pointerId = null;
  expDrag.marqueeEl?.remove();
  expDrag.marqueeEl = null;
  document.body.classList.remove('is-marquee-selecting');
  if (wasDragging) {
    expDrag.suppressClick = true;
    setTimeout(() => {
      expDrag.suppressClick = false;
    }, 0);
    if (commit) {
      const lastSelected = [...ui.selectedExpIds].at(-1) || null;
      if (lastSelected) ui.expAnchorId = lastSelected;
      render();
    }
  }
}

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.pointerType === 'touch') return;
  if (ui.tab !== 'experiments') return;
  const listEl = e.target.closest?.('.exp-list');
  if (!listEl || e.target.closest?.('[data-exp-delete]')) return;
  if (e.shiftKey) e.preventDefault();
  expDrag.active = true;
  expDrag.dragging = false;
  expDrag.pointerId = e.pointerId;
  expDrag.startClientX = e.clientX;
  expDrag.startClientY = e.clientY;
  expDrag.startPageX = e.clientX + window.scrollX;
  expDrag.startPageY = e.clientY + window.scrollY;
  expDrag.additive = e.shiftKey || e.metaKey || e.ctrlKey;
  expDrag.baseIds = expDrag.additive ? new Set(ui.selectedExpIds) : new Set();
});

/* Delegated Events */
document.addEventListener('pointermove', (e) => {
  if (expDrag.active && e.pointerId === expDrag.pointerId) {
    if (!expDrag.dragging) {
      const dist = Math.hypot(e.clientX - expDrag.startClientX, e.clientY - expDrag.startClientY);
      if (dist >= 6) {
        expDrag.dragging = true;
        window.getSelection?.()?.removeAllRanges();
        document.body.classList.add('is-marquee-selecting');
        const box = document.createElement('div');
        box.className = 'exp-marquee';
        document.body.appendChild(box);
        expDrag.marqueeEl = box;
      }
    }
    if (expDrag.dragging) {
      const curPageX = e.clientX + window.scrollX;
      const curPageY = e.clientY + window.scrollY;
      const pageRect = {
        left: Math.min(expDrag.startPageX, curPageX),
        top: Math.min(expDrag.startPageY, curPageY),
        right: Math.max(expDrag.startPageX, curPageX),
        bottom: Math.max(expDrag.startPageY, curPageY)
      };
      if (expDrag.marqueeEl) {
        expDrag.marqueeEl.style.left = `${pageRect.left - window.scrollX}px`;
        expDrag.marqueeEl.style.top = `${pageRect.top - window.scrollY}px`;
        expDrag.marqueeEl.style.width = `${pageRect.right - pageRect.left}px`;
        expDrag.marqueeEl.style.height = `${pageRect.bottom - pageRect.top}px`;
      }
      const next = new Set(expDrag.baseIds);
      for (const card of document.querySelectorAll('.exp-list .exp-card[data-exp-id]')) {
        const cr = card.getBoundingClientRect();
        const cardPageRect = {
          left: cr.left + window.scrollX,
          top: cr.top + window.scrollY,
          right: cr.right + window.scrollX,
          bottom: cr.bottom + window.scrollY
        };
        if (rectsIntersect(pageRect, cardPageRect)) next.add(card.dataset.expId);
      }
      ui.selectedExpIds = next;
      syncExpDragDom();
      return;
    }
  }
  const target = e.target.closest?.('[data-hud]');
  if (target) showHud(target.dataset.hud, e.clientX, e.clientY);
  else hideHud();
  syncScatterHighlight(e.target);
});

const activeScatterHighlight = { panel: null, variantId: null };

function syncScatterHighlight(eventTarget) {
  const match = eventTarget?.closest?.('[data-scatter-variant]') || null;
  const panel = match?.closest?.('.panel') || null;
  const variantId = match?.dataset.scatterVariant || null;
  if (panel === activeScatterHighlight.panel && variantId === activeScatterHighlight.variantId) {
    return;
  }

  const prevPanel = activeScatterHighlight.panel;
  if (prevPanel && prevPanel.isConnected) {
    const prevBox = prevPanel.querySelector('[data-scatter-chart]');
    prevBox?.classList.remove('has-highlight');
    prevBox?.querySelectorAll('.scatter-dot.is-highlighted').forEach((el) => {
      el.classList.remove('is-highlighted');
    });
    prevBox?.querySelectorAll('.scatter-crosshair-h, .scatter-crosshair-v').forEach((el) => {
      el.classList.remove('is-visible');
    });
    prevPanel.querySelectorAll('tr.is-scatter-linked').forEach((el) => {
      el.classList.remove('is-scatter-linked');
    });
  }

  activeScatterHighlight.panel = panel;
  activeScatterHighlight.variantId = variantId;
  if (!panel || !variantId) return;

  const box = panel.querySelector('[data-scatter-chart]');
  if (box) {
    let matchedDot = null;
    for (const dot of box.querySelectorAll('.scatter-dot')) {
      if (dot.dataset.scatterVariant === variantId) {
        matchedDot = dot;
        break;
      }
    }
    if (matchedDot) {
      box.classList.add('has-highlight');
      matchedDot.classList.add('is-highlighted');
      const color = matchedDot.style.getPropertyValue('--dot-color');
      const chH = box.querySelector('.scatter-crosshair-h');
      const chV = box.querySelector('.scatter-crosshair-v');
      if (chH) {
        chH.style.top = `${matchedDot.dataset.yPct}%`;
        chH.style.setProperty('--highlight-color', color);
        chH.classList.add('is-visible');
      }
      if (chV) {
        chV.style.left = `${matchedDot.dataset.xPct}%`;
        chV.style.setProperty('--highlight-color', color);
        chV.classList.add('is-visible');
      }
    }
  }

  for (const row of panel.querySelectorAll('tr[data-scatter-variant]')) {
    if (row.dataset.scatterVariant === variantId) {
      row.classList.add('is-scatter-linked');
    }
  }
}

document.addEventListener('pointerleave', () => syncScatterHighlight(null));
document.addEventListener('focusin', (e) => {
  if (e.target?.closest?.('.scatter-dot')) syncScatterHighlight(e.target);
});
document.addEventListener('focusout', (e) => {
  if (e.target?.closest?.('.scatter-dot')) syncScatterHighlight(null);
});

document.addEventListener('pointerup', (e) => {
  if (expDrag.active && e.pointerId === expDrag.pointerId) finishExpDrag(true);
});

document.addEventListener('pointercancel', (e) => {
  if (expDrag.active && e.pointerId === expDrag.pointerId) finishExpDrag(false);
});

document.addEventListener('click', (e) => {
  const editBtn = e.target.closest?.('[data-edit]');
  if (editBtn) {
    e.stopPropagation();
    openEdit(editBtn.dataset.edit);
    return;
  }

  const copyBtn = e.target.closest?.('[data-copy]');
  if (copyBtn) {
    e.stopPropagation();
    const text = copyBtn.dataset.copy;
    const orig = copyBtn.dataset.origLabel ?? copyBtn.textContent;
    copyBtn.dataset.origLabel = orig;
    void (async () => {
      if (!navigator.clipboard) return;
      try {
        await navigator.clipboard.writeText(text);
        clearTimeout(Number(copyBtn.dataset.copyTimer));
        copyBtn.textContent = '✓ Copied';
        copyBtn.classList.add('copied');
        copyBtn.dataset.copyTimer = String(
          setTimeout(() => {
            copyBtn.textContent = orig;
            copyBtn.classList.remove('copied');
          }, 1500)
        );
      } catch {}
    })();
    return;
  }

  const promptImgBtn = e.target.closest?.('[data-prompt-img]');
  if (promptImgBtn) {
    const key = promptImgBtn.dataset.promptImg;
    const src = promptImgBtn.dataset.promptImgSrc;
    const name = promptImgBtn.dataset.promptImgName || 'Screenshot';
    const previews = promptImgBtn.closest('.prompt-item')?.querySelector('.prompt-img-previews');
    if (ui.expandedPromptImages.has(key)) {
      ui.expandedPromptImages.delete(key);
      promptImgBtn.classList.remove('active');
      promptImgBtn.setAttribute('aria-expanded', 'false');
      previews?.querySelector(`[data-prompt-img-box="${CSS.escape(key)}"]`)?.remove();
    } else {
      ui.expandedPromptImages.add(key);
      promptImgBtn.classList.add('active');
      promptImgBtn.setAttribute('aria-expanded', 'true');
      if (previews) {
        previews.insertAdjacentHTML('beforeend', renderPromptInlineImage(key, src, name));
        previews.lastElementChild?.scrollIntoView({ block: 'nearest' });
      }
    }
    return;
  }

  const zoomBtn = e.target.closest?.('[data-img-zoom-src]');
  if (zoomBtn) {
    const dlg = $('img-lightbox');
    const img = $('img-lightbox-img');
    const titleEl = $('img-lightbox-title');
    if (dlg && img) {
      img.src = zoomBtn.dataset.imgZoomSrc;
      img.alt = zoomBtn.dataset.imgZoomName || 'Screenshot';
      if (titleEl) titleEl.textContent = zoomBtn.dataset.imgZoomName || 'Screenshot';
      if (!dlg.open) dlg.showModal();
    }
    return;
  }

  if (e.target.closest?.('#img-lightbox-close') || e.target === $('img-lightbox')) {
    const dlg = $('img-lightbox');
    if (dlg?.open) dlg.close();
    return;
  }

  const closeBtn = e.target.closest?.('#drawer-close');
  if (closeBtn || e.target === $('drawer-backdrop')) {
    ui.drawerSessionId = null;
    ui.drawerRunId = null;
    ui.expandedPromptImages.clear();
    renderDrawer();
    return;
  }

  if (e.target.closest?.('#open-replay-modal')) {
    void replayWizard.open({ defaultRepo: $('project').value });
    return;
  }

  if (e.target.closest?.('#open-exp-modal')) {
    openExpModal();
    return;
  }

  const blindToggle = e.target.closest?.('[data-arena-blind-toggle]');
  if (blindToggle) {
    ui.arenaBlindMode = !ui.arenaBlindMode;
    render();
    return;
  }

  const arenaSubTab = e.target.closest?.('[data-arena-subtab]');
  if (arenaSubTab) {
    ui.arenaSubTab = arenaSubTab.dataset.arenaSubtab;
    const ids = (arenaSubTab.dataset.loadCompare || '').split(',').filter(Boolean);
    render();
    if (ui.arenaSubTab === 'compare' && ids.length) {
      void loadRunDetailsForCompare(ids);
    }
    return;
  }

  if (e.target.closest?.('[data-scroll-arena]')) {
    $('exp-arena-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  const expArenaBtn = e.target.closest?.('[data-exp-arena]');
  if (expArenaBtn) {
    const id = expArenaBtn.dataset.expArena;
    const mode = expArenaBtn.dataset.arenaMode || 'battle';
    const passingOnly = expArenaBtn.dataset.arenaPassingOnly === '1';
    ui.runningArenaExpId = id;
    if (ui.arenaError?.expId === id) ui.arenaError = null;
    render();
    void (async () => {
      try {
        const exp = expState.experiments.find((x) => x.id === id);
        const arenaCfg = resolveArenaConfig(exp, ui, {
          capabilities: expState.capabilities,
          defaultAgent: defaultAgent()
        });
        const r = await fetch(`/api/experiments/${encodeURIComponent(id)}/arena`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode,
            passingOnly,
            reviewer1: arenaCfg.reviewer1,
            reviewer2: arenaCfg.reviewer2,
            judge: arenaCfg.judge
          })
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
          ui.arenaError = { expId: id, message: err.error };
          $('status').textContent = `Arena failed: ${err.error}`;
        } else {
          delete ui.arenaDrafts[id];
        }
        runDetailCache.clear();
      } catch (err) {
        ui.arenaError = { expId: id, message: err.message || 'Request failed' };
        $('status').textContent = `Arena failed: ${ui.arenaError.message}`;
      } finally {
        ui.runningArenaExpId = null;
        await loadExperiments();
      }
    })();
    return;
  }

  const exportBtn = e.target.closest?.('[data-exp-export]');
  if (exportBtn) {
    const exp = expState.experiments.find((x) => x.id === exportBtn.dataset.expExport);
    if (!exp) return;
    void (async () => {
      const ids = (exp.runs || []).map((r) => r.id);
      await loadRunDetailsForCompare(ids, false);
      const html = buildStandaloneReportHtml(exp, runDetailCache);
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${exp.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase()}-report.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    })();
    return;
  }

  const selectExp = e.target.closest?.('[data-select-exp]');
  if (selectExp) {
    if (expDrag.suppressClick) {
      expDrag.suppressClick = false;
      return;
    }
    const targetId = selectExp.dataset.selectExp;
    const orderedIds = visibleExperiments().map((x) => x.id);
    const { selectedIds, anchorId } = selectExperimentRange(orderedIds, {
      currentIds: ui.selectedExpIds,
      anchorId: ui.expAnchorId || ui.selectedExpId,
      targetId,
      shiftKey: e.shiftKey,
      toggleKey: e.metaKey || e.ctrlKey
    });
    ui.selectedExpIds = selectedIds;
    ui.expAnchorId = anchorId;
    ui.selectedExpId = targetId;
    render();
    return;
  }

  if (e.target.closest?.('[data-exp-select-all]')) {
    const orderedIds = visibleExperiments().map((x) => x.id);
    ui.selectedExpIds = new Set(orderedIds);
    if (!ui.expAnchorId && orderedIds.length) ui.expAnchorId = orderedIds[0];
    render();
    return;
  }

  if (e.target.closest?.('[data-exp-clear-select]')) {
    ui.selectedExpIds.clear();
    render();
    return;
  }

  if (e.target.closest?.('[data-exp-bulk-delete]')) {
    void bulkDeleteExperiments([...ui.selectedExpIds]);
    return;
  }

  const expModelBtn = e.target.closest?.('[data-exp-model]');
  if (expModelBtn) {
    const m = expModelBtn.dataset.expModel || '';
    const key = m.toLowerCase();
    const existing = [...ui.expModels].find((x) => x.toLowerCase() === key);
    if (existing) ui.expModels.delete(existing);
    else if (m) ui.expModels.add(m);
    render();
    return;
  }

  const expMatchModeBtn = e.target.closest?.('[data-exp-match-mode]');
  if (expMatchModeBtn) {
    ui.expMatchMode = expMatchModeBtn.dataset.expMatchMode === 'exact' ? 'exact' : 'all';
    render();
    return;
  }

  if (e.target.closest?.('[data-exp-clear-filters]')) {
    ui.expSearch = '';
    ui.expModels.clear();
    ui.expMatchMode = 'all';
    render();
    return;
  }

  const presetBtn = e.target.closest?.('[data-exp-preset]');
  if (presetBtn) {
    const preset = presetBtn.dataset.expPreset;
    if (preset === 'harnesses' || preset === 'same-model-harnesses') {
      expAdvancedHarness = true;
      syncExpHarnessUi();
    }
    syncDraftVariantsFromDom();
    draftVariants = buildPresetVariants(preset);
    renderDraftVariants();
    return;
  }

  if (e.target.closest?.('#exp-add-variant')) {
    syncDraftVariantsFromDom();
    draftVariants.push({
      label: `Variant ${draftVariants.length + 1}`,
      isBaseline: false,
      agent: defaultAgent(),
      model: '',
      effort: 'default',
      rtk: 'off',
      graphify: 'off',
      instructions: 'project',
      customInstructions: '',
      includePersonalInstructions: false,
      skills: defaultSkillsObj(),
      mcp: 'off',
      mcpServers: [],
      uiDetailsOpen: false,
      uiSkillFilter: ''
    });
    renderDraftVariants();
    return;
  }

  const varDetails = e.target.closest?.('[data-var-details]');
  if (varDetails) {
    syncDraftVariantsFromDom();
    const idx = Number(varDetails.dataset.varDetails);
    if (draftVariants[idx]) {
      draftVariants[idx].uiDetailsOpen = !draftVariants[idx].uiDetailsOpen;
      renderDraftVariants();
    }
    return;
  }

  const varSkillBtn = e.target.closest?.('[data-var-skill]');
  if (varSkillBtn) {
    syncDraftVariantsFromDom();
    const [idxStr, name] = varSkillBtn.dataset.varSkill.split('::');
    const v = draftVariants[Number(idxStr)];
    if (v && name) {
      const sk = defaultSkillsObj(v.skills);
      sk.mode = 'select';
      sk.enable = sk.enable.includes(name)
        ? sk.enable.filter((x) => x !== name)
        : [...sk.enable, name];
      v.skills = sk;
      v.uiDetailsOpen = true;
      renderDraftVariants();
    }
    return;
  }

  const varMcpBtn = e.target.closest?.('[data-var-mcp]');
  if (varMcpBtn) {
    syncDraftVariantsFromDom();
    const [idxStr, name] = varMcpBtn.dataset.varMcp.split('::');
    const v = draftVariants[Number(idxStr)];
    if (v && name) {
      v.mcp = 'select';
      const cur = Array.isArray(v.mcpServers) ? v.mcpServers : [];
      v.mcpServers = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
      v.uiDetailsOpen = true;
      renderDraftVariants();
    }
    return;
  }

  const varDup = e.target.closest?.('[data-var-dup]');
  if (varDup) {
    syncDraftVariantsFromDom();
    const idx = Number(varDup.dataset.varDup);
    const src = draftVariants[idx];
    const copy = {
      ...src,
      skills: defaultSkillsObj(src.skills),
      mcpServers: Array.isArray(src.mcpServers) ? [...src.mcpServers] : [],
      id: '',
      isBaseline: false,
      label: `${src.label} (2)`
    };
    draftVariants.splice(idx + 1, 0, copy);
    renderDraftVariants();
    return;
  }

  const varDel = e.target.closest?.('[data-var-del]');
  if (varDel) {
    syncDraftVariantsFromDom();
    if (draftVariants.length <= 1) return;
    const idx = Number(varDel.dataset.varDel);
    draftVariants.splice(idx, 1);
    if (!draftVariants.some((v) => v.isBaseline)) draftVariants[0].isBaseline = true;
    renderDraftVariants();
    return;
  }

  const startExp = e.target.closest?.('[data-exp-start]');
  if (startExp) {
    const id = startExp.dataset.expStart;
    startExp.disabled = true;
    void (async () => {
      try {
        const r = await fetch(`/api/experiments/${encodeURIComponent(id)}/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({})
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
          $('status').textContent = `Start failed: ${err.error}`;
        }
      } finally {
        await loadExperiments();
      }
    })();
    return;
  }

  const cancelExp = e.target.closest?.('[data-exp-cancel]');
  if (cancelExp) {
    const id = cancelExp.dataset.expCancel;
    void fetch(`/api/experiments/${encodeURIComponent(id)}/cancel`, {
      method: 'POST'
    }).then(() => loadExperiments());
    return;
  }

  const rerunExp = e.target.closest?.('[data-exp-rerun]');
  if (rerunExp) {
    const id = rerunExp.dataset.expRerun;
    void fetch(`/api/experiments/${encodeURIComponent(id)}/rerun`, {
      method: 'POST'
    }).then(() => loadExperiments());
    return;
  }

  const editExp = e.target.closest?.('[data-exp-edit]');
  if (editExp) {
    const exp = expState.experiments.find((x) => x.id === editExp.dataset.expEdit);
    if (exp) {
      if (exp.mode === 'replay') void replayWizard.open({ editFrom: exp });
      else openExpModal(exp, { isEdit: true });
    }
    return;
  }

  const cloneExp = e.target.closest?.('[data-exp-clone]');
  if (cloneExp) {
    const exp = expState.experiments.find((x) => x.id === cloneExp.dataset.expClone);
    if (exp) {
      if (exp.mode === 'replay') void replayWizard.open({ cloneFrom: exp });
      else openExpModal(exp, { isEdit: false });
    }
    return;
  }

  const judgeExp = e.target.closest?.('[data-exp-judge]');
  if (judgeExp) {
    const id = judgeExp.dataset.expJudge;
    ui.judgingExpId = id;
    render();
    void (async () => {
      try {
        const exp = expState.experiments.find((x) => x.id === id);
        const r = await fetch(`/api/experiments/${encodeURIComponent(id)}/judge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            agent: exp?.judge?.agent || defaultAgent(),
            model: exp?.judge?.model || ''
          })
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
          $('status').textContent = `Judge failed: ${err.error}`;
        }
        runDetailCache.clear();
      } finally {
        ui.judgingExpId = null;
        await loadExperiments();
      }
    })();
    return;
  }

  const delExp = e.target.closest?.('[data-exp-delete]');
  if (delExp) {
    const id = delExp.dataset.expDelete;
    if (ui.selectedExpIds.has(id) && ui.selectedExpIds.size > 1) {
      void bulkDeleteExperiments([...ui.selectedExpIds]);
      return;
    }
    if (delExp.disabled) return;
    delExp.disabled = true;
    void fetch(`/api/experiments/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        ui.selectedExpIds.delete(id);
        if (ui.selectedExpId === id) ui.selectedExpId = null;
        if (ui.expAnchorId === id) ui.expAnchorId = null;
        return loadExperiments();
      })
      .catch((err) => {
        delExp.disabled = false;
        $('status').textContent = `Delete failed: ${err.message}`;
      });
    return;
  }

  const inspectRun = e.target.closest?.('[data-inspect-run]');
  if (inspectRun) {
    e.stopPropagation();
    const rid = inspectRun.dataset.inspectRun;
    const { run: summaryRun } = findRunSummaryById(rid);
    const isLive = ui.expLiveRuns.has(rid) || summaryRun?.status === 'running';
    ui.drawerSessionId = null;
    ui.drawerRunId = rid;
    ui.runDrawerTab = isLive
      ? 'activity'
      : !summaryRun?.diff_files && summaryRun?.has_final_response
        ? 'response'
        : 'diff';
    ui.runActivityFilter = 'all';
    renderDrawer();
    if (isLive) void loadLiveRunSnapshot(rid);
    return;
  }

  const actFilterBtn = e.target.closest?.('button[data-activity-filter]');
  if (actFilterBtn) {
    ui.runActivityFilter = actFilterBtn.dataset.activityFilter;
    renderRunDrawer();
    return;
  }

  const refreshDiffBtn = e.target.closest?.('[data-refresh-live-diff]');
  if (refreshDiffBtn) {
    const rid = refreshDiffBtn.dataset.refreshLiveDiff;
    refreshDiffBtn.disabled = true;
    refreshDiffBtn.textContent = 'Refreshing…';
    void loadLiveRunSnapshot(rid).finally(() => {
      if (refreshDiffBtn.isConnected) {
        refreshDiffBtn.disabled = false;
        refreshDiffBtn.textContent = '↻ Refresh diff';
      }
    });
    return;
  }

  const jumpFileBtn = e.target.closest?.('[data-jump-file]');
  if (jumpFileBtn) {
    const target = $(`diff-file-${jumpFileBtn.dataset.jumpFile}`);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  const runTabBtn = e.target.closest?.('[data-run-tab]');
  if (runTabBtn) {
    ui.runDrawerTab = runTabBtn.dataset.runTab;
    renderDrawer();
    if (ui.runDrawerTab === 'diff' && ui.drawerRunId && ui.expLiveRuns.has(ui.drawerRunId)) {
      void loadLiveRunSnapshot(ui.drawerRunId, { silent: true });
    }
    return;
  }

  const rateScoreBtn = e.target.closest?.('[data-rate-score]');
  if (rateScoreBtn && ui.drawerRunId) {
    const score = Number(rateScoreBtn.dataset.rateScore);
    const notes = $('run-rate-notes')?.value ?? '';
    void (async () => {
      const r = await fetch(`/api/experiments/runs/${encodeURIComponent(ui.drawerRunId)}/rate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ humanScore: score, humanNotes: notes })
      });
      if (r.ok) {
        const data = await r.json();
        runDetailCache.set(ui.drawerRunId, data.run);
        await loadExperiments();
        renderDrawer();
      }
    })();
    return;
  }

  const rateSaveBtn = e.target.closest?.('#run-rate-save');
  if (rateSaveBtn && ui.drawerRunId) {
    const cur = runDetailCache.get(ui.drawerRunId);
    const notes = $('run-rate-notes')?.value ?? '';
    void (async () => {
      const r = await fetch(`/api/experiments/runs/${encodeURIComponent(ui.drawerRunId)}/rate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          humanScore: cur?.human_score ?? null,
          humanNotes: notes
        })
      });
      if (r.ok) {
        const data = await r.json();
        runDetailCache.set(ui.drawerRunId, data.run);
        await loadExperiments();
        renderDrawer();
      }
    })();
    return;
  }

  const xrayModeBtn = e.target.closest?.('[data-xray-mode]');
  if (xrayModeBtn) {
    ui.xrayMode = xrayModeBtn.dataset.xrayMode;
    renderDrawer();
    return;
  }

  const bdTab = e.target.closest?.('[data-bd-tab]');
  if (bdTab) {
    ui.breakdownTab = bdTab.dataset.bdTab;
    render();
    return;
  }

  const hmTab = e.target.closest?.('[data-hm-tab]');
  if (hmTab) {
    ui.heatmapTab = hmTab.dataset.hmTab;
    render();
    return;
  }

  if (e.target.closest?.('[data-toggle-insights]')) {
    ui.showAllInsights = !ui.showAllInsights;
    render();
    return;
  }

  const goTab = e.target.closest?.('[data-go-tab]');
  if (goTab) {
    setTab(goTab.dataset.goTab);
    if (ui.tab === 'experiments' || ui.tab === 'highscores') void loadExperiments();
    render({ reveal: true });
    return;
  }

  const tsortEl = e.target.closest?.('[data-tsort]');
  if (tsortEl) {
    ui.sorts = toggleTableSort(ui.sorts, tsortEl.dataset.tsort, tsortEl.dataset.tkey);
    persistTableSorts();
    render();
    return;
  }

  const hsGroupEl = e.target.closest?.('[data-hs-group]');
  if (hsGroupEl) {
    ui.hsGroupBy = hsGroupEl.dataset.hsGroup === 'config' ? 'config' : 'model';
    render();
    return;
  }

  const hsModeEl = e.target.closest?.('[data-hs-mode]');
  if (hsModeEl) {
    ui.hsMode = hsModeEl.dataset.hsMode || 'all';
    render();
    return;
  }

  const hsMinRunsEl = e.target.closest?.('[data-hs-min-runs]');
  if (hsMinRunsEl) {
    ui.hsMinRuns = Math.max(1, Number(hsMinRunsEl.dataset.hsMinRuns) || 1);
    render();
    return;
  }

  const hsAgentEl = e.target.closest?.('[data-hs-agent]');
  if (hsAgentEl) {
    const ag = hsAgentEl.dataset.hsAgent || '';
    ui.hsAgent = ui.hsAgent === ag ? '' : ag;
    render();
    return;
  }

  if (e.target.closest?.('[data-hs-clear]')) {
    ui.hsSearch = '';
    ui.hsMode = 'all';
    ui.hsAgent = '';
    ui.hsMinRuns = 1;
    ui.hsScoredOnly = false;
    render();
    return;
  }

  const hsOpenModel = e.target.closest?.('[data-hs-open-model]');
  if (hsOpenModel) {
    ui.expSearch = '';
    ui.expModels = new Set([hsOpenModel.dataset.hsOpenModel]);
    ui.expMatchMode = 'all';
    setTab('experiments');
    render({ reveal: true });
    return;
  }

  const hsOpenQuery = e.target.closest?.('[data-hs-open-query]');
  if (hsOpenQuery) {
    ui.expModels.clear();
    ui.expMatchMode = 'all';
    ui.expSearch = hsOpenQuery.dataset.hsOpenQuery || '';
    setTab('experiments');
    render({ reveal: true });
    return;
  }

  const clearBtn = e.target.closest?.('[data-clear]');
  if (clearBtn) {
    const k = clearBtn.dataset.clear;
    if (k === 'all') {
      ui.customDay = null;
      $('provider').value = '';
      $('project').value = '';
      $('branch').value = '';
      $('model').value = '';
    } else if (k === 'customDay') {
      ui.customDay = null;
    } else {
      $(k).value = '';
    }
    persistSelections();
    connectStream();
    render();
    return;
  }

  const branchFilterBtn = e.target.closest?.('[data-filter-branch]');
  if (branchFilterBtn) {
    const br = branchFilterBtn.dataset.filterBranch;
    const proj = branchFilterBtn.dataset.filterProj || '';
    const same = $('branch').value === br && (!proj || $('project').value === proj);
    $('branch').value = same ? '' : br;
    if (!same && proj && /^(main|master|develop|dev)$/i.test(br)) $('project').value = proj;
    persistSelections();
    render();
    return;
  }

  const focusBranchBtn = e.target.closest?.('[data-focus-branch]');
  if (focusBranchBtn) {
    e.stopPropagation();
    $('branch').value = focusBranchBtn.dataset.focusBranch;
    if (focusBranchBtn.dataset.focusProj) $('project').value = focusBranchBtn.dataset.focusProj;
    ui.drawerSessionId = null;
    setTab('overview');
    renderDrawer();
    render({ reveal: true });
    return;
  }

  const openBranchRow = e.target.closest?.('[data-open-branch]');
  if (openBranchRow) {
    $('branch').value = openBranchRow.dataset.openBranch;
    if (openBranchRow.dataset.openProj) $('project').value = openBranchRow.dataset.openProj;
    setTab('sessions');
    render({ reveal: true });
    return;
  }

  const filterBtn = e.target.closest?.('[data-filter-type]');
  if (filterBtn) {
    const type = filterBtn.dataset.filterType;
    const val = filterBtn.dataset.filterVal;
    const selEl = $(type);
    if (selEl) {
      if (type === 'period') {
        selEl.value = val;
        ui.customDay = null;
      } else {
        selEl.value = selEl.value === val ? '' : val;
      }
      persistSelections();
      if (type === 'period') connectStream();
      render();
    }
    return;
  }

  const dayEl = e.target.closest?.('[data-day]');
  if (dayEl) {
    const d = dayEl.dataset.day;
    ui.customDay = ui.customDay === d ? null : d;
    persistSelections();
    connectStream();
    render();
    return;
  }

  const xrayEl = e.target.closest?.('[data-xray]');
  if (xrayEl) {
    ui.drawerRunId = null;
    ui.drawerSessionId = xrayEl.dataset.xray;
    renderDrawer();
  }
});

function updateArenaDraft(expId, party, field, value) {
  const exp = expState.experiments.find((x) => x.id === expId);
  const base = resolveArenaConfig(exp, ui, {
    capabilities: expState.capabilities,
    defaultAgent: defaultAgent()
  });
  const next = {
    reviewer1: { ...base.reviewer1 },
    reviewer2: { ...base.reviewer2 },
    judge: { ...base.judge }
  };
  if (!next[party]) return next;
  next[party][field] = value;
  if (field === 'agent') next[party].model = '';
  ui.arenaDrafts[expId] = next;
  return next;
}

document.addEventListener('input', (e) => {
  if (e.target.id === 'session-search') {
    ui.sessionSearch = e.target.value;
    const tbody = $('sessions-tbody');
    if (tbody) {
      const sel = selectData(state.sessions, currentFilters());
      tbody.innerHTML = renderSessionRows(sel.sessions);
    }
  } else if (e.target.id === 'branch-search') {
    ui.branchSearch = e.target.value;
    const tbody = $('branches-tbody');
    if (tbody) {
      const sel = selectData(state.sessions, currentFilters());
      tbody.innerHTML = renderBranchRows(computeBranchCosts(sel.sessions).items);
    }
  } else if (e.target.id === 'exp-search') {
    ui.expSearch = e.target.value;
    render();
  } else if (e.target.id === 'hs-search') {
    ui.hsSearch = e.target.value;
    render();
  } else if (e.target.dataset?.varSkillSearch !== undefined) {
    const idx = Number(e.target.dataset.varSkillSearch);
    if (draftVariants[idx]) {
      const pos = e.target.selectionStart;
      draftVariants[idx].uiSkillFilter = e.target.value;
      renderDraftVariants();
      const next = document.querySelector(`[data-var-skill-search="${idx}"]`);
      if (next) {
        next.focus();
        if (pos !== null) next.setSelectionRange(pos, pos);
      }
    }
  } else if (e.target.dataset?.arenaCfg && e.target.dataset.arenaField === 'model') {
    const expId = e.target.dataset.arenaCfg;
    const next = updateArenaDraft(expId, e.target.dataset.arenaParty, 'model', e.target.value);
    const sumEl = document.querySelector(`[data-arena-config-summary="${CSS.escape(expId)}"]`);
    if (sumEl) sumEl.textContent = formatArenaConfigSummary(next);
  }
});

document.addEventListener(
  'toggle',
  (e) => {
    const key = e.target?.dataset?.detailsKey;
    if (!key) return;
    ui.detailsOpen.set(key, Boolean(e.target.open));
  },
  true
);

document.addEventListener('change', (e) => {
  if (e.target.id === 'hide-default-branches') {
    ui.hideDefaultBranches = e.target.checked;
    render();
  } else if (e.target.id === 'manual-cross-model') {
    ui.manualCrossModel = e.target.checked;
    render();
  } else if (e.target.id === 'hs-scored-only') {
    ui.hsScoredOnly = e.target.checked;
    render();
  } else if (e.target.name === 'judgeEnabled') {
    $('exp-judge-fields').style.display = e.target.checked ? '' : 'none';
  } else if (e.target.id === 'exp-advanced-harness') {
    syncDraftVariantsFromDom();
    expAdvancedHarness = e.target.checked;
    if (!expAdvancedHarness) {
      const ag = defaultAgent();
      draftVariants = draftVariants.map((v) => ({ ...v, agent: ag }));
      setComboValue('exp-judge-agent-combo', ag);
      setComboOptions('exp-judge-model-combo', knownModelList(ag), { clearInvalid: false });
    }
    syncExpHarnessUi();
    renderDraftVariants();
  } else if (e.target.name === 'repo' && e.target.closest?.('#expform')) {
    void loadExpRepoScripts(e.target.value);
    void loadExpConfigContext(e.target.value, $('expform')?.elements?.baseRef?.value || 'HEAD');
  } else if (e.target.name === 'judgeAgent' && e.target.closest?.('#expform')) {
    setComboOptions('exp-judge-model-combo', knownModelList(e.target.value), {
      clearInvalid: false
    });
  } else if (e.target.dataset?.arenaCfg && e.target.dataset.arenaField === 'agent') {
    updateArenaDraft(
      e.target.dataset.arenaCfg,
      e.target.dataset.arenaParty,
      'agent',
      e.target.value
    );
    ui.detailsOpen.set(`arena-config:${e.target.dataset.arenaCfg}`, true);
    render();
  } else if (e.target.dataset?.arenaCompare) {
    if (e.target.dataset.arenaCompare === 'left') ui.compareLeftRunId = e.target.value;
    else ui.compareRightRunId = e.target.value;
    render();
    void loadRunDetailsForCompare([e.target.value]);
  } else if (
    e.target.dataset?.vf === 'agent' ||
    e.target.dataset?.vf === 'instructions' ||
    e.target.dataset?.vf === 'skillsMode' ||
    e.target.dataset?.vf === 'mcp' ||
    e.target.dataset?.vf === 'isBaseline'
  ) {
    syncDraftVariantsFromDom();
    const cardIdx = Number(e.target.closest?.('.var-card')?.dataset?.varIdx);
    if (
      Number.isInteger(cardIdx) &&
      draftVariants[cardIdx] &&
      ((e.target.dataset.vf === 'skillsMode' && e.target.value === 'select') ||
        (e.target.dataset.vf === 'mcp' && e.target.value === 'select'))
    ) {
      draftVariants[cardIdx].uiDetailsOpen = true;
    }
    renderDraftVariants();
  }
});

document.addEventListener('keydown', (e) => {
  const modalOpen =
    $('edit').open || $('exp-modal').open || $('replay-modal')?.open || $('img-lightbox')?.open;
  if (modalOpen) return;
  if (e.key === 'Escape') {
    if (ui.drawerSessionId || ui.drawerRunId) {
      ui.drawerSessionId = null;
      ui.drawerRunId = null;
      ui.expandedPromptImages.clear();
      renderDrawer();
    } else if (ui.tab === 'experiments' && ui.selectedExpIds.size > 0) {
      ui.selectedExpIds.clear();
      render();
    }
    return;
  }
  if (
    (e.key === 'Delete' || e.key === 'Backspace') &&
    ui.tab === 'experiments' &&
    ui.selectedExpIds.size > 0 &&
    !ui.drawerSessionId &&
    !ui.drawerRunId &&
    !e.target.closest?.('input, textarea, select, [contenteditable="true"]')
  ) {
    e.preventDefault();
    void bulkDeleteExperiments([...ui.selectedExpIds]);
  }
});

$('drawer').addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!img?.matches?.('img[data-prompt-img-el]')) return;
    const box = img.closest('.prompt-img-inline');
    if (box)
      box.innerHTML =
        '<span class="muted mono prompt-img-miss">Screenshot no longer available on disk.</span>';
  },
  true
);

function syncExpConcurrencyWarning() {
  const f = $('expform');
  const warn = $('exp-concurrency-warn');
  if (!f || !warn) return;
  warn.hidden = !(Number(f.elements.concurrency?.value) > 1);
}

$('expform')?.elements?.concurrency?.addEventListener('input', syncExpConcurrencyWarning);
$('expform')?.elements?.concurrency?.addEventListener('change', syncExpConcurrencyWarning);

$('expform').addEventListener('submit', async (e) => {
  e.preventDefault();
  syncDraftVariantsFromDom();
  const f = e.currentTarget;
  const errEl = $('exp-form-error');
  errEl.textContent = '';
  if (!f.elements.repo.value.trim()) {
    errEl.textContent = 'Git repository path is required.';
    return;
  }
  const isEdit = Boolean(editingExpId);
  const saveOnly = e.submitter?.value === 'save';
  const rerun = isEdit && !saveOnly;
  const saveBtn = $('exp-save');
  const submitBtn = $('exp-submit');
  if (saveBtn) saveBtn.disabled = true;
  if (submitBtn) submitBtn.disabled = true;
  if (saveOnly && saveBtn) saveBtn.textContent = isEdit ? 'Saving…' : 'Saving Draft…';
  else if (submitBtn) submitBtn.textContent = isEdit ? 'Saving & Re-running…' : 'Starting…';
  try {
    const ag = defaultAgent();
    const usedIds = new Set();
    const rawVerifyRetries = f.elements.verifyRetries?.value;
    const verifyRetries =
      rawVerifyRetries === '' || rawVerifyRetries == null
        ? 3
        : Math.min(10, Math.max(0, Math.round(Number(rawVerifyRetries))));
    const payload = {
      name: f.elements.name.value,
      repo: f.elements.repo.value,
      baseRef: f.elements.baseRef.value || 'HEAD',
      repeats: Number(f.elements.repeats.value) || 1,
      concurrency: Math.min(8, Math.max(1, Number(f.elements.concurrency?.value) || 1)),
      verifyRetries: Number.isFinite(verifyRetries) ? verifyRetries : 3,
      timeoutSec: Math.round((Number(f.elements.timeoutMin.value) || 60) * 60),
      prompt: f.elements.prompt.value,
      setupCmd: f.elements.setupCmd.value,
      verifyCmd: f.elements.verifyCmd.value,
      keepWorktrees: f.elements.keepWorktrees.checked,
      variants: draftVariants.map((v, i) => {
        let id = v.id || `v-${i + 1}`;
        while (usedIds.has(id)) id = `v-${i + 1}-${usedIds.size + 1}`;
        usedIds.add(id);
        const { uiDetailsOpen: _o, uiSkillFilter: _f, ...clean } = v;
        return {
          ...clean,
          agent: expAdvancedHarness ? clean.agent || ag : ag,
          id
        };
      }),
      judge: {
        enabled: f.elements.judgeEnabled.checked,
        agent: expAdvancedHarness ? f.elements.judgeAgent.value || ag : ag,
        model: f.elements.judgeModel.value
      }
    };
    const url = isEdit
      ? `/api/experiments/${encodeURIComponent(editingExpId)}`
      : '/api/experiments';
    const r = await fetch(url, {
      method: isEdit ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(isEdit ? { ...payload, rerun } : { ...payload, start: !saveOnly })
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || `HTTP ${r.status}`);
    if (rerun) runDetailCache.clear();
    ui.selectedExpId = data.experiment.id;
    alignProjectFilterToRepo(data.experiment.repo);
    $('exp-modal').close();
    await loadExperiments();
    render();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    syncExpModalModeUi();
  }
});

$('exp-cancel').addEventListener('click', () => $('exp-modal').close());
$('exp-modal').addEventListener('close', () => {
  editingExpId = null;
});

$('tagform').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  try {
    const r = await fetch('/api/tag', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: editing.id,
        strategy: f.elements.strategy.value,
        task: f.elements.task.value,
        outcome: f.elements.outcome.value,
        capture: f.elements.capture.checked
      })
    });
    if (!r.ok) throw Error((await r.json()).error);
    $('edit').close();
    await load({ forceRender: true });
  } catch (err) {
    $('formerror').textContent = err.message;
  }
});

$('cancel').addEventListener('click', () => $('edit').close());

$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  setTab(b.dataset.tab);
  if (ui.tab === 'experiments' || ui.tab === 'highscores') void loadExperiments();
  render({ reveal: true });
});

$('refresh').addEventListener('click', async () => {
  try {
    await fetch('/api/refresh', { method: 'POST' });
    await load({ forceRender: true });
  } catch (e) {
    $('status').textContent = e.message;
  }
});

async function loadRunDetailsForCompare(runIds, shouldRender = true) {
  const missing = [...new Set(runIds)].filter((id) => id && !runDetailCache.has(id));
  if (!missing.length) return;
  await Promise.all(
    missing.map(async (id) => {
      try {
        const r = await fetch(`/api/experiments/runs/${encodeURIComponent(id)}`);
        if (r.ok) {
          const d = await r.json();
          if (d.run) runDetailCache.set(id, d.run);
        }
      } catch {}
    })
  );
  if (shouldRender && ui.tab === 'experiments') render();
}

const replayWizard = createReplayWizardController({
  getCapabilities: () => expState.capabilities,
  getKnownModels: knownModelList,
  onExperimentCreated: async (exp) => {
    runDetailCache.clear();
    ui.selectedExpId = exp.id;
    alignProjectFilterToRepo(exp.repo);
    ui.arenaSubTab = 'debate';
    ui.arenaBlindMode = false;
    await loadExperiments();
    render();
  }
});

/* Boot */
await Promise.all([
  load({ forceRender: true, reveal: true }),
  loadExperiments({ refreshCaps: true })
]);
connectStream();

// Fallback poller when SSE is unavailable or old server instance is still running.
let ticks = 0;
setInterval(async () => {
  if ($('edit').open || $('exp-modal').open || $('replay-modal')?.open || sseConnected) return;
  const live = isLiveView();
  if (!live && ++ticks % 3) return;
  if (live) await fetch('/api/refresh', { method: 'POST' }).catch(() => {});
  void load();
  if (ui.tab === 'experiments' || ui.tab === 'highscores') void loadExperiments();
}, 5000);
