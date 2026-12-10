import {
  attributePromptCosts,
  buildTimeSeries,
  computeBranchCosts,
  computeBranchTotalForSession,
  computeBreakdowns,
  computeExperimentSummary,
  computeHeatmaps,
  computeInsights,
  computeKpis,
  computeManualCohorts,
  computeRecentFeed,
  computeSessionXray,
  downsample,
  filterOptions,
  localDateKey,
  median,
  modelOf,
  projectName,
  runPassed,
  selectData,
  stripTrailingSlashes
} from './analytics.js';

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
const ui = {
  tab: 'overview',
  breakdownTab: 'models',
  heatmapTab: 'calendar',
  showAllInsights: false,
  customDay: null,
  drawerSessionId: null,
  drawerRunId: null,
  runDrawerTab: 'diff',
  xrayMode: 'turn',
  sessionSearch: '',
  sessionSort: { key: 'started', dir: -1 },
  branchSearch: '',
  hideDefaultBranches: false,
  branchSort: { key: 'cost', dir: -1 },
  selectedExpId: null,
  expLiveProgress: null,
  manualCrossModel: false,
  judgingExpId: null
};

let editing = null;
let hudStore = new Map();
let hudSeq = 0;
let previewCache = new Map();
let runDetailCache = new Map();
let draftVariants = [];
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
const PERIOD_LABELS = Object.fromEntries(PERIOD_OPTIONS);

const COMBO_CFG = {
  period: {
    allLabel: null,
    format: (x) => PERIOD_LABELS[x] || x,
    sub: () => ''
  },
  provider: {
    allLabel: 'All providers',
    format: (x) => x,
    sub: () => ''
  },
  project: {
    allLabel: 'All projects',
    searchId: 'project-search',
    format: (x) => projectName(x),
    sub: (x) => (x && x !== projectName(x) ? x : '')
  },
  branch: {
    allLabel: 'All branches',
    searchId: 'branch-search-filter',
    format: (x) => x,
    sub: () => ''
  },
  model: {
    allLabel: 'All models',
    searchId: 'model-search',
    format: (x) => x,
    sub: () => ''
  }
};
const comboState = {
  period: {
    items: PERIOD_OPTIONS.map(([v]) => v),
    open: false,
    query: '',
    hi: 0
  },
  provider: { items: [], open: false, query: '', hi: 0 },
  project: { items: [], open: false, query: '', hi: 0 },
  branch: { items: [], open: false, query: '', hi: 0 },
  model: { items: [], open: false, query: '', hi: 0 }
};

function syncComboTrigger(id) {
  const cfg = COMBO_CFG[id];
  const trig = $(`${id}-trigger`);
  if (!cfg || !trig) return;
  const val = $(id).value;
  trig.textContent = val ? cfg.format(val) : cfg.allLabel || '';
  trig.title = val ? (cfg.sub(val) ? val : cfg.format(val)) : cfg.allLabel || '';
  trig.classList.toggle('has-value', Boolean(cfg.allLabel && val));
}

function comboEntries(id) {
  const cfg = COMBO_CFG[id];
  const st = comboState[id];
  const matched = cfg.searchId ? filterOptions(st.items, st.query, cfg.format) : st.items;
  const entries = [];
  if (cfg.allLabel && !st.query.trim()) entries.push({ value: '', label: cfg.allLabel, sub: '' });
  for (const x of matched) {
    entries.push({ value: x, label: cfg.format(x), sub: cfg.sub(x) });
  }
  return entries;
}

function renderComboList(id) {
  const listEl = $(`${id}-list`);
  if (!listEl) return;
  const st = comboState[id];
  const cur = $(id).value;
  const entries = comboEntries(id);
  if (!entries.length) {
    st.hi = 0;
    listEl.innerHTML = '<div class="combo-empty">No matches</div>';
    return;
  }
  st.hi = Math.max(0, Math.min(st.hi, entries.length - 1));
  listEl.innerHTML = entries
    .map((entry, idx) => {
      const cls = [
        'combo-opt',
        entry.value === cur ? 'selected' : '',
        idx === st.hi ? 'highlighted' : ''
      ]
        .filter(Boolean)
        .join(' ');
      return `<button type="button" role="option" aria-selected="${entry.value === cur}" class="${cls}" data-combo-id="${id}" data-combo-val="${esc(entry.value)}" title="${esc(entry.value || entry.label)}">
        <span class="combo-opt-label">${esc(entry.label)}</span>
        ${entry.sub ? `<span class="combo-opt-sub">${esc(entry.sub)}</span>` : ''}
      </button>`;
    })
    .join('');
}

function closeCombo(id, restoreFocus = false) {
  const st = comboState[id];
  if (!st || !st.open) return;
  st.open = false;
  st.query = '';
  const pop = $(`${id}-popover`);
  const trig = $(`${id}-trigger`);
  if (pop) pop.hidden = true;
  if (trig) {
    trig.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trig.focus();
  }
}

function closeAllCombos(except = null) {
  for (const id of Object.keys(comboState)) {
    if (id !== except) closeCombo(id);
  }
}

function openCombo(id) {
  closeAllCombos(id);
  const st = comboState[id];
  const cfg = COMBO_CFG[id];
  st.open = true;
  st.query = '';
  const cur = $(id).value;
  const idx = comboEntries(id).findIndex((e) => e.value === cur);
  st.hi = idx >= 0 ? idx : 0;
  const search = cfg.searchId ? $(cfg.searchId) : null;
  if (search) search.value = '';
  renderComboList(id);
  const pop = $(`${id}-popover`);
  const trig = $(`${id}-trigger`);
  if (pop) pop.hidden = false;
  if (trig) trig.setAttribute('aria-expanded', 'true');
  search?.focus();
}

function selectComboValue(id, val) {
  $(id).value = val;
  if (id === 'period') ui.customDay = null;
  syncComboTrigger(id);
  closeCombo(id, true);
  connectStream();
  render();
}

function opts(id, items) {
  if (!comboState[id]) return;
  const el = $(id);
  comboState[id].items = items;
  if (el.value && !items.includes(el.value)) el.value = '';
  syncComboTrigger(id);
  if (comboState[id].open) renderComboList(id);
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
  const chips = [];
  if (f.customDay) chips.push({ key: 'customDay', label: `Day: ${f.customDay}` });
  if (f.provider) chips.push({ key: 'provider', label: `Provider: ${f.provider}` });
  if (f.project) chips.push({ key: 'project', label: `Project: ${projectName(f.project)}` });
  if (f.branch) chips.push({ key: 'branch', label: `Branch: ${f.branch}` });
  if (f.model) chips.push({ key: 'model', label: `Model: ${f.model}` });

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

function renderHeatmapPanel(calMap, matrixMap, matrixFallback) {
  const todayKey = localDateKey(Date.now());
  const metaParts = [];
  if (ui.heatmapTab === 'calendar') {
    metaParts.push(`<span>Active: <strong>${calMap.activeDays}d</strong></span>`);
    metaParts.push(`<span>Longest streak: <strong>${calMap.longestStreak}d</strong></span>`);
    if (calMap.peakDay)
      metaParts.push(
        `<span>Peak day: <strong>${esc(calMap.peakDay.date)}</strong> (${esc(compact(calMap.peakDay.stats.total))})</span>`
      );
  } else {
    if (matrixMap.peakSlot) {
      const ps = matrixMap.peakSlot;
      metaParts.push(
        `<span>Peak hour: <strong>${WEEKDAYS[ps.weekday]} ${String(ps.hour).padStart(2, '0')}:00</strong> (${esc(compact(ps.stats.total))})</span>`
      );
    }
    if (matrixFallback) metaParts.push('<span>Showing full scoped history (0 events today)</span>');
  }

  let body = '';
  if (ui.heatmapTab === 'calendar') {
    const monthLabels = [];
    let lastMonth = -1;
    for (let w = 0; w < calMap.weeks; w++) {
      const cell = calMap.calendar[w * 7];
      if (cell && cell.month !== lastMonth) {
        monthLabels.push(`<span>${MONTHS[cell.month]}</span>`);
        lastMonth = cell.month;
      } else {
        monthLabels.push('<span></span>');
      }
    }
    const cells = calMap.calendar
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

    body = `<div class="cal-wrap" style="--cal-weeks:${calMap.weeks}">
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
    const rows = matrixMap.matrix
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
        <button type="button" class="${ui.heatmapTab === 'calendar' ? 'active' : ''}" data-hm-tab="calendar">Calendar (${calMap.weeks}w)</button>
        <button type="button" class="${ui.heatmapTab === 'matrix' ? 'active' : ''}" data-hm-tab="matrix">Hour × Day</button>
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
  const rowsHtml = [...groups]
    .toSorted(
      ([, a], [, b]) =>
        b.reduce((n, s) => n + s.visibleStats.total, 0) -
        a.reduce((n, s) => n + s.visibleStats.total, 0)
    )
    .map(([name, ss]) => {
      const tot = ss.reduce((n, s) => n + s.visibleStats.total, 0);
      const med = median(ss.map((s) => s.visibleStats.total));
      const cacheInp = ss.reduce((n, s) => n + s.visibleStats.cacheInput, 0);
      const cached = ss.reduce((n, s) => n + s.visibleStats.cached, 0);
      const cost = ss.reduce((n, s) => n + s.visibleStats.cost, 0);
      return `<tr>
        <td>${esc(name)}</td>
        <td class="num">${ss.length}</td>
        <td class="num">${fmt(tot)}</td>
        <td class="num">${fmt(med)}</td>
        <td class="num">${cacheInp ? ((cached / cacheInp) * 100).toFixed(1) + '%' : '—'}</td>
        <td class="num">${esc(usd(cost))}</td>
      </tr>`;
    })
    .join('');
  return `<div class="scroll"><table><thead><tr><th>Strategy</th><th class="num">Sessions</th><th class="num">Tokens</th><th class="num">Median / session</th><th class="num">Cache hit</th><th class="num">Est. API equiv.</th></tr></thead><tbody>${rowsHtml || '<tr><td colspan="6">No sessions yet.</td></tr>'}</tbody></table></div>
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
  const calMap = computeHeatmaps(sel.scopedEvents, now, 52);
  const matrixFallback = !sel.events.length && sel.scopedEvents.length > 0;
  const matrixMap = computeHeatmaps(matrixFallback ? sel.scopedEvents : sel.events, now, 52);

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
      footLeft: `<strong>${esc(usd(kpis.curr.cost))}</strong> est. API equiv.`,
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
    ${renderHeatmapPanel(calMap, matrixMap, matrixFallback)}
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
  const { key, dir } = ui.branchSort;
  const val = (b) => {
    if (key === 'saved') return b.cacheSaved;
    if (key === 'tokens') return b.total;
    if (key === 'sessions') return b.sessions;
    if (key === 'turns') return b.turns;
    if (key === 'perSession') return b.costPerSession;
    if (key === 'cache') return b.cacheRate ?? -1;
    if (key === 'last') return b.lastTime;
    return b.cost;
  };
  return filtered.toSorted((a, b) => (val(a) - val(b)) * dir);
}

function renderBranchRows(items) {
  const list = sortedFilteredBranches(items);
  if (!list.length)
    return '<tr><td colspan="10" class="empty">No matching branches in this period.</td></tr>';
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

  const sortHeader = (k, label, num = true) => {
    const active = ui.branchSort.key === k;
    const arrow = active ? (ui.branchSort.dir === -1 ? ' ↓' : ' ↑') : '';
    return `<th class="${num ? 'num ' : ''}sortable ${active ? 'sorted' : ''}" data-bsort="${k}">${label}${arrow}</th>`;
  };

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
            <th>Branch / Repo</th>
            <th>Cost</th>
            ${sortHeader('cost', 'Est. $')}
            ${sortHeader('saved', 'Saved $')}
            ${sortHeader('tokens', 'Tokens')}
            ${sortHeader('sessions', 'Sess')}
            ${sortHeader('turns', 'Turns')}
            ${sortHeader('perSession', '$/Sess')}
            ${sortHeader('cache', 'Cache')}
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
          : status === 'cancelled'
            ? 'warn'
            : '';
  return `<span class="pill-badge ${cls}">${esc(status)}</span>`;
}

function renderCapsPills(caps) {
  if (!caps) return '';
  return ['copilot', 'claude', 'codex', 'rtk']
    .map((k) => {
      const c = caps[k];
      const ok = Boolean(c?.available);
      return `<span class="cap-pill ${ok ? 'ok' : 'miss'}" title="${esc(ok ? c.version : 'Not found on PATH')}">${ok ? '✓' : '×'} ${k}</span>`;
    })
    .join('');
}

function renderSettingChips(cfg = {}, isBase = false) {
  const chips = [];
  if (isBase) chips.push('<span class="setting-chip base">BASE</span>');
  if (cfg.agent) chips.push(`<span class="setting-chip">${esc(cfg.agent)}</span>`);
  if (cfg.model) chips.push(`<span class="setting-chip">${esc(cfg.model)}</span>`);
  if (cfg.effort && cfg.effort !== 'default') {
    chips.push(`<span class="setting-chip">effort:${esc(cfg.effort)}</span>`);
  }
  if (cfg.rtk && cfg.rtk !== 'off') {
    chips.push(`<span class="setting-chip rtk">rtk:${esc(cfg.rtk)}</span>`);
  }
  if (cfg.instructions && cfg.instructions !== 'project') {
    chips.push(`<span class="setting-chip">instr:${esc(cfg.instructions)}</span>`);
  }
  if (cfg.mcp === 'default') chips.push('<span class="setting-chip">mcp:on</span>');
  return `<div class="setting-chips">${chips.join('')}</div>`;
}

function renderExperimentScatter(summary) {
  const pts = summary.variants
    .map((v) => ({
      v,
      x: v.tokensPerSuccess ?? v.medianTokens,
      y: v.medianDurationMs
    }))
    .filter((p) => Number.isFinite(p.x) && p.x > 0 && Number.isFinite(p.y) && p.y >= 0);
  if (pts.length < 2) return '';

  const W = 720;
  const H = 210;
  const pad = { l: 64, r: 24, t: 18, b: 32 };
  const maxX = Math.max(...pts.map((p) => p.x)) * 1.15;
  const maxY = Math.max(...pts.map((p) => p.y), 1000) * 1.15;
  const sx = (x) => pad.l + (x / maxX) * (W - pad.l - pad.r);
  const sy = (y) => H - pad.b - (y / maxY) * (H - pad.t - pad.b);

  const circles = pts
    .map((p) => {
      const cx = sx(p.x);
      const cy = sy(p.y);
      const q = p.v.humanScore ?? p.v.judgeScore ?? 3.5;
      const r = 6 + Math.max(0, Math.min(5, q)) * 1.3;
      const fill =
        p.v.passRate === 100 ? 'var(--accent)' : p.v.passRate > 0 ? 'var(--amber)' : 'var(--coral)';
      const hid = registerHud({
        title: p.v.label,
        subtitle: `Pass ${p.v.passedRuns}/${p.v.completedRuns} · ${fmtDur(p.y)}${p.v.judgeScore ? ` · Judge ${p.v.judgeScore.toFixed(1)}/5` : ''}`,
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
      return `<g data-hud="${hid}" style="cursor:pointer">
        ${p.v.isEffectiveBaseline ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r + 4).toFixed(1)}" fill="none" stroke="var(--blue)" stroke-width="1.5" stroke-dasharray="3 2" />` : ''}
        <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${fill}" fill-opacity="0.82" stroke="var(--bg)" stroke-width="1.5" />
        <text x="${(cx + r + 5).toFixed(1)}" y="${(cy + 4).toFixed(1)}" fill="var(--text)" font-size="11" font-family="var(--font-mono)">${esc(p.v.label)}</text>
      </g>`;
    })
    .join('');

  return `<div class="exp-scatter">
    <div class="panel-head" style="margin-bottom:6px">
      <h3>Speed vs Tokens trade-off</h3>
      <span class="muted">Lower-left = faster &amp; fewer tokens · dot size = quality · dashed ring = baseline</span>
    </div>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${H - pad.b}" stroke="var(--border-hi)" />
      <line x1="${pad.l}" y1="${H - pad.b}" x2="${W - pad.r}" y2="${H - pad.b}" stroke="var(--border-hi)" />
      <text x="${pad.l - 8}" y="${pad.t + 6}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--font-mono)">${esc(fmtDur(maxY))}</text>
      <text x="${pad.l - 8}" y="${H - pad.b + 3}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--font-mono)">0s</text>
      <text x="${W - pad.r}" y="${H - 8}" text-anchor="end" fill="var(--muted)" font-size="10" font-family="var(--font-mono)">${esc(compact(maxX))} tok/pass →</text>
      <text x="${pad.l}" y="${H - 8}" text-anchor="start" fill="var(--muted)" font-size="10" font-family="var(--font-mono)">0</text>
      ${circles}
    </svg>
  </div>`;
}

function renderSelectedExperiment(exp) {
  const sum = computeExperimentSummary(exp, exp.runs || []);
  const isRunning = exp.status === 'running' || exp.status === 'queued';
  const live =
    ui.expLiveProgress && ui.expLiveProgress.experimentId === exp.id ? ui.expLiveProgress : null;
  const activeRun = (exp.runs || []).find((r) => r.status === 'running');

  const liveBanner = isRunning
    ? `<div class="exp-live-banner" id="exp-live-banner">
        <div>
          <span class="live-pill active" style="margin-right:8px"><i class="dot"></i>${esc(exp.status.toUpperCase())}</span>
          <span id="exp-live-label">${esc(live?.variantLabel || activeRun?.variant_label || 'Starting…')}</span>
          · <span id="exp-live-phase">${esc(live?.phase || 'queued')}</span>
          ${live?.elapsedMs ? ` · <span id="exp-live-elapsed">${esc(fmtDur(live.elapsedMs))}</span>` : ''}
          · <span class="muted">${sum.completedRuns}/${sum.totalRuns} runs</span>
        </div>
        <div class="exp-live-tail" id="exp-live-tail">${esc(live?.tail || 'Preparing isolated git worktree…')}</div>
      </div>`
    : exp.status === 'error' && exp.error
      ? `<p class="warning" style="color:var(--coral);margin-bottom:12px">${esc(exp.error)}</p>`
      : '';

  const matrixRows = sum.variants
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
          `<span class="mono">+${Math.round(v.medianDiffAdded || 0)}/-${Math.round(v.medianDiffDeleted || 0)} · ${Math.round(v.medianDiffFiles)}f</span>`
        );
      }
      if (v.judgeScore !== null) {
        qualParts.push(
          `<span class="pill-badge copilot" title="Blind LLM judge">AI ${v.judgeScore.toFixed(1)}/5</span>`
        );
      }
      if (v.humanScore !== null) {
        qualParts.push(
          `<span class="pill-badge" title="Manual score">★ ${v.humanScore.toFixed(1)}/5</span>`
        );
      }
      return `<tr>
        <td>
          <strong>${esc(v.label)}</strong>
          ${renderSettingChips(v.config, v.isEffectiveBaseline)}
        </td>
        <td class="num">
          ${v.passedRuns}/${v.completedRuns}${v.totalRuns > v.completedRuns ? ` <small class="muted">(${v.totalRuns})</small>` : ''}
        </td>
        <td class="num">
          ${v.medianDurationMs === null ? '—' : fmtDur(v.medianDurationMs)}
          ${v.isEffectiveBaseline ? '<span class="delta-sub">baseline</span>' : fmtDeltaBadge(v.deltaDurationPct)}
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
          ${v.medianCostUsd === null ? '—' : usd(v.medianCostUsd)}
          ${v.isEffectiveBaseline ? '' : fmtDeltaBadge(v.deltaCostPct)}
        </td>
        <td class="num">${rtkCell}</td>
        <td>${qualParts.length ? qualParts.join(' ') : '<span class="muted">—</span>'}</td>
      </tr>`;
    })
    .join('');

  const runRows = (exp.runs || [])
    .map((r) => {
      const ok = runPassed(r, exp);
      const verifyBadge = !exp.verify_cmd
        ? '<span class="muted">n/a</span>'
        : r.verify_exit_code === null
          ? '<span class="muted">—</span>'
          : r.verify_exit_code === 0
            ? '<span class="pill-badge copilot">PASS</span>'
            : `<span class="pill-badge fail">FAIL (${r.verify_exit_code})</span>`;
      return `<tr class="session-row" data-inspect-run="${esc(r.id)}">
        <td class="num">${r.order_index + 1}</td>
        <td><strong>${esc(r.variant_label)}</strong> <small class="muted">#${r.repeat_index + 1}</small></td>
        <td>${statusPill(r.status)}</td>
        <td>${verifyBadge}</td>
        <td class="num">${r.duration_ms != null ? fmtDur(r.duration_ms) : '—'}</td>
        <td class="num">${r.total_tokens ? fmt(r.total_tokens) : '—'}</td>
        <td class="num">${r.est_cost_usd != null ? usd(r.est_cost_usd) : '—'}</td>
        <td class="num">${r.diff_files ? `+${r.diff_added}/-${r.diff_deleted} (${r.diff_files}f)` : '—'}</td>
        <td class="num">${r.judge_score != null ? `${r.judge_score.toFixed(1)}/5` : '—'}</td>
        <td class="num">${r.human_score != null ? `★ ${r.human_score}/5` : '—'}</td>
        <td><button type="button" class="mini-btn" data-inspect-run="${esc(r.id)}">${ok ? 'Diff →' : 'Inspect →'}</button></td>
      </tr>`;
    })
    .join('');

  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>${esc(exp.name)} ${statusPill(exp.status)}</h2>
        <div class="panel-sub mono">${esc(projectName(exp.repo))} · ${esc(exp.base_ref)} (${esc(exp.base_sha.slice(0, 8))})${exp.verify_cmd ? ` · verify: ${esc(exp.verify_cmd)}` : ''}</div>
      </div>
      <div class="exp-presets">
        ${
          isRunning
            ? `<button type="button" class="mini-btn danger" data-exp-cancel="${esc(exp.id)}">Stop</button>`
            : `<button type="button" class="mini-btn" data-exp-rerun="${esc(exp.id)}">+1 Repeat</button>
               <button type="button" class="mini-btn" data-exp-judge="${esc(exp.id)}" ${ui.judgingExpId === exp.id ? 'disabled' : ''}>${ui.judgingExpId === exp.id ? 'Judging…' : 'Run Blind Judge'}</button>
               <button type="button" class="mini-btn" data-exp-clone="${esc(exp.id)}">Clone</button>`
        }
        <button type="button" class="mini-btn danger" data-exp-delete="${esc(exp.id)}">Delete</button>
      </div>
    </div>

    <details class="exp-prompt-details">
      <summary>Task prompt${exp.setup_cmd ? ` · setup: ${esc(exp.setup_cmd)}` : ''}</summary>
      <pre>${esc(exp.prompt)}</pre>
    </details>

    ${liveBanner}

    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th>Variant &amp; Settings</th>
            <th class="num">Passed</th>
            <th class="num">Speed (med)</th>
            <th class="num">Tokens (med)</th>
            <th class="num">Tokens / pass*</th>
            <th class="num">Est. $</th>
            <th class="num">RTK saved</th>
            <th>Quality &amp; Diff</th>
          </tr>
        </thead>
        <tbody>${matrixRows}</tbody>
      </table>
    </div>
    <p class="muted" style="margin-top:8px">*Failed runs charge their tokens to the variant. Hover Med Tokens for fresh/cached/output/reasoning breakdown. Click any run below to inspect diff, check logs, judge rubric, and add manual 1–5 rating.</p>

    ${renderExperimentScatter(sum)}

    <div class="drawer-section">
      <h3>Individual runs (${(exp.runs || []).length})</h3>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th class="num">#</th>
              <th>Variant</th>
              <th>Status</th>
              <th>Verify</th>
              <th class="num">Speed</th>
              <th class="num">Tokens</th>
              <th class="num">Est. $</th>
              <th class="num">Diff</th>
              <th class="num">AI Judge</th>
              <th class="num">Human</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${runRows}</tbody>
        </table>
      </div>
    </div>
  </div>`;
}

function renderManualCohortsSection(sessions) {
  const cohorts = computeManualCohorts(sessions, {
    crossModel: ui.manualCrossModel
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
                      <th>Strategy</th>
                      <th class="num">Runs</th>
                      <th class="num">Passed</th>
                      <th class="num">Med Speed</th>
                      <th class="num">Med Tokens</th>
                      <th class="num">Est. $</th>
                      <th class="num">Tokens / pass*</th>
                      <th class="num">vs baseline*</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${c.stats
                      .map(
                        (x) => `<tr>
                        <td>${esc(x.name)}</td>
                        <td class="num">${x.n}</td>
                        <td class="num">${x.passed}/${x.n}</td>
                        <td class="num">${x.medDurationMs != null ? fmtDur(x.medDurationMs) : '—'}</td>
                        <td class="num">${fmt(x.med)}</td>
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

function experimentsView({ sessions }) {
  const exps = expState.experiments || [];
  if (exps.length && !exps.some((e) => e.id === ui.selectedExpId)) {
    ui.selectedExpId = exps[0].id;
  }
  const selected = exps.find((e) => e.id === ui.selectedExpId) || null;

  const listHtml = exps.length
    ? `<div class="exp-list">${exps
        .map((e) => {
          const sum = computeExperimentSummary(e, e.runs || []);
          return `<button type="button" class="exp-card ${e.id === selected?.id ? 'selected' : ''}" data-select-exp="${esc(e.id)}">
            <div class="exp-card-title">${esc(e.name)}</div>
            <div class="exp-card-meta">
              <span>${esc(projectName(e.repo))}</span>
              ${statusPill(e.status)}
            </div>
            <div class="exp-card-meta">
              <span>${e.variants.length} var · ${sum.passedRuns}/${sum.totalRuns} pass</span>
              <span>${fmtDate(e.created_at)}</span>
            </div>
          </button>`;
        })
        .join('')}</div>`
    : '<p class="muted" style="margin-top:10px">No automated A/B experiments yet. Launch one with <strong>+ New Experiment</strong> (or <code>node bench.mjs run spec.json</code>) to compare models, effort, RTK, MCP, and instruction styles side by side.</p>';

  return `<div class="panel">
      <div class="exp-top-bar">
        <div>
          <h2>A/B Experiment Runner</h2>
          <div class="panel-sub">Execute the same task in isolated git worktrees to measure speed, tokens, RTK savings &amp; quality.</div>
        </div>
        <div class="exp-presets">
          <div class="exp-caps">${renderCapsPills(expState.capabilities)}</div>
          <button type="button" class="primary" id="open-exp-modal">+ New Experiment</button>
        </div>
      </div>
      ${listHtml}
    </div>
    ${selected ? renderSelectedExperiment(selected) : ''}
    ${renderManualCohortsSection(sessions)}`;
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

  const { key, dir } = ui.sessionSort;
  const val = (s) => {
    if (key === 'tokens') return s.visibleStats.total;
    if (key === 'cost') return s.visibleStats.cost;
    if (key === 'turns') return s.visibleTurns;
    if (key === 'perTurn') return s.visibleTurns ? s.visibleStats.total / s.visibleTurns : 0;
    if (key === 'cache') return s.visibleStats.cacheRate ?? -1;
    return s.started || 0;
  };
  return filtered.toSorted((a, b) => (val(a) - val(b)) * dir);
}

function renderSessionRows(sessions) {
  const now = Date.now();
  const list = sortedFilteredSessions(sessions);
  if (!list.length) return '<tr><td colspan="12" class="empty">No matching sessions.</td></tr>';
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
  const sortHeader = (k, label, num = true) => {
    const active = ui.sessionSort.key === k;
    const arrow = active ? (ui.sessionSort.dir === -1 ? ' ↓' : ' ↑') : '';
    return `<th class="${num ? 'num ' : ''}sortable ${active ? 'sorted' : ''}" data-sort="${k}">${label}${arrow}</th>`;
  };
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
          ${sortHeader('started', 'Started', false)}
          <th>Provider</th>
          <th>Project</th>
          <th>Model</th>
          <th>Shape</th>
          ${sortHeader('tokens', 'Tokens')}
          ${sortHeader('cost', 'Est. $')}
          ${sortHeader('turns', 'Turns')}
          ${sortHeader('perTurn', 'Tok/Turn')}
          ${sortHeader('cache', 'Cache')}
          <th>Strategy / Task</th>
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
           return `<div class="prompt-item ${isTop ? 'top-cost' : ''}">
           <div class="prompt-head">
             <span class="p-idx">#${p.index}${p.time ? ' · ' + esc(fmtTime(p.time)) : ''}${isTop ? ' · priciest' : ''}</span>
             <span class="prompt-meta">${meta}</span>
           </div>
           <div class="p-txt">${esc(p.text)}</div>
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
    if (ui.drawerSessionId !== session.id) return;
    const box = $('drawer-preview');
    if (box) box.innerHTML = renderPreviewHtml(data, session);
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

function renderDiffHtml(patch) {
  if (!patch) return '<div class="empty">No file changes recorded for this run.</div>';
  const lines = patch.split(/\r?\n/).map((line) => {
    const cls =
      line.startsWith('diff --git') || line.startsWith('+++') || line.startsWith('---')
        ? 'hdr'
        : line.startsWith('@@')
          ? 'hunk'
          : line.startsWith('+')
            ? 'add'
            : line.startsWith('-')
              ? 'del'
              : '';
    return `<span class="diff-line ${cls}">${esc(line)}</span>`;
  });
  return `<div class="diff-box">${lines.join('')}</div>`;
}

async function loadRunDetail(runId) {
  try {
    const r = await fetch(`/api/experiments/runs/${encodeURIComponent(runId)}`);
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    const data = await r.json();
    runDetailCache.set(runId, data.run);
    if (ui.drawerRunId === runId) renderDrawer();
  } catch (err) {
    runDetailCache.set(runId, { error: err.message });
    if (ui.drawerRunId === runId) renderDrawer();
  }
}

function renderRunDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  const runId = ui.drawerRunId;
  const cached = runDetailCache.get(runId);

  if (!cached) {
    $('drawer-body').innerHTML = `<div class="drawer-head">
      <div><h2 id="drawer-title">Loading run…</h2></div>
      <div class="drawer-actions"><button type="button" id="drawer-close">Close</button></div>
    </div><div class="empty">Fetching diff, verify output &amp; judge details…</div>`;
    drawer.hidden = false;
    backdrop.hidden = false;
    void loadRunDetail(runId);
    return;
  }
  if (cached.error && !cached.id) {
    $('drawer-body').innerHTML = `<div class="drawer-head">
      <div><h2 id="drawer-title">Run unavailable</h2></div>
      <div class="drawer-actions"><button type="button" id="drawer-close">Close</button></div>
    </div><div class="empty">${esc(cached.error)}</div>`;
    drawer.hidden = false;
    backdrop.hidden = false;
    return;
  }

  const run = cached;
  const exp = (expState.experiments || []).find((e) => e.id === run.experiment_id);
  const cfg = run.config || {};
  const judge = run.judge || null;
  const rtk = run.rtk_stats || null;

  const judgeHtml = !judge
    ? '<div class="empty">Not judged yet. Click <strong>Run Blind Judge</strong> on the experiment to grade this diff with a read-only rubric.</div>'
    : judge.error
      ? `<p class="warning" style="color:var(--coral)">Judge error: ${esc(judge.error)}</p>`
      : `<div>
          <div class="judge-grid">
            <div class="mini-kpi"><div class="k">Overall</div><div class="v positive">${judge.overall}/5</div></div>
            <div class="mini-kpi"><div class="k">Correctness</div><div class="v">${judge.correctness}/5</div></div>
            <div class="mini-kpi"><div class="k">Completeness</div><div class="v">${judge.completeness}/5</div></div>
            <div class="mini-kpi"><div class="k">Cleanliness</div><div class="v">${judge.cleanliness}/5</div></div>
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

  const tabBody =
    ui.runDrawerTab === 'diff'
      ? renderDiffHtml(run.diff_patch)
      : ui.runDrawerTab === 'verify'
        ? `<div class="diff-box">${esc(run.verify_output || '(no verification output)')}</div>`
        : judgeHtml;

  const rateBtns = [1, 2, 3, 4, 5]
    .map(
      (n) =>
        `<button type="button" class="mini-btn ${run.human_score === n ? 'active' : ''}" data-rate-score="${n}">★ ${n}</button>`
    )
    .join('');

  $('drawer-body').innerHTML = `
    <div class="drawer-head">
      <div>
        <div class="eyebrow">EXPERIMENT RUN · #${run.order_index + 1} · REPEAT ${run.repeat_index + 1}</div>
        <h2 id="drawer-title">${esc(run.variant_label)} ${statusPill(run.status)}</h2>
        ${renderSettingChips(cfg, run.is_baseline)}
      </div>
      <div class="drawer-actions">
        ${run.diff_patch ? `<button type="button" class="mini-btn" data-copy="${esc(run.diff_patch)}">Copy diff</button>` : ''}
        <button type="button" id="drawer-close">Close</button>
      </div>
    </div>

    ${run.error ? `<p class="warning" style="color:var(--coral);margin-bottom:12px">${esc(run.error)}</p>` : ''}

    <div class="drawer-kpis">
      <div class="mini-kpi">
        <div class="k">Speed</div>
        <div class="v">${run.duration_ms != null ? fmtDur(run.duration_ms) : '—'}</div>
        <div class="s">${run.first_token_ms != null ? `TTFT ${fmtDur(run.first_token_ms)}` : `${run.turns} turns · ${run.tool_calls} tools`}</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Tokens</div>
        <div class="v">${fmt(run.total_tokens)}</div>
        <div class="s">${run.input_tokens ? `${((run.cached_tokens / run.input_tokens) * 100).toFixed(0)}% cache · ` : ''}${usd(run.est_cost_usd)}</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Verify</div>
        <div class="v">${run.verify_exit_code === null ? '—' : run.verify_exit_code === 0 ? 'PASS' : `EXIT ${run.verify_exit_code}`}</div>
        <div class="s">${run.verify_duration_ms != null ? fmtDur(run.verify_duration_ms) : exp?.verify_cmd ? 'not run' : 'no check cmd'}</div>
      </div>
      <div class="mini-kpi">
        <div class="k">Diff${rtk ? ' · RTK' : ''}</div>
        <div class="v">+${run.diff_added}/-${run.diff_deleted}</div>
        <div class="s">${run.diff_files} files${rtk ? ` · RTK -${compact(rtk.savedTokens)} (${(rtk.savingsPct || 0).toFixed(0)}%)` : ''}</div>
      </div>
    </div>

    <div class="rate-bar">
      <span class="muted mono">Manual rating:</span>
      <div class="rate-stars">${rateBtns}</div>
      <input type="text" id="run-rate-notes" value="${esc(run.human_notes || '')}" placeholder="Notes on code quality…" />
      <button type="button" class="mini-btn" id="run-rate-save" data-rate-run="${esc(run.id)}">Save</button>
    </div>

    <div class="panel-head" style="margin-bottom:10px">
      <div class="seg">
        <button type="button" class="${ui.runDrawerTab === 'diff' ? 'active' : ''}" data-run-tab="diff">Diff (${run.diff_files})</button>
        <button type="button" class="${ui.runDrawerTab === 'verify' ? 'active' : ''}" data-run-tab="verify">Verify log</button>
        <button type="button" class="${ui.runDrawerTab === 'judge' ? 'active' : ''}" data-run-tab="judge">Blind Judge${judge?.overall ? ` (${judge.overall}/5)` : ''}</button>
      </div>
      ${run.worktree_path ? `<span class="muted mono" style="font-size:11px">${esc(run.worktree_path)}</span>` : ''}
    </div>

    ${tabBody}
  `;

  drawer.hidden = false;
  backdrop.hidden = false;
}

function renderDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  clearHudPrefix('d');
  if (ui.drawerRunId) {
    renderRunDrawer();
    return;
  }
  if (!ui.drawerSessionId) {
    drawer.hidden = true;
    backdrop.hidden = true;
    return;
  }
  const session = state.sessions.find((s) => s.id === ui.drawerSessionId);
  if (!session) {
    ui.drawerSessionId = null;
    drawer.hidden = true;
    backdrop.hidden = true;
    return;
  }

  const prevLogScroll = drawer.querySelector('.event-log')?.scrollTop ?? 0;
  const xray = computeSessionXray(session);
  const s = xray.stats;
  const cacheKey = `${session.id}:${session.events.length}`;
  const preview = previewCache.get(cacheKey) || null;
  const title = session.title || preview?.title || '';
  const branch = session.branch || preview?.branch || '';

  const repoHref = vscodeUrl(session.project);
  const logHref = xray.provider === 'cursor' ? null : vscodeUrl(session.file);
  const resumeCmd =
    xray.provider === 'copilot'
      ? `copilot --resume ${session.id}`
      : xray.provider === 'codex'
        ? `codex resume ${session.id}`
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

  const branchTot = computeBranchTotalForSession(state.sessions, {
    ...session,
    branch
  });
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
        <div class="scroll"><table><thead><tr><th>Model</th><th class="num">Events</th><th class="num">Tokens</th><th class="num">Cache</th><th class="num">Est. cost</th></tr></thead><tbody>${xray.byModel.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${m.count}</td><td class="num">${esc(compact(m.total))}</td><td class="num">${m.cacheRate !== null ? m.cacheRate.toFixed(0) + '%' : '—'}</td><td class="num">${esc(usd(m.cost))}</td></tr>`).join('')}</tbody></table></div>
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
      <div class="mini-kpi"><div class="k">Total tokens</div><div class="v">${esc(compact(s.total))}</div><div class="s">${esc(usd(s.cost))} est.</div></div>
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
      <div id="drawer-preview" class="work-box">${renderPreviewHtml(preview, session)}</div>
    </div>

    ${byModelHtml}

    <div class="drawer-section">
      <h3>Event timeline (${xray.points.length})</h3>
      <div class="event-log">
        <table><thead><tr><th class="num">#</th><th>Time</th><th>Model</th><th class="num">Fresh in</th><th class="num">Cached</th><th class="num">Out</th><th class="num">Cache</th><th class="num">Est. $</th></tr></thead><tbody>${logRows}</tbody></table>
      </div>
    </div>
  `;

  drawer.hidden = false;
  backdrop.hidden = false;
  const logEl = drawer.querySelector('.event-log');
  if (logEl && prevLogScroll) logEl.scrollTop = prevLogScroll;
  if (!preview) void loadSessionPreview(session);
}

function render({ reveal = false } = {}) {
  const activeId = document.activeElement?.id;
  const searchFocused = activeId === 'session-search' || activeId === 'branch-search';
  const selStart = searchFocused ? document.activeElement.selectionStart : null;
  const selEnd = searchFocused ? document.activeElement.selectionEnd : null;

  clearHudPrefix('h');
  hideHud();

  const filters = currentFilters();
  const sel = selectData(state.sessions, filters);
  for (const id of Object.keys(comboState)) syncComboTrigger(id);
  renderChips();

  $('content').innerHTML =
    ui.tab === 'overview'
      ? overviewView(sel, filters, reveal)
      : ui.tab === 'branches'
        ? branchesView(sel)
        : ui.tab === 'experiments'
          ? experimentsView(sel)
          : sessionsView(sel);

  if (searchFocused) {
    const inp = $(activeId);
    if (inp) {
      inp.focus();
      if (selStart !== null) inp.setSelectionRange(selStart, selEnd);
    }
  }
  if (ui.tab === 'overview') animateKpis();
  if (ui.drawerSessionId || ui.drawerRunId) renderDrawer();
}

function defaultAgent() {
  const c = expState.capabilities;
  if (c?.copilot?.available) return 'copilot';
  if (c?.claude?.available) return 'claude';
  if (c?.codex?.available) return 'codex';
  return 'copilot';
}

function buildPresetVariants(kind) {
  const ag = defaultAgent();
  const rtkAvail = Boolean(expState.capabilities?.rtk?.available);
  if (kind === 'rtk') {
    return [
      {
        label: 'Baseline (RTK off)',
        isBaseline: true,
        agent: ag,
        model: '',
        effort: 'default',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      },
      {
        label: 'RTK Standard',
        isBaseline: false,
        agent: ag,
        model: '',
        effort: 'default',
        rtk: rtkAvail ? 'on' : 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      },
      {
        label: 'RTK Ultra',
        isBaseline: false,
        agent: ag,
        model: '',
        effort: 'default',
        rtk: rtkAvail ? 'ultra' : 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      }
    ];
  }
  if (kind === 'models') {
    return [
      {
        label: 'Claude Sonnet 4.6',
        isBaseline: true,
        agent: ag,
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      },
      {
        label: 'GPT-5.4',
        isBaseline: false,
        agent: ag,
        model: 'gpt-5.4',
        effort: 'medium',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      }
    ];
  }
  if (kind === 'effort') {
    return [
      {
        label: 'Effort Low',
        isBaseline: true,
        agent: ag,
        model: '',
        effort: 'low',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      },
      {
        label: 'Effort High',
        isBaseline: false,
        agent: ag,
        model: '',
        effort: 'high',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      }
    ];
  }
  if (kind === 'mcp') {
    return [
      {
        label: 'MCP Off',
        isBaseline: true,
        agent: ag,
        model: '',
        effort: 'default',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'off'
      },
      {
        label: 'MCP Default',
        isBaseline: false,
        agent: ag,
        model: '',
        effort: 'default',
        rtk: 'off',
        instructions: 'project',
        customInstructions: '',
        mcp: 'default'
      }
    ];
  }
  return [
    {
      label: 'No Instructions',
      isBaseline: true,
      agent: ag,
      model: '',
      effort: 'default',
      rtk: 'off',
      instructions: 'none',
      customInstructions: '',
      mcp: 'off'
    },
    {
      label: 'Caveman Concise',
      isBaseline: false,
      agent: ag,
      model: '',
      effort: 'default',
      rtk: 'off',
      instructions: 'custom',
      customInstructions:
        'Be terse and surgical. Minimal diff, no filler prose, no unrequested refactors.',
      mcp: 'off'
    }
  ];
}

function syncDraftVariantsFromDom() {
  const container = $('exp-variants');
  if (!container) return;
  const cards = [...container.querySelectorAll('.var-card')];
  if (!cards.length) return;
  draftVariants = cards.map((card, i) => ({
    label: card.querySelector('[data-vf="label"]')?.value || `Variant ${i + 1}`,
    isBaseline: Boolean(card.querySelector('[data-vf="isBaseline"]')?.checked),
    agent: card.querySelector('[data-vf="agent"]')?.value || 'copilot',
    model: card.querySelector('[data-vf="model"]')?.value || '',
    effort: card.querySelector('[data-vf="effort"]')?.value || 'default',
    rtk: card.querySelector('[data-vf="rtk"]')?.value || 'off',
    instructions: card.querySelector('[data-vf="instructions"]')?.value || 'project',
    customInstructions: card.querySelector('[data-vf="customInstructions"]')?.value || '',
    mcp: card.querySelector('[data-vf="mcp"]')?.value || 'off'
  }));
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
  const sel = makeEl('select', { 'data-vf': field, title });
  for (const [val, label] of options) {
    const o = makeEl('option', { value: val, textContent: label });
    if (val === current) o.selected = true;
    sel.append(o);
  }
  return sel;
}

function renderDraftVariants() {
  const container = $('exp-variants');
  if (!container) return;
  const caps = expState.capabilities || {};

  const cards = draftVariants.map((v, i) => {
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

    const row = makeEl('div', { className: 'var-row' }, [
      baseLabel,
      makeEl('input', {
        'data-vf': 'label',
        value: v.label,
        placeholder: 'Label'
      }),
      makeSelect('agent', 'Agent CLI', v.agent, [
        ['copilot', caps.copilot?.available === false ? 'copilot (missing)' : 'copilot'],
        ['claude', caps.claude?.available === false ? 'claude (missing)' : 'claude'],
        ['codex', caps.codex?.available === false ? 'codex (missing)' : 'codex']
      ]),
      makeEl('input', {
        'data-vf': 'model',
        list: 'known-models',
        value: v.model,
        placeholder: 'Model (default)'
      }),
      makeSelect('effort', 'Reasoning effort', v.effort, [
        ['default', 'effort: auto'],
        ['low', 'low'],
        ['medium', 'medium'],
        ['high', 'high'],
        ['xhigh', 'xhigh']
      ]),
      makeSelect('rtk', 'RTK compression', v.rtk, [
        ['off', 'RTK: off'],
        ['on', 'RTK: on'],
        ['ultra', 'RTK: ultra']
      ]),
      makeSelect('instructions', 'Instructions mode', v.instructions, [
        ['project', 'instr: project'],
        ['none', 'instr: none'],
        ['custom', 'instr: custom']
      ]),
      makeSelect('mcp', 'MCP servers', v.mcp, [
        ['off', 'MCP: off'],
        ['default', 'MCP: on']
      ]),
      makeEl('div', { style: 'display:flex;gap:4px' }, [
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
    ]);

    const card = makeEl(
      'div',
      {
        className: `var-card${v.isBaseline ? ' is-base' : ''}`,
        'data-var-idx': i
      },
      [row]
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
    return card;
  });

  container.replaceChildren(...cards);
}

function openExpModal(cloneFrom = null) {
  const f = $('expform');
  const repos = [
    ...new Set(state.sessions.map((s) => s.project).filter((p) => p && p !== 'unknown'))
  ].toSorted();
  const models = [
    ...new Set(state.sessions.flatMap((s) => (s.events || []).map((e) => e.model)).filter(Boolean))
  ].toSorted();
  $('known-repos').innerHTML = repos.map((r) => `<option value="${esc(r)}"></option>`).join('');
  $('known-models').innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join('');
  $('exp-caps-pills').innerHTML = renderCapsPills(expState.capabilities);
  $('exp-form-error').textContent = '';

  if (cloneFrom) {
    f.elements.name.value = `${cloneFrom.name} (copy)`;
    f.elements.repo.value = cloneFrom.repo || '';
    f.elements.baseRef.value = cloneFrom.base_ref || 'HEAD';
    f.elements.repeats.value = cloneFrom.repeats || 1;
    f.elements.timeoutSec.value = cloneFrom.timeout_sec || 600;
    f.elements.prompt.value = cloneFrom.prompt || '';
    f.elements.setupCmd.value = cloneFrom.setup_cmd || '';
    f.elements.verifyCmd.value = cloneFrom.verify_cmd || '';
    f.elements.judgeEnabled.checked = Boolean(cloneFrom.judge?.enabled);
    f.elements.judgeAgent.value = cloneFrom.judge?.agent || defaultAgent();
    f.elements.judgeModel.value = cloneFrom.judge?.model || '';
    f.elements.keepWorktrees.checked = Boolean(cloneFrom.keep_worktrees);
    draftVariants = (cloneFrom.variants || []).map((v) => ({ ...v }));
  } else {
    f.reset();
    f.elements.baseRef.value = 'HEAD';
    f.elements.repeats.value = 1;
    f.elements.timeoutSec.value = 600;
    f.elements.repo.value = $('project').value || repos[0] || '';
    f.elements.judgeAgent.value = defaultAgent();
    draftVariants = buildPresetVariants('rtk');
  }
  $('exp-judge-fields').style.display = f.elements.judgeEnabled.checked ? '' : 'none';
  renderDraftVariants();
  $('exp-modal').showModal();
}

function openEdit(id) {
  editing = state.sessions.find((s) => s.id === id);
  if (!editing) return;
  const f = $('tagform');
  f.elements.strategy.value = editing.strategy || '';
  f.elements.task.value = editing.task || '';
  f.elements.outcome.value = editing.outcome || 'unknown';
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
      opts('provider', [...new Set(state.sessions.map((s) => s.provider || 'codex'))].toSorted());
      opts('project', [...new Set(state.sessions.map((s) => s.project))].toSorted());
      opts('branch', [...new Set(state.sessions.map((s) => s.branch).filter(Boolean))].toSorted());
      opts(
        'model',
        [...new Set(state.sessions.flatMap((s) => s.events.map((e) => e.model)))].toSorted()
      );
      if (added > 0) updateLivePill(true);
      render({ reveal });
    }
  } catch (e) {
    $('status').textContent = e.message;
  }
}

async function loadExperiments({ includeCaps = false } = {}) {
  try {
    const reqs = [fetch('/api/experiments')];
    if (includeCaps || !expState.capabilities) reqs.push(fetch('/api/experiments/capabilities'));
    const [expRes, capsRes] = await Promise.all(reqs);
    if (expRes.ok) {
      const data = await expRes.json();
      expState.experiments = data.experiments || [];
      expState.activeId = data.activeId || null;
    }
    if (capsRes?.ok) {
      expState.capabilities = await capsRes.json();
    }
    if (ui.tab === 'experiments') render();
    else if (ui.drawerRunId) renderDrawer();
  } catch {}
}

function patchLiveBanner(ev) {
  const banner = $('exp-live-banner');
  if (!banner || ev.experimentId !== ui.selectedExpId) return false;
  const phaseEl = $('exp-live-phase');
  const tailEl = $('exp-live-tail');
  const elapEl = $('exp-live-elapsed');
  if (phaseEl && ev.phase) phaseEl.textContent = ev.phase;
  if (tailEl && ev.tail) tailEl.textContent = ev.tail;
  if (elapEl && Number.isFinite(ev.elapsedMs)) elapEl.textContent = fmtDur(ev.elapsedMs);
  return true;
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
        if (d.kind === 'run_progress') {
          ui.expLiveProgress = { ...ui.expLiveProgress, ...d };
          if (!patchLiveBanner(d) && ui.tab === 'experiments') render();
          return;
        }
        if (d.kind === 'run_started') {
          ui.expLiveProgress = {
            ...d,
            phase: 'setup',
            elapsedMs: 0,
            tail: 'Starting worktree…'
          };
        } else if (
          d.kind === 'experiment_done' &&
          ui.expLiveProgress?.experimentId === d.experimentId
        ) {
          ui.expLiveProgress = null;
        }
        if (d.runId) runDetailCache.delete(d.runId);
        if (!$('exp-modal').open) void loadExperiments();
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

/* Delegated Events */
document.addEventListener('pointermove', (e) => {
  const target = e.target.closest?.('[data-hud]');
  if (target) showHud(target.dataset.hud, e.clientX, e.clientY);
  else hideHud();
});

document.addEventListener('click', (e) => {
  const comboTrig = e.target.closest?.('.combo-trigger');
  if (comboTrig) {
    const id = comboTrig.closest('.combo')?.dataset.combo;
    if (id && comboState[id]) {
      if (comboState[id].open) closeCombo(id);
      else openCombo(id);
    }
    return;
  }

  const comboOpt = e.target.closest?.('[data-combo-opt], [data-combo-val]');
  if (comboOpt && comboOpt.dataset.comboId) {
    selectComboValue(comboOpt.dataset.comboId, comboOpt.dataset.comboVal ?? '');
    return;
  }

  if (!e.target.closest?.('.combo')) closeAllCombos();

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
    const orig = copyBtn.textContent;
    void (async () => {
      if (!navigator.clipboard) return;
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = '✓ Copied';
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.textContent = orig;
          copyBtn.classList.remove('copied');
        }, 1500);
      } catch {}
    })();
    return;
  }

  const closeBtn = e.target.closest?.('#drawer-close');
  if (closeBtn || e.target === $('drawer-backdrop')) {
    ui.drawerSessionId = null;
    ui.drawerRunId = null;
    renderDrawer();
    return;
  }

  if (e.target.closest?.('#open-exp-modal')) {
    openExpModal();
    return;
  }

  const selectExp = e.target.closest?.('[data-select-exp]');
  if (selectExp) {
    ui.selectedExpId = selectExp.dataset.selectExp;
    render();
    return;
  }

  const presetBtn = e.target.closest?.('[data-exp-preset]');
  if (presetBtn) {
    draftVariants = buildPresetVariants(presetBtn.dataset.expPreset);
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
      instructions: 'project',
      customInstructions: '',
      mcp: 'off'
    });
    renderDraftVariants();
    return;
  }

  const varDup = e.target.closest?.('[data-var-dup]');
  if (varDup) {
    syncDraftVariantsFromDom();
    const idx = Number(varDup.dataset.varDup);
    const copy = {
      ...draftVariants[idx],
      isBaseline: false,
      label: `${draftVariants[idx].label} (2)`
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

  const cloneExp = e.target.closest?.('[data-exp-clone]');
  if (cloneExp) {
    const exp = expState.experiments.find((x) => x.id === cloneExp.dataset.expClone);
    if (exp) openExpModal(exp);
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
    void fetch(`/api/experiments/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }).then(() => {
      if (ui.selectedExpId === id) ui.selectedExpId = null;
      return loadExperiments();
    });
    return;
  }

  const inspectRun = e.target.closest?.('[data-inspect-run]');
  if (inspectRun) {
    e.stopPropagation();
    ui.drawerSessionId = null;
    ui.drawerRunId = inspectRun.dataset.inspectRun;
    ui.runDrawerTab = 'diff';
    renderDrawer();
    return;
  }

  const runTabBtn = e.target.closest?.('[data-run-tab]');
  if (runTabBtn) {
    ui.runDrawerTab = runTabBtn.dataset.runTab;
    renderDrawer();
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
    ui.tab = goTab.dataset.goTab;
    document
      .querySelectorAll('[data-tab]')
      .forEach((x) => x.classList.toggle('active', x.dataset.tab === ui.tab));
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
    render();
    return;
  }

  const focusBranchBtn = e.target.closest?.('[data-focus-branch]');
  if (focusBranchBtn) {
    e.stopPropagation();
    $('branch').value = focusBranchBtn.dataset.focusBranch;
    if (focusBranchBtn.dataset.focusProj) $('project').value = focusBranchBtn.dataset.focusProj;
    ui.drawerSessionId = null;
    ui.tab = 'overview';
    document
      .querySelectorAll('[data-tab]')
      .forEach((x) => x.classList.toggle('active', x.dataset.tab === 'overview'));
    renderDrawer();
    render({ reveal: true });
    return;
  }

  const openBranchRow = e.target.closest?.('[data-open-branch]');
  if (openBranchRow) {
    $('branch').value = openBranchRow.dataset.openBranch;
    if (openBranchRow.dataset.openProj) $('project').value = openBranchRow.dataset.openProj;
    ui.tab = 'sessions';
    document
      .querySelectorAll('[data-tab]')
      .forEach((x) => x.classList.toggle('active', x.dataset.tab === 'sessions'));
    render({ reveal: true });
    return;
  }

  const bsortEl = e.target.closest?.('[data-bsort]');
  if (bsortEl) {
    const k = bsortEl.dataset.bsort;
    if (ui.branchSort.key === k) ui.branchSort.dir *= -1;
    else ui.branchSort = { key: k, dir: -1 };
    render();
    return;
  }

  const filterBtn = e.target.closest?.('[data-filter-type]');
  if (filterBtn) {
    const type = filterBtn.dataset.filterType;
    const val = filterBtn.dataset.filterVal;
    const selEl = $(type);
    if (selEl) {
      selEl.value = selEl.value === val ? '' : val;
      render();
    }
    return;
  }

  const dayEl = e.target.closest?.('[data-day]');
  if (dayEl) {
    const d = dayEl.dataset.day;
    ui.customDay = ui.customDay === d ? null : d;
    connectStream();
    render();
    return;
  }

  const sortEl = e.target.closest?.('[data-sort]');
  if (sortEl) {
    const k = sortEl.dataset.sort;
    if (ui.sessionSort.key === k) ui.sessionSort.dir *= -1;
    else ui.sessionSort = { key: k, dir: -1 };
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

document.addEventListener('input', (e) => {
  if (e.target.classList?.contains('combo-search')) {
    const id = e.target.closest('.combo')?.dataset.combo;
    if (id && comboState[id]) {
      comboState[id].query = e.target.value;
      comboState[id].hi = 0;
      renderComboList(id);
    }
  } else if (e.target.id === 'session-search') {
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
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'hide-default-branches') {
    ui.hideDefaultBranches = e.target.checked;
    render();
  } else if (e.target.id === 'manual-cross-model') {
    ui.manualCrossModel = e.target.checked;
    render();
  } else if (e.target.name === 'judgeEnabled') {
    $('exp-judge-fields').style.display = e.target.checked ? '' : 'none';
  } else if (e.target.dataset?.vf === 'instructions' || e.target.dataset?.vf === 'isBaseline') {
    syncDraftVariantsFromDom();
    renderDraftVariants();
  }
});

document.addEventListener('keydown', (e) => {
  const openId = Object.keys(comboState).find((k) => comboState[k].open);
  if (openId) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeCombo(openId, true);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const entries = comboEntries(openId);
      if (!entries.length) return;
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      comboState[openId].hi = (comboState[openId].hi + delta + entries.length) % entries.length;
      renderComboList(openId);
      $(`${openId}-list`)?.querySelector('.highlighted')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (
      e.key === 'Enter' &&
      (e.target.classList?.contains('combo-search') || e.target.id === `${openId}-trigger`)
    ) {
      e.preventDefault();
      const entries = comboEntries(openId);
      const picked = entries[comboState[openId].hi];
      if (picked) selectComboValue(openId, picked.value);
      return;
    }
  }
  if (
    e.key === 'Escape' &&
    (ui.drawerSessionId || ui.drawerRunId) &&
    !$('edit').open &&
    !$('exp-modal').open
  ) {
    ui.drawerSessionId = null;
    ui.drawerRunId = null;
    renderDrawer();
  }
});

$('expform').addEventListener('submit', async (e) => {
  e.preventDefault();
  syncDraftVariantsFromDom();
  const f = e.currentTarget;
  const errEl = $('exp-form-error');
  errEl.textContent = '';
  const submitBtn = $('exp-submit');
  submitBtn.disabled = true;
  try {
    const payload = {
      name: f.elements.name.value,
      repo: f.elements.repo.value,
      baseRef: f.elements.baseRef.value || 'HEAD',
      repeats: Number(f.elements.repeats.value) || 1,
      timeoutSec: Number(f.elements.timeoutSec.value) || 600,
      prompt: f.elements.prompt.value,
      setupCmd: f.elements.setupCmd.value,
      verifyCmd: f.elements.verifyCmd.value,
      keepWorktrees: f.elements.keepWorktrees.checked,
      variants: draftVariants.map((v, i) => ({ ...v, id: `v-${i + 1}` })),
      judge: {
        enabled: f.elements.judgeEnabled.checked,
        agent: f.elements.judgeAgent.value,
        model: f.elements.judgeModel.value
      }
    };
    const r = await fetch('/api/experiments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || `HTTP ${r.status}`);
    ui.selectedExpId = data.experiment.id;
    $('exp-modal').close();
    await loadExperiments();
    render();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
  }
});

$('exp-cancel').addEventListener('click', () => $('exp-modal').close());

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
  ui.tab = b.dataset.tab;
  document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
  if (ui.tab === 'experiments') void loadExperiments();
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

/* Boot */
await Promise.all([
  load({ forceRender: true, reveal: true }),
  loadExperiments({ includeCaps: true })
]);
connectStream();

// Fallback poller when SSE is unavailable or old server instance is still running.
let ticks = 0;
setInterval(async () => {
  if ($('edit').open || $('exp-modal').open || sseConnected) return;
  const live = isLiveView();
  if (!live && ++ticks % 3) return;
  if (live) await fetch('/api/refresh', { method: 'POST' }).catch(() => {});
  void load();
  if (ui.tab === 'experiments') void loadExperiments();
}, 5000);
