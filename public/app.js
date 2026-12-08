import {
  sumEvents,
  median,
  modelOf,
  projectName,
  stripTrailingSlashes,
  localDateKey,
  selectData,
  buildTimeSeries,
  computeKpis,
  computeBreakdowns,
  computeBranchCosts,
  computeBranchTotalForSession,
  attributePromptCosts,
  computeHeatmaps,
  computeSessionXray,
  computeRecentFeed,
  computeInsights,
  downsample
} from './analytics.js';

const $ = (id) => document.getElementById(id);

const fmt = (x) => Math.round(x || 0).toLocaleString();
const compact = (x) =>
  Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 }).format(x || 0);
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
  new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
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
const ui = {
  tab: 'overview',
  breakdownTab: 'models',
  heatmapTab: 'calendar',
  showAllInsights: false,
  customDay: null,
  drawerSessionId: null,
  xrayMode: 'turn',
  sessionSearch: '',
  sessionSort: { key: 'started', dir: -1 },
  branchSearch: '',
  hideDefaultBranches: false,
  branchSort: { key: 'cost', dir: -1 }
};

let editing = null;
let hudStore = new Map();
let hudSeq = 0;
let previewCache = new Map();
let seenEvents = new Set();
let freshEvents = new Set();
let initializedEvents = false;
let prevKpiNums = {};
let sse = null;
let sseLiveParam = null;
let sseConnected = false;

const isToday = () => $('period').value === 'today';
const isLiveView = () => isToday() && !ui.customDay;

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

function opts(id, items) {
  const el = $(id);
  const old = el.value;
  const label =
    id === 'model'
      ? 'models'
      : id === 'provider'
        ? 'providers'
        : id === 'branch'
          ? 'branches'
          : 'projects';
  el.innerHTML =
    `<option value="">All ${label}</option>` +
    items
      .map(
        (x) =>
          `<option value="${esc(x)}">${esc(id === 'project' ? `${projectName(x)} — ${x}` : x)}</option>`
      )
      .join('');
  el.value = items.includes(old) ? old : '';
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
      <div class="value" data-kpi="${esc(id)}" data-raw="${Number.isFinite(rawVal) ? rawVal : 0}" data-fmt="${esc(formatKind)}">${esc(valueText)}</div>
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
    const to = Number(el.dataset.raw);
    const kind = el.dataset.fmt;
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

function renderTimeSeriesChart(buckets, intraday) {
  if (!buckets.length || buckets.every((b) => b.stats.total === 0)) {
    return '<div class="empty">No matching token events in this period. Pick a wider period or clear filters.</div>';
  }
  const max = Math.max(1, ...buckets.map((b) => b.stats.total));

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
          title: `${b.label} (15m slot)`,
          stats: b.stats,
          foot: `${b.count} events · est. ${usd(b.stats.cost)}`
        });
        return `<g class="slice" data-hud="${hid}"><line class="guide" x1="${xi}" x2="${xi}" y1="${padT}" y2="${H - padB}" vector-effect="non-scaling-stroke"/><rect class="hit" x="${x0.toFixed(2)}" y="0" width="${Math.max(1, x1 - x0).toFixed(2)}" height="${H}"/></g>`;
      })
      .join('');

    return `<div class="linechart"><span class="axis-max">${esc(compact(max))}</span><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Intraday token consumption chart">${grid}${layers.join('')}${slices}</svg></div>
      <div class="axis-row"><span>${esc(buckets[0].label)}</span><span>${esc(buckets[Math.floor(buckets.length / 2)].label)}</span><span>${esc(buckets.at(-1).label)}</span></div>`;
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
    <div class="axis-row"><span>${esc(buckets[0].label)}</span><span>${esc(buckets[Math.floor(buckets.length / 2)].label)}</span><span>${esc(buckets.at(-1).label)}</span></div>`;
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
              foot: `${item.sessions} sessions · ${item.share.toFixed(1)}% share · est. ${usd(item.cost)} · saved ${usd(item.cacheSaved)}${item.isOther ? '' : ' · click to filter'}`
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
      const inp = ss.reduce((n, s) => n + s.visibleStats.input, 0);
      const cached = ss.reduce((n, s) => n + s.visibleStats.cached, 0);
      const cost = ss.reduce((n, s) => n + s.visibleStats.cost, 0);
      return `<tr>
        <td>${esc(name)}</td>
        <td class="num">${ss.length}</td>
        <td class="num">${fmt(tot)}</td>
        <td class="num">${fmt(med)}</td>
        <td class="num">${inp ? ((cached / inp) * 100).toFixed(1) + '%' : '—'}</td>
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
      deltaHtml: deltaBadge(kpis.deltas.totalPct, { neutral: true, title: cmp }),
      sparkHtml: sparklineSvg(kpis.sparklines.total, 'var(--accent)', 'tot'),
      footLeft: `<strong>${esc(usd(kpis.curr.cost))}</strong> est. API equiv.`,
      footRight: esc(fmt(kpis.curr.total)),
      revealDelay: reveal ? 0 : null
    })}
    ${kpiCard({
      id: 'cache',
      label: 'Cache hit rate',
      valueText: kpis.curr.input ? `${kpis.curr.cacheRate.toFixed(1)}%` : '—',
      rawVal: kpis.curr.cacheRate,
      formatKind: 'pct',
      deltaHtml: deltaBadge(kpis.deltas.cachePp, { suffix: 'pp', title: cmp }),
      sparkHtml: sparklineSvg(kpis.sparklines.cache, 'var(--blue)', 'cache'),
      footLeft: `<strong>${esc(usd(kpis.curr.cacheSaved))}</strong> saved`,
      footRight: `${esc(compact(kpis.curr.cached))} cached`,
      revealDelay: reveal ? 40 : null
    })}
    ${kpiCard({
      id: 'output',
      label: 'Output & reasoning',
      valueText: compact(kpis.curr.output),
      rawVal: kpis.curr.output,
      formatKind: 'compact',
      deltaHtml: deltaBadge(kpis.deltas.outputPct, { neutral: true, title: cmp }),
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

  const chartTitle = sel.bounds.customDay
    ? `Intraday tokens · ${sel.bounds.customDay}`
    : sel.bounds.isLive
      ? 'Live token consumption today'
      : 'Daily token consumption';
  const chartSub = sel.bounds.intraday
    ? '15-min intervals · hover for HUD breakdown'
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
        ${renderTimeSeriesChart(buckets, sel.bounds.intraday)}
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
    if (key === 'cache') return b.cacheRate;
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
      <td class="num positive">${esc(usd(b.cacheSaved))}</td>
      <td class="num">${esc(compact(b.total))}</td>
      <td class="num">${fmt(b.sessions)}</td>
      <td class="num">${fmt(b.turns)}</td>
      <td class="num">${esc(usd(b.costPerSession))}</td>
      <td class="num">${b.input ? b.cacheRate.toFixed(0) + '%' : '—'}</td>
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

function experimentsView({ sessions }) {
  const eligible = sessions.filter(
    (s) => s.task && s.strategy && ['pass', 'fail'].includes(s.outcome)
  );
  const cohorts = Map.groupBy(eligible, (s) => JSON.stringify([s.task, modelOf(s)]));
  return (
    `<div class="panel">
      <h2>Controlled comparisons</h2>
      <p>Tag sessions with the same globally unique task ID (including across worktrees), use the same starting commit, model, reasoning level and tests. Full-session totals used, regardless of selected period.</p>
      <p class="warning">Manual experiment tracking. One session = one run. Mixed-model sessions are grouped separately. No statistical significance claims.</p>
    </div>` +
    ([...cohorts]
      .map(([, ss]) => {
        const task = ss[0].task;
        const model = modelOf(ss[0]);
        const project = [...new Set(ss.map((s) => projectName(s.project)))].join(' · ');
        const groups = Map.groupBy(ss, (s) => s.strategy);
        const stats = [...groups].map(([name, rs]) => {
          const values = rs.map((s) => sumEvents(s.events).total);
          const passed = rs.filter((s) => s.outcome === 'pass').length;
          return {
            name,
            n: rs.length,
            passed,
            med: median(values),
            min: Math.min(...values),
            max: Math.max(...values),
            per: passed ? values.reduce((a, b) => a + b, 0) / passed : null
          };
        });
        const baseline = stats.find((x) => x.name.toLowerCase() === 'baseline');
        return `<div class="panel">
        <div class="panel-head"><div><h2>${esc(task)}</h2><div class="panel-sub">${esc(project)} · ${esc(model)}</div></div></div>
        <div class="scroll"><table><thead><tr><th>Strategy</th><th class="num">Runs</th><th class="num">Passed</th><th class="num">Median</th><th class="num">Range</th><th class="num">Tokens / success</th><th class="num">vs baseline*</th></tr></thead><tbody>${stats
          .map((x) => {
            const delta = baseline?.per && x.per !== null ? (x.per / baseline.per - 1) * 100 : null;
            return `<tr><td>${esc(x.name)}</td><td class="num">${x.n}</td><td class="num">${x.passed}/${x.n}</td><td class="num">${fmt(x.med)}</td><td class="num">${fmt(x.min)}–${fmt(x.max)}</td><td class="num">${x.per === null ? '—' : fmt(x.per)}</td><td class="num ${delta < 0 ? 'positive' : delta > 0 ? 'negative' : ''}">${delta === null ? '—' : (delta > 0 ? '+' : '') + delta.toFixed(1) + '%'}</td></tr>`;
          })
          .join('')}</tbody></table></div>
        <p class="muted">*All run tokens divided by successful runs; failed runs are charged to the strategy. Untested runs excluded. ${stats.some((x) => x.n < 5) ? 'Small sample: repeat runs before drawing conclusions.' : ''}</p>
      </div>`;
      })
      .join('') ||
      '<div class="panel empty">No assessed experiment runs yet. Open Sessions to tag a baseline and candidate.</div>')
  );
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
    if (key === 'cache') return s.visibleStats.cacheRate;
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
      <td class="num">${s.visibleStats.input ? s.visibleStats.cacheRate.toFixed(0) + '%' : '—'}</td>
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

function renderDrawer() {
  const drawer = $('drawer');
  const backdrop = $('drawer-backdrop');
  clearHudPrefix('d');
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
  const logHref = vscodeUrl(session.file);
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

  const branchTot = computeBranchTotalForSession(state.sessions, { ...session, branch });
  const callouts = [
    `<span class="callout-pill peak">Peak prompt: ${esc(compact(xray.peakInput.value))} (#${xray.peakInput.index + 1})</span>`,
    `<span class="callout-pill cache">Cache saved: ${esc(usd(s.cacheSaved))} (${s.cacheRate.toFixed(1)}%)</span>`,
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
        <div class="scroll"><table><thead><tr><th>Model</th><th class="num">Events</th><th class="num">Tokens</th><th class="num">Cache</th><th class="num">Est. cost</th></tr></thead><tbody>${xray.byModel.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${m.count}</td><td class="num">${esc(compact(m.total))}</td><td class="num">${m.input ? m.cacheRate.toFixed(0) + '%' : '—'}</td><td class="num">${esc(usd(m.cost))}</td></tr>`).join('')}</tbody></table></div>
      </div>`
      : '';

  const logRows = xray.points
    .map(
      (p) => `<tr>
    <td class="num">${p.index}</td>
    <td class="mono">${esc(fmtTime(p.time))}</td>
    <td class="mono">${esc(p.model)}${p.switched ? ' <span class="pill-badge warn">switch</span>' : ''}</td>
    <td class="num">${esc(compact(p.uncached))}</td>
    <td class="num">${esc(compact(p.cached))}</td>
    <td class="num">${esc(compact(p.output))}</td>
    <td class="num">${p.input ? p.cacheRate.toFixed(0) + '%' : '—'}</td>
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
      <div class="mini-kpi"><div class="k">Cache hit</div><div class="v">${s.input ? s.cacheRate.toFixed(1) + '%' : '—'}</div><div class="s">${esc(compact(s.cached))} cached</div></div>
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
  if (ui.drawerSessionId) renderDrawer();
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
       <div class="hud-row"><span class="k"><i class="swatch" style="background:var(--cached)"></i>Cached input</span><span>${fmt(s.cached)}${s.input ? ` (${s.cacheRate.toFixed(0)}%)` : ''}</span></div>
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
        updateStatusText(d.scan);
        if (d.version && d.version !== state.version) void load();
      } catch {}
    });
    es.addEventListener('scan', (ev) => {
      try {
        updateStatusText(JSON.parse(ev.data).scan);
      } catch {}
    });
    es.addEventListener('update', () => {
      updateLivePill(true);
      if (!$('edit').open) void load();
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
    renderDrawer();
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
    ui.drawerSessionId = xrayEl.dataset.xray;
    renderDrawer();
  }
});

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
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'hide-default-branches') {
    ui.hideDefaultBranches = e.target.checked;
    render();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.drawerSessionId && !$('edit').open) {
    ui.drawerSessionId = null;
    renderDrawer();
  }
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
  ui.tab = b.dataset.tab;
  document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
  render({ reveal: true });
});

for (const id of ['period', 'provider', 'project', 'branch', 'model']) {
  $(id).addEventListener('change', () => {
    if (id === 'period') ui.customDay = null;
    connectStream();
    render();
  });
}

$('refresh').addEventListener('click', async () => {
  try {
    await fetch('/api/refresh', { method: 'POST' });
    await load({ forceRender: true });
  } catch (e) {
    $('status').textContent = e.message;
  }
});

/* Boot */
await load({ forceRender: true, reveal: true });
connectStream();

// Fallback poller when SSE is unavailable or old server instance is still running.
let ticks = 0;
setInterval(async () => {
  if ($('edit').open || sseConnected) return;
  const live = isLiveView();
  if (!live && ++ticks % 3) return;
  if (live) await fetch('/api/refresh', { method: 'POST' }).catch(() => {});
  void load();
}, 5000);
