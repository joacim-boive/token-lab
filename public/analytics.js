const DAY_MS = 86400000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const SLOT_MS = 15 * 60 * 1000;
const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const NO_CACHE_PROVIDERS = new Set(['copilot-chat', 'cursor']);

export function providerReportsCache(provider) {
  return !NO_CACHE_PROVIDERS.has(provider || 'codex');
}

function tagCacheSupport(event, reportsCache) {
  if (reportsCache || (event.cached || 0) > 0) return event;
  return event.cacheReported === false ? event : { ...event, cacheReported: false };
}

// Approximate public API-equivalent reference pricing ($ per 1M tokens) for orientation only.
const RATE_RULES = [
  { match: /opus/i, in: 5.0, cache: 0.5, out: 25.0 },
  { match: /sonnet/i, in: 3.0, cache: 0.3, out: 15.0 },
  { match: /haiku/i, in: 1.0, cache: 0.1, out: 5.0 },
  { match: /flash|mini|nano/i, in: 0.25, cache: 0.025, out: 1.0 },
  { match: /gemini/i, in: 1.25, cache: 0.125, out: 10.0 },
  { match: /grok/i, in: 3.0, cache: 0.3, out: 15.0 },
  { match: /mai/i, in: 1.5, cache: 0.15, out: 6.0 },
  { match: /gpt|codex|o[134]/i, in: 2.5, cache: 0.25, out: 10.0 }
];
const DEFAULT_RATE = { in: 2.5, cache: 0.25, out: 10.0 };

export const pad2 = (n) => String(n).padStart(2, '0');

export function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function parseLocalDateKey(dayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr || '');
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

export function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function projectName(p) {
  if (!p || p === 'unknown') return 'unknown';
  const parts = stripTrailingSlashes(String(p)).split(/[\\/]/);
  return parts.at(-1) || p;
}

export function sameProjectPath(a, b) {
  if (!a || !b) return false;
  return stripTrailingSlashes(String(a)) === stripTrailingSlashes(String(b));
}

export function filterExperimentsByProject(experiments, project) {
  const list = experiments || [];
  if (!project) return list;
  return list.filter((e) => sameProjectPath(e?.repo, project));
}

export function experimentModels(exp) {
  if (!exp) return [];
  const seen = new Map();
  const add = (m) => {
    const clean = String(m ?? '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  for (const v of exp.variants || []) add(v?.model);
  for (const r of exp.runs || []) {
    if (r?.is_reference) continue;
    add(r?.config?.model);
  }
  return [...seen.values()];
}

function experimentSearchText(exp, models) {
  const parts = [
    exp?.name,
    exp?.repo,
    exp?.repo ? projectName(exp.repo) : '',
    exp?.base_ref,
    exp?.prompt,
    exp?.source?.prTitle,
    exp?.source?.prId,
    exp?.source?.branch,
    ...models
  ];
  for (const v of exp?.variants || []) {
    parts.push(v?.label, v?.agent);
  }
  for (const r of exp?.runs || []) {
    if (r?.is_reference) continue;
    parts.push(r?.variant_label, r?.config?.agent);
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function matchesModels(expModelKeys, selectedKeys, matchMode) {
  if (!selectedKeys.size) return true;
  if (matchMode === 'exact') {
    if (expModelKeys.size !== selectedKeys.size) return false;
  }
  for (const k of selectedKeys) {
    if (!expModelKeys.has(k)) return false;
  }
  return true;
}

export function filterExperiments(
  experiments,
  { project = '', models = [], matchMode = 'all', query = '' } = {}
) {
  const list = filterExperimentsByProject(experiments, project);
  const selectedKeys = new Set(
    [...(models || [])]
      .map((m) =>
        String(m ?? '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
  );
  const terms = String(query || '')
    .trim()
    .toLowerCase()
    .split(/[\s,+]+/)
    .filter(Boolean);

  if (!selectedKeys.size && !terms.length) return list;

  return list.filter((exp) => {
    const expModels = experimentModels(exp);
    if (selectedKeys.size) {
      const expModelKeys = new Set(expModels.map((m) => m.toLowerCase()));
      if (!matchesModels(expModelKeys, selectedKeys, matchMode)) return false;
    }
    if (terms.length) {
      const hay = experimentSearchText(exp, expModels);
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });
}

export function collectExperimentModels(
  experiments = [],
  { selectedModels = [], matchMode = 'all', query = '' } = {}
) {
  const list = experiments || [];
  const selectedByKey = new Map();
  for (const m of selectedModels || []) {
    const clean = String(m ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!selectedByKey.has(key)) selectedByKey.set(key, clean);
  }

  const terms = String(query || '')
    .trim()
    .toLowerCase()
    .split(/[\s,+]+/)
    .filter(Boolean);

  const byKey = new Map();
  const expEntries = [];
  for (const exp of list) {
    const models = experimentModels(exp);
    const modelKeys = new Set(models.map((m) => m.toLowerCase()));
    for (const m of models) {
      const key = m.toLowerCase();
      let rec = byKey.get(key);
      if (!rec) {
        rec = { key, model: m, totalCount: 0 };
        byKey.set(key, rec);
      }
      rec.totalCount += 1;
    }
    const queryOk =
      !terms.length || terms.every((t) => experimentSearchText(exp, models).includes(t));
    if (queryOk) expEntries.push(modelKeys);
  }

  for (const [key, model] of selectedByKey) {
    if (!byKey.has(key)) byKey.set(key, { key, model, totalCount: 0 });
  }

  const selectedKeys = new Set(selectedByKey.keys());
  const out = [];
  for (const rec of byKey.values()) {
    const selected = selectedKeys.has(rec.key);
    const targetKeys = selected ? selectedKeys : new Set([...selectedKeys, rec.key]);
    let matchCount = 0;
    for (const expModelKeys of expEntries) {
      if (matchesModels(expModelKeys, targetKeys, matchMode)) matchCount += 1;
    }
    out.push({
      model: rec.model,
      totalCount: rec.totalCount,
      matchCount,
      selected
    });
  }

  out.sort((a, b) => b.totalCount - a.totalCount || a.model.localeCompare(b.model));
  return out;
}

export function collectProjectOptions(sessions = [], experiments = []) {
  const byNorm = new Map();
  for (const s of sessions || []) {
    if (!s?.project) continue;
    const key = stripTrailingSlashes(String(s.project)) || String(s.project);
    if (!byNorm.has(key)) byNorm.set(key, s.project);
  }
  for (const e of experiments || []) {
    if (!e?.repo) continue;
    const key = stripTrailingSlashes(String(e.repo)) || String(e.repo);
    if (!byNorm.has(key)) byNorm.set(key, e.repo);
  }
  return [...byNorm.values()].toSorted();
}

export function filterOptions(items, query, format = (x) => x) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return items;
  const terms = q.split(/\s+/);
  return items.filter((item) => {
    const hay = `${item} ${format(item)}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function modelPricing(model) {
  const name = String(model || '');
  for (const r of RATE_RULES) {
    if (r.match.test(name)) return r;
  }
  return DEFAULT_RATE;
}

export function eventCost(e) {
  const rate = modelPricing(e.model);
  const input = e.input || 0;
  const cached = Math.min(input, e.cached || 0);
  const uncached = Math.max(0, input - cached);
  const output = e.output || 0;
  const cost = (uncached * rate.in + cached * rate.cache + output * rate.out) / 1e6;
  const saved = (cached * Math.max(0, rate.in - rate.cache)) / 1e6;
  return { cost, saved };
}

export function sumEvents(events) {
  let input = 0,
    cacheInput = 0,
    cached = 0,
    uncached = 0,
    output = 0,
    visibleOutput = 0,
    reasoning = 0,
    cost = 0,
    cacheSaved = 0,
    credits = 0,
    hasCredits = false;
  for (const e of events) {
    const inp = e.input || 0;
    const c = Math.min(inp, e.cached || 0);
    const out = e.output || 0;
    const r = Math.min(out, e.reasoning || 0);
    input += inp;
    if (e.cacheReported !== false || c > 0) cacheInput += inp;
    cached += c;
    uncached += inp - c;
    output += out;
    reasoning += r;
    visibleOutput += out - r;
    const ec = eventCost(e);
    cost += ec.cost;
    cacheSaved += ec.saved;
    if (Number.isFinite(e.credits) && e.credits >= 0) {
      credits += e.credits;
      hasCredits = true;
    }
  }
  const total = input + output;
  return {
    input,
    cacheInput,
    cached,
    uncached,
    output,
    visibleOutput,
    reasoning,
    total,
    cost,
    cacheSaved,
    credits: hasCredits ? credits : null,
    cacheRate: cacheInput ? (cached / cacheInput) * 100 : null,
    reasoningRate: output ? (reasoning / output) * 100 : 0,
    count: events.length
  };
}

export function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function modelOf(session) {
  return (
    [...new Set((session.events || []).map((e) => e.model))]
      .toSorted((a, b) => String(a).localeCompare(String(b)))
      .join(' + ') || 'unknown'
  );
}

export function periodBounds(period, now = Date.now(), customDay = null) {
  if (customDay) {
    const start = parseLocalDateKey(customDay);
    if (start !== null) {
      const isSameDay = localDateKey(now) === customDay;
      const end = isSameDay ? Infinity : start + DAY_MS - 1;
      return {
        start,
        end,
        prevStart: start - DAY_MS,
        prevEnd: isSameDay ? now - DAY_MS : start,
        intraday: true,
        isLive: isSameDay,
        slotMs: SLOT_MS,
        windowMs: DAY_MS,
        customDay,
        compareLabel: isSameDay ? 'vs yesterday (same time)' : 'vs prior day'
      };
    }
  }
  if (period === 'live1h') {
    const start = Math.floor(now / MIN_MS) * MIN_MS - 59 * MIN_MS;
    return {
      start,
      end: Infinity,
      prevStart: start - HOUR_MS,
      prevEnd: now - HOUR_MS,
      intraday: true,
      isLive: true,
      slotMs: MIN_MS,
      windowMs: HOUR_MS,
      customDay: null,
      compareLabel: 'vs prior hour'
    };
  }
  if (period === 'today') {
    const start = startOfLocalDay(now);
    return {
      start,
      end: Infinity,
      prevStart: start - DAY_MS,
      prevEnd: now - DAY_MS,
      intraday: true,
      isLive: true,
      slotMs: SLOT_MS,
      windowMs: DAY_MS,
      customDay: null,
      compareLabel: 'vs yesterday (same time)'
    };
  }
  const days = Number(period);
  if (days > 0) {
    const start = now - days * DAY_MS;
    return {
      start,
      end: Infinity,
      prevStart: start - days * DAY_MS,
      prevEnd: start,
      intraday: false,
      isLive: false,
      customDay: null,
      compareLabel: `vs prior ${days}d`
    };
  }
  return {
    start: 0,
    end: Infinity,
    prevStart: null,
    prevEnd: null,
    intraday: false,
    isLive: false,
    customDay: null,
    compareLabel: null
  };
}

function scaledTurns(session, subsetLen) {
  const totalEv = session.events?.length || 0;
  const rawTurns = session.turns || totalEv;
  if (!subsetLen) return 0;
  if (!totalEv || subsetLen >= totalEv) return rawTurns;
  return Math.max(1, Math.round(rawTurns * (subsetLen / totalEv)));
}

export const DEFAULT_PERIOD = 'today';
export const VALID_PERIODS = new Set(['live1h', 'today', '7', '30', '90', '0']);
export const VALID_TABS = new Set([
  'overview',
  'branches',
  'experiments',
  'highscores',
  'sessions'
]);
export const SELECTION_STORAGE_KEY = 'token-lab.selections.v1';

const nonEmptyString = (v) => (typeof v === 'string' ? v : '');

export function normalizeSelections(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const period = VALID_PERIODS.has(obj.period) ? obj.period : DEFAULT_PERIOD;
  const tab = VALID_TABS.has(obj.tab) ? obj.tab : 'overview';
  const customDay =
    typeof obj.customDay === 'string' && parseLocalDateKey(obj.customDay) !== null
      ? obj.customDay
      : null;
  return {
    tab,
    period,
    provider: nonEmptyString(obj.provider),
    project: nonEmptyString(obj.project),
    branch: nonEmptyString(obj.branch),
    model: nonEmptyString(obj.model),
    customDay
  };
}

export function readSelections(storage) {
  try {
    const raw = storage?.getItem?.(SELECTION_STORAGE_KEY);
    if (!raw) return normalizeSelections(null);
    return normalizeSelections(JSON.parse(raw));
  } catch {
    return normalizeSelections(null);
  }
}

export function writeSelections(storage, selections) {
  try {
    storage?.setItem?.(SELECTION_STORAGE_KEY, JSON.stringify(normalizeSelections(selections)));
  } catch {}
}

export const TABLE_SORTS_STORAGE_KEY = 'token-lab.table-sorts.v1';

export const TABLE_SORT_CONFIG = {
  sessions: {
    defaultKey: 'started',
    defaultDir: -1,
    keys: new Set([
      'started',
      'provider',
      'project',
      'model',
      'tokens',
      'credits',
      'cost',
      'turns',
      'perTurn',
      'cache',
      'strategy'
    ]),
    ascKeys: new Set(['provider', 'project', 'model', 'strategy'])
  },
  branches: {
    defaultKey: 'cost',
    defaultDir: -1,
    keys: new Set([
      'branch',
      'credits',
      'cost',
      'saved',
      'tokens',
      'sessions',
      'turns',
      'perSession',
      'cache'
    ]),
    ascKeys: new Set(['branch'])
  },
  highscores: {
    defaultKey: 'score',
    defaultDir: -1,
    keys: new Set([
      'model',
      'score',
      'passRate',
      'arenaWinRate',
      'quality',
      'duration',
      'tokens',
      'credits',
      'cost',
      'runs'
    ]),
    ascKeys: new Set(['model', 'duration', 'tokens', 'credits', 'cost'])
  },
  strategy: {
    defaultKey: 'tokens',
    defaultDir: -1,
    keys: new Set(['strategy', 'sessions', 'tokens', 'median', 'cache', 'credits', 'cost']),
    ascKeys: new Set(['strategy'])
  },
  expVariants: {
    defaultKey: 'order',
    defaultDir: 1,
    keys: new Set([
      'order',
      'label',
      'passed',
      'duration',
      'speed',
      'tokens',
      'tokensPerPass',
      'credits',
      'cost',
      'tools',
      'rtk',
      'quality'
    ]),
    ascKeys: new Set([
      'order',
      'label',
      'duration',
      'tokens',
      'tokensPerPass',
      'credits',
      'cost',
      'tools'
    ])
  },
  expRuns: {
    defaultKey: 'order',
    defaultDir: 1,
    keys: new Set([
      'order',
      'id',
      'variant',
      'status',
      'verify',
      'duration',
      'speed',
      'tokens',
      'credits',
      'cost',
      'diff',
      'judge',
      'human'
    ]),
    ascKeys: new Set([
      'order',
      'id',
      'variant',
      'status',
      'duration',
      'tokens',
      'credits',
      'cost',
      'diff'
    ])
  },
  cohorts: {
    defaultKey: 'strategy',
    defaultDir: 1,
    keys: new Set([
      'strategy',
      'runs',
      'passed',
      'duration',
      'tokens',
      'credits',
      'cost',
      'tokensPerPass',
      'delta'
    ]),
    ascKeys: new Set([
      'strategy',
      'duration',
      'tokens',
      'credits',
      'cost',
      'tokensPerPass',
      'delta'
    ])
  }
};

export function normalizeTableSorts(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [table, cfg] of Object.entries(TABLE_SORT_CONFIG)) {
    const entry = obj[table];
    const key =
      entry && typeof entry.key === 'string' && cfg.keys.has(entry.key)
        ? entry.key
        : cfg.defaultKey;
    const dir = entry && (entry.dir === 1 || entry.dir === -1) ? entry.dir : cfg.defaultDir;
    out[table] = { key, dir };
  }
  return out;
}

export function readTableSorts(storage) {
  try {
    const raw = storage?.getItem?.(TABLE_SORTS_STORAGE_KEY);
    if (!raw) return normalizeTableSorts(null);
    return normalizeTableSorts(JSON.parse(raw));
  } catch {
    return normalizeTableSorts(null);
  }
}

export function writeTableSorts(storage, sorts) {
  try {
    storage?.setItem?.(TABLE_SORTS_STORAGE_KEY, JSON.stringify(normalizeTableSorts(sorts)));
  } catch {}
}

export function toggleTableSort(current, table, key) {
  const cfg = TABLE_SORT_CONFIG[table];
  if (!cfg || !cfg.keys.has(key)) return current;
  const cur = current?.[table] || { key: cfg.defaultKey, dir: cfg.defaultDir };
  const next =
    cur.key === key
      ? { key, dir: cur.dir === 1 ? -1 : 1 }
      : { key, dir: cfg.ascKeys.has(key) ? 1 : -1 };
  return { ...current, [table]: next };
}

export function compareText(a, b, dir = 1) {
  return String(a ?? '').localeCompare(String(b ?? ''), undefined, { sensitivity: 'base' }) * dir;
}

export function selectData(
  sessions,
  {
    period = DEFAULT_PERIOD,
    provider = '',
    project = '',
    branch = '',
    model = '',
    customDay = null
  } = {},
  now = Date.now()
) {
  const bounds = periodBounds(period, now, customDay);
  const visibleSessions = [];
  const prevSessions = [];
  const scopedSessions = [];
  const events = [];
  const prevEvents = [];
  const scopedEvents = [];

  for (const s of sessions) {
    const prov = s.provider || 'codex';
    if (provider && prov !== provider) continue;
    if (project && s.project !== project) continue;
    if (branch && (s.branch || '') !== branch) continue;
    const reportsCache = providerReportsCache(prov);

    const scoped = [];
    const vis = [];
    const prev = [];
    for (const rawEv of s.events || []) {
      if (model && rawEv.model !== model) continue;
      const e = tagCacheSupport(rawEv, reportsCache);
      scoped.push(e);
      if (e.time >= bounds.start && e.time <= bounds.end) vis.push(e);
      else if (bounds.prevStart !== null && e.time >= bounds.prevStart && e.time < bounds.prevEnd)
        prev.push(e);
    }
    if (scoped.length) {
      scopedSessions.push({ ...s, visible: scoped });
      for (const e of scoped) scopedEvents.push(e);
    }
    if (vis.length) {
      const visibleStats = sumEvents(vis);
      const visibleTurns = scaledTurns(s, vis.length);
      const lastEventTime = vis.reduce((m, e) => Math.max(m, e.time), 0);
      visibleSessions.push({
        ...s,
        visible: vis,
        visibleStats,
        visibleTurns,
        lastEventTime
      });
      for (const e of vis) events.push(e);
    }
    if (prev.length) {
      prevSessions.push({
        ...s,
        visible: prev,
        visibleTurns: scaledTurns(s, prev.length)
      });
      for (const e of prev) prevEvents.push(e);
    }
  }

  return {
    sessions: visibleSessions,
    events,
    prevSessions,
    prevEvents,
    scopedSessions,
    scopedEvents,
    bounds
  };
}

export function buildTimeSeries(events, bounds) {
  const map = new Map();
  if (bounds.intraday) {
    if (!events.length) return [];
    const slotMs = bounds.slotMs || SLOT_MS;
    const totalSlots = Math.max(1, Math.round((bounds.windowMs || DAY_MS) / slotMs));
    const maxSlot = totalSlots - 1;
    const origin = bounds.start;
    const slotIndex = (time) =>
      Math.max(0, Math.min(maxSlot, Math.floor((time - origin) / slotMs)));
    let startSlot = maxSlot;
    let endSlot = 0;
    for (const e of events) {
      const idx = slotIndex(e.time);
      if (idx < startSlot) startSlot = idx;
      if (idx > endSlot) endSlot = idx;
    }
    const labelFor = (t) => {
      const d = new Date(t);
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    };
    for (let i = startSlot; i <= endSlot; i++) {
      const start = origin + i * slotMs;
      const label = labelFor(start);
      map.set(start, { key: label, label, start, events: [] });
    }
    for (const e of events) {
      const start = origin + slotIndex(e.time) * slotMs;
      map.get(start).events.push(e);
    }
  } else {
    for (const e of events) {
      const key = localDateKey(e.time);
      if (!map.has(key))
        map.set(key, {
          key,
          label: key,
          start: parseLocalDateKey(key),
          events: []
        });
      map.get(key).events.push(e);
    }
    const keys = [...map.keys()].toSorted((a, b) => a.localeCompare(b));
    if (keys.length) {
      const start = new Date(keys[0] + 'T12:00:00');
      const end = new Date(keys.at(-1) + 'T12:00:00');
      for (let i = 0; i < 2000; i++) {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        if (d > end) break;
        const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
        if (!map.has(key))
          map.set(key, {
            key,
            label: key,
            start: parseLocalDateKey(key),
            events: []
          });
      }
    }
  }

  const series = [...map.values()]
    .toSorted((a, b) => a.start - b.start)
    .map((b) => ({
      key: b.key,
      label: b.label,
      start: b.start,
      stats: sumEvents(b.events),
      count: b.events.length
    }));
  const first = series.findIndex((b) => b.stats.total > 0);
  if (first === -1) return [];
  let last = series.length - 1;
  while (last > first && series[last].stats.total <= 0) last--;
  return series.slice(first, last + 1);
}

function pctDelta(curr, prev) {
  if (prev === null || prev === undefined) return null;
  if (prev === 0) return curr > 0 ? 100 : 0;
  return ((curr - prev) / prev) * 100;
}

export function computeKpis(selection, allSessions, now = Date.now()) {
  const { sessions, events, prevSessions, prevEvents, bounds } = selection;
  const curr = sumEvents(events);
  const hasPrev = bounds.prevStart !== null;
  const prev = hasPrev ? sumEvents(prevEvents) : null;

  const currTurns = sessions.reduce((n, s) => n + s.visibleTurns, 0);
  const prevTurns = hasPrev ? prevSessions.reduce((n, s) => n + s.visibleTurns, 0) : null;
  const tokPerTurn = currTurns ? curr.total / currTurns : 0;
  const prevTokPerTurn = prevTurns ? prev.total / prevTurns : null;

  const buckets = buildTimeSeries(events, bounds, now);
  const sparkTotal = buckets.map((b) => b.stats.total);
  const sparkCache = buckets.map((b) => b.stats.cacheRate).filter((v) => v !== null);
  const sparkOutput = buckets.map((b) => b.stats.output);
  const sparkTurns = buckets.map((b) => b.count);

  // Rolling 15m burn rate + active sessions across currently scoped provider/project/model
  const activeCutoff = now - ACTIVE_WINDOW_MS;
  let recentTokens = 0;
  let recentEvents = 0;
  const activeSessions = [];
  for (const s of selection.scopedSessions || sessions) {
    let sRecent = 0;
    let lastT = 0;
    for (const e of s.visible || s.events || []) {
      if (e.time >= activeCutoff) {
        recentTokens += (e.input || 0) + (e.output || 0);
        recentEvents++;
        sRecent += (e.input || 0) + (e.output || 0);
        if (e.time > lastT) lastT = e.time;
      }
    }
    if (sRecent > 0)
      activeSessions.push({
        id: s.id,
        project: s.project,
        projectName: projectName(s.project),
        provider: s.provider || 'codex',
        recentTokens: sRecent,
        lastTime: lastT
      });
  }
  activeSessions.sort((a, b) => b.lastTime - a.lastTime);

  const todayStart = startOfLocalDay(now);
  const elapsedHours = Math.max(0.25, (now - todayStart) / 3600000);
  let todayTokens = 0;
  for (const e of selection.scopedEvents || events) {
    if (e.time >= todayStart) todayTokens += (e.input || 0) + (e.output || 0);
  }

  return {
    curr,
    prev,
    sessionsCount: sessions.length,
    turns: currTurns,
    tokPerTurn,
    outInRatio: curr.output ? curr.input / curr.output : 0,
    deltas: {
      totalPct: hasPrev ? pctDelta(curr.total, prev.total) : null,
      cachePp:
        hasPrev && prev.cacheRate !== null && curr.cacheRate !== null
          ? curr.cacheRate - prev.cacheRate
          : null,
      outputPct: hasPrev ? pctDelta(curr.output, prev.output) : null,
      tokPerTurnPct: hasPrev && prevTokPerTurn ? pctDelta(tokPerTurn, prevTokPerTurn) : null
    },
    compareLabel: bounds.compareLabel,
    sparklines: {
      total: sparkTotal,
      cache: sparkCache,
      output: sparkOutput,
      turns: sparkTurns
    },
    live: {
      burnPerMin15m: recentTokens / 15,
      recentTokens15m: recentTokens,
      recentEvents15m: recentEvents,
      todayTokens,
      todayPerHour: todayTokens / elapsedHours,
      activeSessions
    }
  };
}

function finalizeBreakdown(map, grandTotal, topN = 8, sortBy = 'total') {
  const items = [...map.values()]
    .map((g) => {
      const stats = sumEvents(g.events);
      return {
        key: g.key,
        label: g.label,
        subtitle: g.subtitle || '',
        project: g.project || '',
        branch: g.branch || '',
        ...stats,
        sessions: g.sessionIds.size,
        share: grandTotal ? (stats.total / grandTotal) * 100 : 0
      };
    })
    .filter((x) => x.total > 0)
    .toSorted((a, b) =>
      sortBy === 'cost' ? b.cost - a.cost || b.total - a.total : b.total - a.total
    );

  if (items.length <= topN) return items;
  const head = items.slice(0, topN);
  const tail = items.slice(topN);
  const otherEvents = tail.flatMap((t) => map.get(t.key).events);
  const otherStats = sumEvents(otherEvents);
  const otherSessions = new Set();
  for (const t of tail) {
    for (const id of map.get(t.key).sessionIds) otherSessions.add(id);
  }
  head.push({
    key: '__other__',
    label: `Other (${tail.length})`,
    subtitle: `${tail.length} remaining items`,
    ...otherStats,
    sessions: otherSessions.size,
    share: grandTotal ? (otherStats.total / grandTotal) * 100 : 0,
    isOther: true
  });
  return head;
}

function pushBreakdown(map, key, label, subtitle, sid, e, extra = null) {
  let g = map.get(key);
  if (!g) {
    g = { key, label, subtitle, events: [], sessionIds: new Set(), ...extra };
    map.set(key, g);
  }
  g.events.push(e);
  g.sessionIds.add(sid);
}

export function computeBreakdowns(
  sessions,
  allSessions = sessions,
  topN = 8,
  filters = null,
  now = Date.now()
) {
  const models = new Map();
  const projects = new Map();
  const providers = new Map();
  const branches = new Map();

  let modelsTotal = 0,
    projectsTotal = 0,
    providersTotal = 0,
    branchesTotal = 0;

  if (filters) {
    // Non-self-filtering cross-breakdowns: each dimension keeps sibling options clickable.
    const bounds = periodBounds(filters.period, now, filters.customDay);
    for (const s of allSessions) {
      const prov = s.provider || 'codex';
      const reportsCache = providerReportsCache(prov);
      const pname = projectName(s.project);
      const br = s.branch || '';
      const matchProv = !filters.provider || prov === filters.provider;
      const matchProj = !filters.project || s.project === filters.project;
      const matchBranch = !filters.branch || br === filters.branch;
      for (const rawEv of s.events || []) {
        if (rawEv.time < bounds.start || rawEv.time > bounds.end) continue;
        const e = tagCacheSupport(rawEv, reportsCache);
        const tot = (e.input || 0) + (e.output || 0);
        const matchModel = !filters.model || e.model === filters.model;
        if (matchProv && matchProj && matchBranch) {
          modelsTotal += tot;
          pushBreakdown(models, e.model || 'unknown', e.model || 'unknown', '', s.id, e);
        }
        if (matchProv && matchModel && matchBranch) {
          projectsTotal += tot;
          pushBreakdown(projects, s.project, pname, s.project, s.id, e);
        }
        if (matchProj && matchModel && matchBranch) {
          providersTotal += tot;
          pushBreakdown(providers, prov, prov, '', s.id, e);
        }
        if (br && matchProv && matchProj && matchModel) {
          branchesTotal += tot;
          pushBreakdown(branches, `${s.project}\0${br}`, br, pname, s.id, e, {
            branch: br,
            project: s.project
          });
        }
      }
    }
  } else {
    for (const s of sessions) {
      const prov = s.provider || 'codex';
      const reportsCache = providerReportsCache(prov);
      const pname = projectName(s.project);
      const br = s.branch || '';
      for (const rawEv of s.visible || s.events || []) {
        const e = tagCacheSupport(rawEv, reportsCache);
        const tot = (e.input || 0) + (e.output || 0);
        modelsTotal += tot;
        projectsTotal += tot;
        providersTotal += tot;
        pushBreakdown(models, e.model || 'unknown', e.model || 'unknown', '', s.id, e);
        pushBreakdown(projects, s.project, pname, s.project, s.id, e);
        pushBreakdown(providers, prov, prov, '', s.id, e);
        if (br) {
          branchesTotal += tot;
          pushBreakdown(branches, `${s.project}\0${br}`, br, pname, s.id, e, {
            branch: br,
            project: s.project
          });
        }
      }
    }
  }

  const quotaMap = {};
  for (const s of allSessions) {
    for (const q of s.quotas || []) {
      const k = `${q.limit}|${q.slot}|${q.minutes}`;
      if (!quotaMap[k] || q.time > quotaMap[k].time) quotaMap[k] = q;
    }
  }

  return {
    models: finalizeBreakdown(models, modelsTotal, topN),
    projects: finalizeBreakdown(projects, projectsTotal, topN),
    branches: finalizeBreakdown(branches, branchesTotal, topN, 'cost'),
    providers: finalizeBreakdown(providers, providersTotal, topN),
    quotas: Object.values(quotaMap).toSorted((a, b) => (a.minutes || 0) - (b.minutes || 0))
  };
}

export function computeBranchCosts(sessions) {
  const groups = new Map();
  let unattributedSessions = 0;
  let unattributedCost = 0;

  for (const s of sessions) {
    const reportsCache = providerReportsCache(s.provider);
    const evs = (s.visible || s.events || []).map((e) => tagCacheSupport(e, reportsCache));
    if (!evs.length) continue;
    const br = (s.branch || '').trim();
    if (!br) {
      unattributedSessions++;
      unattributedCost += sumEvents(evs).cost;
      continue;
    }
    const key = `${s.project}\0${br}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        project: s.project,
        projectName: projectName(s.project),
        branch: br,
        isDefaultBranch: /^(main|master|develop|dev)$/i.test(br),
        events: [],
        sessionIds: [],
        turns: 0,
        models: new Map(),
        firstTime: Infinity,
        lastTime: 0
      };
      groups.set(key, g);
    }
    g.sessionIds.push(s.id);
    g.turns += s.visibleTurns ?? s.turns ?? evs.length;
    for (const e of evs) {
      g.events.push(e);
      if (e.time < g.firstTime) g.firstTime = e.time;
      if (e.time > g.lastTime) g.lastTime = e.time;
      const m = e.model || 'unknown';
      g.models.set(m, (g.models.get(m) || 0) + (e.input || 0) + (e.output || 0));
    }
  }

  const items = [...groups.values()]
    .map((g) => {
      const stats = sumEvents(g.events);
      const sessionsCount = g.sessionIds.length;
      const topModels = [...g.models.entries()]
        .toSorted((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([m]) => m);
      return {
        key: g.key,
        project: g.project,
        projectName: g.projectName,
        branch: g.branch,
        isDefaultBranch: g.isDefaultBranch,
        sessions: sessionsCount,
        sessionIds: g.sessionIds,
        turns: g.turns,
        ...stats,
        costPerSession: sessionsCount ? stats.cost / sessionsCount : 0,
        costPerTurn: g.turns ? stats.cost / g.turns : 0,
        creditsPerSession:
          stats.credits !== null && sessionsCount ? stats.credits / sessionsCount : null,
        firstTime: Number.isFinite(g.firstTime) ? g.firstTime : 0,
        lastTime: g.lastTime,
        topModels
      };
    })
    .toSorted((a, b) => b.cost - a.cost || b.total - a.total);

  const totalCost = items.reduce((a, b) => a + b.cost, 0);
  const totalSaved = items.reduce((a, b) => a + b.cacheSaved, 0);
  const totalTokens = items.reduce((a, b) => a + b.total, 0);
  const creditItems = items.filter((x) => x.credits !== null);
  const totalCredits = creditItems.length ? creditItems.reduce((a, b) => a + b.credits, 0) : null;
  for (const item of items) {
    item.costShare = totalCost ? (item.cost / totalCost) * 100 : 0;
  }

  return {
    items,
    totalCost,
    totalSaved,
    totalTokens,
    totalCredits,
    unattributedSessions,
    unattributedCost
  };
}

export function computeBranchTotalForSession(allSessions, session) {
  const br = (session?.branch || '').trim();
  if (!br) return null;
  const matching = allSessions.filter(
    (s) => s.project === session.project && (s.branch || '').trim() === br
  );
  if (!matching.length) return null;
  const allEvs = matching.flatMap((s) => {
    const reportsCache = providerReportsCache(s.provider);
    return (s.events || []).map((e) => tagCacheSupport(e, reportsCache));
  });
  const stats = sumEvents(allEvs);
  const turns = matching.reduce((n, s) => n + (s.turns || s.events?.length || 0), 0);
  return {
    branch: br,
    project: session.project,
    projectName: projectName(session.project),
    sessions: matching.length,
    turns,
    ...stats
  };
}

export function attributePromptCosts(prompts, events) {
  const sortedEvs = (events || []).toSorted((a, b) => a.time - b.time);
  const sessionStats = sumEvents(sortedEvs);
  if (!prompts?.length) {
    return {
      items: [],
      matchedEvents: 0,
      totalEvents: sortedEvs.length,
      sessionCost: sessionStats.cost
    };
  }

  let matchedEvents = 0;
  const items = prompts.map((p, i) => {
    const start = p.time || 0;
    const end = p.endTime ?? prompts[i + 1]?.time ?? Infinity;
    const matched = start > 0 ? sortedEvs.filter((e) => e.time >= start && e.time < end) : [];
    matchedEvents += matched.length;
    const stats = sumEvents(matched);
    return {
      index: i + 1,
      time: p.time,
      text: p.text,
      ...(p.images?.length ? { images: p.images } : {}),
      calls: matched.length,
      ...stats,
      costShare: sessionStats.cost ? (stats.cost / sessionStats.cost) * 100 : 0,
      tokenShare: sessionStats.total ? (stats.total / sessionStats.total) * 100 : 0
    };
  });

  return {
    items,
    matchedEvents,
    totalEvents: sortedEvs.length,
    sessionCost: sessionStats.cost
  };
}

function intensityLevel(value, maxVal) {
  if (!value || !maxVal) return 0;
  // Square-root scale keeps normal coding days readable even with one huge spike day.
  const ratio = Math.sqrt(value / maxVal);
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.78) return 3;
  return 4;
}

export function computeHeatmaps(events, now = Date.now(), weeks = 16) {
  // Calendar grid ending on the current week's Sunday (or today's week)
  const today = new Date(startOfLocalDay(now));
  const todayWd = (today.getDay() + 6) % 7;
  const endMonday = new Date(today);
  endMonday.setDate(today.getDate() - todayWd);
  const startDate = new Date(endMonday);
  startDate.setDate(endMonday.getDate() - (weeks - 1) * 7);
  const startKey = `${startDate.getFullYear()}-${pad2(startDate.getMonth() + 1)}-${pad2(startDate.getDate())}`;
  const todayKey = localDateKey(now);

  const dayBuckets = new Map();
  const matrixBuckets = Array.from({ length: 7 }, (_row, wd) =>
    Array.from({ length: 24 }, (_col, hr) => ({
      weekday: wd,
      hour: hr,
      events: []
    }))
  );

  for (const e of events) {
    const key = localDateKey(e.time);
    if (key < startKey || key > todayKey) continue;
    if (!dayBuckets.has(key)) dayBuckets.set(key, []);
    dayBuckets.get(key).push(e);

    const d = new Date(e.time);
    const wd = (d.getDay() + 6) % 7; // Mon=0 .. Sun=6
    matrixBuckets[wd][d.getHours()].events.push(e);
  }

  const calCells = [];
  let maxDay = 0;
  const totalDays = weeks * 7;

  for (let i = 0; i < totalDays; i++) {
    const d = new Date(startDate);
    d.setDate(startDate.getDate() + i);
    const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const evs = dayBuckets.get(key) || [];
    const stats = sumEvents(evs);
    if (stats.total > maxDay) maxDay = stats.total;
    calCells.push({
      date: key,
      weekday: i % 7,
      week: Math.floor(i / 7),
      month: d.getMonth(),
      dayOfMonth: d.getDate(),
      future: key > todayKey,
      stats
    });
  }

  let activeDays = 0,
    longestStreak = 0,
    runStreak = 0,
    peakDay = null;
  for (const c of calCells) {
    c.level = c.future ? -1 : intensityLevel(c.stats.total, maxDay);
    if (!c.future && c.stats.total > 0) {
      activeDays++;
      runStreak++;
      if (runStreak > longestStreak) longestStreak = runStreak;
      if (!peakDay || c.stats.total > peakDay.stats.total) peakDay = c;
    } else if (!c.future) {
      runStreak = 0;
    }
  }

  let maxCell = 0;
  let peakSlot = null;
  const matrix = matrixBuckets.map((row) =>
    row.map((cell) => {
      const stats = sumEvents(cell.events);
      if (stats.total > maxCell) {
        maxCell = stats.total;
        peakSlot = { weekday: cell.weekday, hour: cell.hour, stats };
      }
      return { weekday: cell.weekday, hour: cell.hour, stats };
    })
  );
  for (const row of matrix) {
    for (const cell of row) cell.level = intensityLevel(cell.stats.total, maxCell);
  }

  return {
    weeks,
    calendar: calCells,
    matrix,
    activeDays,
    longestStreak,
    peakDay,
    peakSlot,
    maxDay,
    maxCell
  };
}

export function sessionDrawerSignature(session, xrayMode) {
  if (!session) return '';
  const evs = session.events || [];
  const last = evs[evs.length - 1];
  return [
    session.id ?? '',
    evs.length,
    last?.time ?? '',
    last?.input ?? '',
    last?.cached ?? '',
    last?.output ?? '',
    last?.reasoning ?? '',
    last?.model ?? '',
    session.turns ?? '',
    session.title ?? '',
    session.branch ?? '',
    session.strategy ?? '',
    session.project ?? '',
    xrayMode ?? ''
  ].join('|');
}

export function computeSessionXray(session) {
  const reportsCache = providerReportsCache(session.provider);
  const evs = (session.events || [])
    .map((e) => tagCacheSupport(e, reportsCache))
    .toSorted((a, b) => a.time - b.time);
  const firstTime = evs[0]?.time || session.started || 0;
  const lastTime = evs.at(-1)?.time || firstTime;
  const stats = sumEvents(evs);
  const turns = session.turns || evs.length;

  let cumTotal = 0;
  let peakInput = { value: 0, index: -1, model: 'unknown' };
  let peakTotal = { value: 0, index: -1, model: 'unknown' };
  const switches = [];
  const byModelMap = new Map();

  const points = evs.map((e, i) => {
    const input = e.input || 0;
    const cached = Math.min(input, e.cached || 0);
    const uncached = Math.max(0, input - cached);
    const output = e.output || 0;
    const reasoning = Math.min(output, e.reasoning || 0);
    const visibleOutput = Math.max(0, output - reasoning);
    const total = input + output;
    cumTotal += total;
    const { cost, saved } = eventCost(e);
    const switched = i > 0 && evs[i - 1].model !== e.model;
    if (switched)
      switches.push({
        index: i,
        from: evs[i - 1].model,
        to: e.model,
        time: e.time
      });
    if (input > peakInput.value) peakInput = { value: input, index: i, model: e.model };
    if (total > peakTotal.value) peakTotal = { value: total, index: i, model: e.model };

    const m = e.model || 'unknown';
    if (!byModelMap.has(m)) byModelMap.set(m, []);
    byModelMap.get(m).push(e);

    return {
      index: i + 1,
      time: e.time,
      offsetMs: Math.max(0, e.time - firstTime),
      model: m,
      switched,
      input,
      cached,
      uncached,
      output,
      visibleOutput,
      reasoning,
      total,
      cumTotal,
      cacheRate: (e.cacheReported !== false || cached > 0) && input ? (cached / input) * 100 : null,
      cost,
      credits: Number.isFinite(e.credits) && e.credits >= 0 ? e.credits : null,
      cacheSaved: saved
    };
  });

  const byModel = [...byModelMap.entries()]
    .map(([model, list]) => ({ model, ...sumEvents(list) }))
    .toSorted((a, b) => b.total - a.total);

  return {
    id: session.id,
    provider: session.provider || 'codex',
    project: session.project,
    projectName: projectName(session.project),
    started: session.started || firstTime,
    lastTime,
    durationMs: Math.max(0, lastTime - firstTime),
    turns,
    avgPerTurn: turns ? stats.total / turns : 0,
    stats,
    points,
    switches,
    peakInput,
    peakTotal,
    byModel
  };
}

export function downsample(values, maxPts = 24) {
  if (values.length <= maxPts) return values;
  const out = [];
  const step = values.length / maxPts;
  for (let i = 0; i < maxPts; i++) {
    const a = Math.floor(i * step);
    const b = Math.max(a + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = a; j < b; j++) sum += values[j];
    out.push(sum / (b - a));
  }
  return out;
}

export function computeRecentFeed(sessions, limit = 12) {
  const flat = [];
  for (const s of sessions) {
    const prov = s.provider || 'codex';
    const reportsCache = providerReportsCache(prov);
    const pname = projectName(s.project);
    const list = s.visible || s.events || [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const input = e.input || 0;
      const cached = Math.min(input, e.cached || 0);
      const output = e.output || 0;
      const total = input + output;
      if (!total) continue;
      const { cost } = eventCost(e);
      flat.push({
        eventKey: `${s.id}:${e.time}:${total}:${i}`,
        sessionId: s.id,
        provider: prov,
        project: s.project,
        projectName: pname,
        model: e.model || 'unknown',
        time: e.time,
        input,
        cached,
        output,
        reasoning: Math.min(output, e.reasoning || 0),
        total,
        cacheRate: (reportsCache || cached > 0) && input ? (cached / input) * 100 : null,
        cost
      });
    }
  }
  flat.sort((a, b) => b.time - a.time);
  return flat.slice(0, limit);
}

const SEVERITY_RANK = { action: 0, warn: 1, win: 2, info: 3 };

export function computeInsights(selection, kpis, breakdowns, filters = {}) {
  const sessions = selection.sessions || [];
  if (!sessions.length) return [];

  const insights = [];
  const xrays = sessions.map((s) => ({
    session: s,
    xray: computeSessionXray({ ...s, events: s.visible || s.events || [] })
  }));

  // Detect which providers actually emit cache/reasoning telemetry in this visible slice.
  const cacheCapableProvs = new Set();
  const reasoningCapableProvs = new Set();
  const visibleProvs = new Map();
  const visibleProjs = new Map();
  let visibleTotal = 0;

  for (const { session, xray } of xrays) {
    const prov = session.provider || 'codex';
    const tot = xray.stats.total;
    visibleTotal += tot;
    if (xray.stats.cached > 0) cacheCapableProvs.add(prov);
    if (xray.stats.reasoning > 0) reasoningCapableProvs.add(prov);

    const pv = visibleProvs.get(prov) || { total: 0, cached: 0 };
    pv.total += tot;
    pv.cached += xray.stats.cached;
    visibleProvs.set(prov, pv);

    const pj = visibleProjs.get(session.project) || {
      key: session.project,
      label: projectName(session.project),
      total: 0,
      sessions: 0
    };
    pj.total += tot;
    pj.sessions += 1;
    visibleProjs.set(session.project, pj);
  }

  // 1. Context snowball: sessions with very large peak single-turn prompts.
  const bloated = xrays.filter((x) => x.xray.peakInput.value >= 180000);
  if (bloated.length) {
    const worst = bloated.reduce((a, b) =>
      b.xray.peakInput.value > a.xray.peakInput.value ? b : a
    );
    insights.push({
      id: 'context-bloat',
      severity: 'action',
      tag: 'Context bloat',
      title: `${bloated.length} session${bloated.length > 1 ? 's' : ''} exceeded 180K peak prompt`,
      detail: `Max single turn hit ${Math.round(worst.xray.peakInput.value / 1000)}K tokens in ${worst.xray.projectName}. Compact or start a fresh thread around ~150K tokens once a subtask wraps.`,
      metric: `${Math.round(worst.xray.peakInput.value / 1000)}K peak`,
      action: {
        type: 'xray',
        sessionId: worst.session.id,
        label: 'X-Ray peak session →'
      }
    });
  }

  // 2. Heavy cold-start overhead on Event #1.
  const firstInputs = xrays
    .map((x) => ({
      session: x.session,
      xray: x.xray,
      firstIn: x.xray.points[0]?.input || 0
    }))
    .filter((x) => x.firstIn > 0);
  const medFirstIn = median(firstInputs.map((x) => x.firstIn)) || 0;
  if (medFirstIn >= 60000) {
    const heaviestStart = firstInputs.reduce((a, b) => (b.firstIn > a.firstIn ? b : a));
    insights.push({
      id: 'startup-overhead',
      severity: 'action',
      tag: 'Startup payload',
      title: `New sessions start heavy (~${Math.round(medFirstIn / 1000)}K median turn #1)`,
      detail: `High turn-1 input usually comes from large AGENTS.md/CLAUDE.md rules, idle MCP tool schemas, or auto-attached files. Trim always-on context to cut every turn's baseline.`,
      metric: `${Math.round(medFirstIn / 1000)}K / start`,
      action: {
        type: 'xray',
        sessionId: heaviestStart.session.id,
        label: 'Inspect heaviest start →'
      }
    });
  }

  // 3. Mid-session model switches (busts prompt cache).
  const switchSessions = xrays.filter((x) => x.xray.switches.length >= 2);
  if (switchSessions.length) {
    const totalSwitches = switchSessions.reduce((n, x) => n + x.xray.switches.length, 0);
    const worstSw = switchSessions.reduce((a, b) =>
      b.xray.switches.length > a.xray.switches.length ? b : a
    );
    insights.push({
      id: 'model-switches',
      severity: 'warn',
      tag: 'Cache churn',
      title: `${totalSwitches} mid-session model switches across ${switchSessions.length} sessions`,
      detail: `Switching models mid-thread drops warm prompt cache and forces fresh input billing. Keep one model per task or open a fresh session when switching.`,
      metric: `${worstSw.xray.switches.length} max switches`,
      action: {
        type: 'xray',
        sessionId: worstSw.session.id,
        label: 'X-Ray top churn →'
      }
    });
  }

  // 4. Low cache hit model (strictly scoped to providers that actually report cache metrics).
  if (cacheCapableProvs.size) {
    const capEvents = [];
    const byModel = new Map();
    for (const { session } of xrays) {
      if (!cacheCapableProvs.has(session.provider || 'codex')) continue;
      for (const e of session.visible || []) {
        capEvents.push(e);
        const m = e.model || 'unknown';
        if (!byModel.has(m)) byModel.set(m, []);
        byModel.get(m).push(e);
      }
    }
    const overallCap = sumEvents(capEvents);
    let worstModel = null;
    for (const [model, evs] of byModel) {
      const st = sumEvents(evs);
      const share = overallCap.total ? (st.total / overallCap.total) * 100 : 0;
      if (
        share >= 5 &&
        st.cacheRate !== null &&
        overallCap.cacheRate !== null &&
        st.cacheRate < 75 &&
        st.cacheRate < overallCap.cacheRate - 12
      ) {
        if (!worstModel || st.uncached > worstModel.st.uncached) worstModel = { model, st, share };
      }
    }
    if (worstModel) {
      insights.push({
        id: 'cache-gap',
        severity: 'warn',
        tag: 'Cache gap',
        title: `${worstModel.model} cache hit is ${worstModel.st.cacheRate.toFixed(1)}% (vs ${overallCap.cacheRate.toFixed(1)}% avg)`,
        detail: `Low cache reuse multiplies effective input cost up to 10×. Avoid 1-turn cold prompts or >5m idle gaps on this model, or route quick lookups to a lighter tier.`,
        metric: `${worstModel.st.cacheRate.toFixed(0)}% hit`,
        action:
          filters.model === worstModel.model
            ? null
            : {
                type: 'filter',
                key: 'model',
                value: worstModel.model,
                label: `Filter ${worstModel.model} →`
              }
      });
    }

    // Positive reinforcement when cache discipline is strong.
    if (overallCap.cacheRate >= 85 && overallCap.cacheSaved >= 5) {
      const capLabel = [...cacheCapableProvs].join('/');
      insights.push({
        id: 'cache-win',
        severity: 'win',
        tag: 'Cache win',
        title: `Prompt caching saved ~$${Math.round(overallCap.cacheSaved).toLocaleString()} (${overallCap.cacheRate.toFixed(1)}% hit on ${capLabel})`,
        detail: `Strong cache reuse on active threads cuts effective input spend by ~8–9×. Keep follow-up prompts inside the same session window when working on one feature.`,
        metric: `${overallCap.cacheRate.toFixed(1)}% hit`,
        action:
          cacheCapableProvs.size === 1 && filters.provider !== capLabel
            ? {
                type: 'filter',
                key: 'provider',
                value: capLabel,
                label: `Filter ${capLabel} →`
              }
            : null
      });
    }
  }

  // 5. High reasoning output overhead (only on reasoning-reporting providers).
  if (reasoningCapableProvs.size) {
    const byModel = new Map();
    let totalOut = 0;
    for (const { session } of xrays) {
      if (!reasoningCapableProvs.has(session.provider || 'codex')) continue;
      for (const e of session.visible || []) {
        totalOut += e.output || 0;
        const m = e.model || 'unknown';
        if (!byModel.has(m)) byModel.set(m, []);
        byModel.get(m).push(e);
      }
    }
    let topReasoner = null;
    for (const [model, evs] of byModel) {
      const st = sumEvents(evs);
      const outShare = totalOut ? (st.output / totalOut) * 100 : 0;
      if (outShare >= 12 && st.reasoningRate >= 55) {
        if (!topReasoner || st.reasoning > topReasoner.st.reasoning) topReasoner = { model, st };
      }
    }
    if (topReasoner) {
      insights.push({
        id: 'reasoning-tax',
        severity: 'warn',
        tag: 'Reasoning tax',
        title: `${topReasoner.model} spends ${topReasoner.st.reasoningRate.toFixed(0)}% of output on reasoning`,
        detail: `Hidden thinking tokens bill at full output rates. Dial down reasoning effort for simple edits or lookups and keep high effort for debugging & architecture.`,
        metric: `${topReasoner.st.reasoningRate.toFixed(0)}% thinking`,
        action:
          filters.model === topReasoner.model
            ? null
            : {
                type: 'filter',
                key: 'model',
                value: topReasoner.model,
                label: `Filter ${topReasoner.model} →`
              }
      });
    }
  }

  // 6. Pareto repo focus (only when viewing multiple projects).
  const sortedProjs = [...visibleProjs.values()].toSorted((a, b) => b.total - a.total);
  const topProj = sortedProjs[0];
  const topProjShare = topProj && visibleTotal ? (topProj.total / visibleTotal) * 100 : 0;
  if (topProj && sortedProjs.length >= 2 && topProjShare >= 50 && !filters.project) {
    insights.push({
      id: 'pareto-project',
      severity: 'info',
      tag: 'Top leverage',
      title: `${topProj.label} accounts for ${topProjShare.toFixed(1)}% of all tokens`,
      detail: `Most spend concentrates in one repo (${topProj.sessions} sessions). Optimizing instructions, ignore files, or running a Baseline vs Brief/Caveman test here pays off fastest.`,
      metric: `${topProjShare.toFixed(0)}% share`,
      action: {
        type: 'filter',
        key: 'project',
        value: topProj.key,
        label: `Focus ${topProj.label} →`
      }
    });
  }

  // 7. Data caveat: Cursor local state is a context-window snapshot, not billed turns.
  const cursorProv = visibleProvs.get('cursor');
  if (cursorProv && cursorProv.total > 0) {
    const share = visibleTotal ? (cursorProv.total / visibleTotal) * 100 : 0;
    insights.push({
      id: 'cursor-telemetry-caveat',
      severity: 'info',
      tag: 'Data caveat',
      title: 'Cursor rows are the latest context window',
      detail:
        'Each Cursor chat contributes one number: contextTokensUsed at last update. That is the current prompt size, not the sum of billed turns, and it omits output and cache tokens.',
      metric: `${share.toFixed(0)}% of vol.`,
      action: null
    });
  }

  // 8. Data caveat: VS Code copilot-chat lacks cache & reasoning telemetry (only when visible).
  const chatProv = visibleProvs.get('copilot-chat');
  if (chatProv && chatProv.total > 0 && chatProv.cached === 0) {
    const share = visibleTotal ? (chatProv.total / visibleTotal) * 100 : 0;
    insights.push({
      id: 'chat-telemetry-caveat',
      severity: 'info',
      tag: 'Data caveat',
      title: `copilot-chat logs omit cache & reasoning counts`,
      detail: `VS Code Chat logs report prompt/output totals without cacheReadTokens, which inflates its est. API cost. Filter to copilot CLI/SDK for true cache & reasoning ratios.`,
      metric: `${share.toFixed(0)}% of vol.`,
      action: visibleProvs.has('copilot')
        ? {
            type: 'filter',
            key: 'provider',
            value: 'copilot',
            label: 'Filter copilot →'
          }
        : null
    });
  }

  // 9. Prompt user to tag a controlled experiment when none exist.
  const hasExperiment = sessions.some(
    (s) => s.task && s.strategy && ['pass', 'fail'].includes(s.outcome)
  );
  if (!hasExperiment && sessions.length >= 5) {
    insights.push({
      id: 'tag-experiment',
      severity: 'info',
      tag: 'Prove gains',
      title: `No controlled A/B baselines tagged yet`,
      detail: `Overview metrics are observational. Tag a Baseline vs optimized run with the same Task ID and pass/fail test outcome to measure real tokens per successful task.`,
      metric: '0 benchmarks',
      action: { type: 'tab', tab: 'sessions', label: 'Label in Sessions →' }
    });
  }

  insights.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
  return insights;
}

const COMPLETED_RUN_STATUSES = new Set(['done', 'failed', 'timeout']);

function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function ratioDelta(val, base) {
  if (!Number.isFinite(val) || !Number.isFinite(base) || base <= 0) return null;
  return (val / base - 1) * 100;
}

export function extractDiffFiles(patch) {
  const files = [];
  const seen = new Set();
  for (const line of String(patch ?? '').split(/\r?\n/)) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m && !seen.has(m[2])) {
      seen.add(m[2]);
      files.push(m[2]);
    }
  }
  return files;
}

export function computeFileOverlapPct(candidateFiles, referenceFiles) {
  const a = new Set((candidateFiles || []).filter(Boolean));
  const b = new Set((referenceFiles || []).filter(Boolean));
  if (!a.size && !b.size) return 100;
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const f of a) if (b.has(f)) inter++;
  const union = a.size + b.size - inter;
  return union > 0 ? Math.round((inter / union) * 1000) / 10 : 0;
}

export function runPassed(run, experiment = null) {
  if (!run || run.status !== 'done') return false;
  const hasVerify = Boolean(String(experiment?.verify_cmd ?? experiment?.verifyCmd ?? '').trim());
  if (run.is_reference) {
    if (run.verify_exit_code == null) return true;
    return run.verify_exit_code === 0;
  }
  if (hasVerify) return run.verify_exit_code === 0;
  return run.verify_exit_code == null || run.verify_exit_code === 0;
}

export function patchIssue(run, limit, patch = run.diff_patch) {
  const label = run.variant_label ? `${run.variant_label} (${run.id})` : run.id;
  if (run.patch_truncated || run.diff_patch?.endsWith('\n…[truncated]'))
    return `${label}: stored patch is truncated`;
  if (run.diff_files > 0 && !(run.diff_patch ?? run.has_diff))
    return `${label}: missing patch for ${run.diff_files} changed files`;
  if (limit && patch && new TextEncoder().encode(patch).length > limit)
    return `${label}: patch exceeds ${limit / 1024} KiB judge limit`;
  return '';
}

export function assessArenaEligibility(runs, experiment = null) {
  const latestByVariant = new Map();
  for (const r of runs || []) {
    if (['done', 'failed', 'timeout'].includes(r.status)) {
      latestByVariant.set(r.variant_id, r);
    }
  }
  const contestants = [...latestByVariant.values()];
  const passing = contestants.filter((r) => runPassed(r, experiment));
  const failed = contestants.filter((r) => !runPassed(r, experiment));
  const hasReference = contestants.some((r) => Boolean(r.is_reference));
  const passingReference = passing.some((r) => Boolean(r.is_reference));
  const passingCandidates = passing.filter((r) => !r.is_reference);
  const failedCandidates = failed.filter((r) => !r.is_reference);
  const issues = passing.map((run) => patchIssue(run)).filter(Boolean);
  const canComparePassing = passing.length >= 2 && !issues.length;
  const allPassed = failed.length === 0 && passing.length >= 2;
  const canComparePartial = failed.length > 0 && canComparePassing;

  let skipReason = '';
  if (issues.length) {
    skipReason = `Cannot judge incomplete patches: ${issues.join('; ')}`;
  } else if (!canComparePassing) {
    if (hasReference && !passingReference) {
      skipReason = 'Original PR failed verification; need at least 2 passing runs to compare.';
    } else if (passingReference && passingCandidates.length === 0 && failedCandidates.length > 0) {
      skipReason = 'All candidate runs failed; nothing to compare against Original PR.';
    } else if (failed.length > 0) {
      skipReason = `Only ${passing.length} passing run (${failed.length} failed); need at least 2 passing runs to compare.`;
    } else {
      skipReason = 'Need at least 2 passing runs to compare.';
    }
  } else if (canComparePartial) {
    const failedNames = failed.map((r) => r.variant_label).join(', ');
    const passDesc = passingReference
      ? `${passingCandidates.length} passing run${passingCandidates.length === 1 ? '' : 's'} vs Original PR`
      : `${passing.length} passing runs`;
    skipReason = `${failed.length} run${failed.length === 1 ? '' : 's'} failed (${failedNames}). You can still compare ${passDesc}.`;
  }

  return {
    contestants,
    passing,
    failed,
    hasReference,
    passingReference,
    passingCandidates,
    failedCandidates,
    canComparePassing,
    allPassed,
    canComparePartial,
    skipReason
  };
}

export function calcTokPerSec(outputTokens, durationMs) {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return outputTokens / (durationMs / 1000);
}

const READ_TOOL_RE = /^(?:view|read|read_file|cat|open_file)$/i;
const SEARCH_TOOL_RE = /^(?:grep|glob|find|search|ripgrep|rg|list_dir|ls)$/i;
const EDIT_TOOL_RE =
  /^(?:edit|create|write|write_file|apply_patch|file_change|multi_edit|str_replace)$/i;
const SHELL_TOOL_RE = /^(?:bash|shell|sh|powershell|terminal|exec|run_command|command_execution)$/i;
const SKILL_TOOL_RE = /^skill$/i;
const SKILL_MD_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i;

function normalizeToolKey(tool) {
  return String(tool || '')
    .trim()
    .toLowerCase();
}

function inferSkillFromEvent(ev) {
  if (ev?.skillName) return String(ev.skillName).trim();
  const tool = normalizeToolKey(ev?.tool);
  if (SKILL_TOOL_RE.test(tool)) {
    const det = String(ev?.detail || '');
    const m = /"skill"\s*:\s*"([^"]+)"/.exec(det);
    if (m) return m[1].trim();
    const s = String(ev?.summary || '').trim();
    const sm = /^(?:skill=)?([A-Za-z0-9._:/-]+)$/.exec(s);
    if (sm && sm[1].toLowerCase() !== 'skill') return sm[1];
  }
  const paths = Array.isArray(ev?.filePaths) ? ev.filePaths : [];
  for (const p of paths) {
    const pm = SKILL_MD_PATH_RE.exec(String(p).replace(/\\/g, '/'));
    if (pm) return pm[1];
  }
  return '';
}

function inferMcpFromEvent(ev, expectedMcpServers = []) {
  if (ev?.mcpServer) return String(ev.mcpServer).trim();
  const rawTool = String(ev?.tool || '').trim();
  if (!rawTool) return '';
  const claudeMcp = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(rawTool);
  if (claudeMcp) return claudeMcp[1];
  const lowerTool = rawTool.toLowerCase();
  for (const srv of expectedMcpServers) {
    const clean = String(srv || '')
      .trim()
      .toLowerCase();
    if (!clean) continue;
    const alt = clean.replace(/[^a-z0-9_-]/g, '_');
    if (
      lowerTool.startsWith(`${clean}-`) ||
      lowerTool.startsWith(`${clean}_`) ||
      lowerTool.startsWith(`${alt}-`) ||
      lowerTool.startsWith(`${alt}_`) ||
      lowerTool === clean
    ) {
      return srv;
    }
  }
  return '';
}

function categorizeTool(tool, skillName, mcpServer) {
  if (skillName || SKILL_TOOL_RE.test(tool)) return 'skill';
  if (mcpServer) return 'mcp';
  if (EDIT_TOOL_RE.test(tool)) return 'edit';
  if (READ_TOOL_RE.test(tool)) return 'read';
  if (SEARCH_TOOL_RE.test(tool)) return 'search';
  if (SHELL_TOOL_RE.test(tool)) return 'shell';
  return 'other';
}

export function analyzeRunTrace(trace = [], variantConfig = {}) {
  const events = Array.isArray(trace) ? trace : [];
  const expectedSkills =
    variantConfig?.skills?.mode === 'select' && Array.isArray(variantConfig.skills.enable)
      ? [...new Set(variantConfig.skills.enable.map((s) => String(s || '').trim()).filter(Boolean))]
      : [];
  const expectedMcps =
    variantConfig?.mcp === 'select' && Array.isArray(variantConfig.mcpServers)
      ? [...new Set(variantConfig.mcpServers.map((s) => String(s || '').trim()).filter(Boolean))]
      : [];

  const categories = { read: 0, search: 0, edit: 0, shell: 0, skill: 0, mcp: 0, other: 0 };
  const invokedSkills = {};
  const invokedMcpServers = {};
  const seenCalls = new Set();

  let totalCalls = 0;
  let errorCount = 0;
  let duplicateCalls = 0;
  let firstEditMs = null;
  let prevAgentEndMs = null;
  let maxTurnGapMs = null;
  let stallCount = 0;
  let graphifyCalls = 0;

  for (const ev of events) {
    if (!ev) continue;
    if (ev.kind === 'phase') {
      if (ev.tool === 'agent' && Number.isFinite(ev.elapsedMs)) {
        prevAgentEndMs = Math.max(0, Math.round(ev.elapsedMs));
      }
      continue;
    }
    if (Number.isFinite(ev.elapsedMs)) {
      const startMs = Math.max(0, Math.round(ev.elapsedMs));
      if (prevAgentEndMs !== null) {
        const gap = Math.max(0, startMs - prevAgentEndMs);
        if (maxTurnGapMs === null || gap > maxTurnGapMs) maxTurnGapMs = gap;
        if (gap >= 120_000) stallCount++;
      }
      const durMs =
        Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? Math.round(ev.durationMs) : 0;
      prevAgentEndMs = Math.max(prevAgentEndMs ?? 0, startMs + durMs);
    }
    if (ev.kind !== 'tool_call') continue;
    totalCalls++;
    if (ev.status === 'error') errorCount++;

    const tool = String(ev.tool || '').trim();
    const skillName = inferSkillFromEvent(ev);
    const mcpServer = inferMcpFromEvent(ev, expectedMcps);
    const cat = categorizeTool(tool, skillName, mcpServer);
    categories[cat] = (categories[cat] || 0) + 1;

    if (
      (cat === 'shell' && /\bgraphify\b/i.test(`${ev.summary || ''} ${ev.detail || ''}`)) ||
      (cat === 'read' &&
        (/graphify-out\//i.test(String(ev.summary || '')) ||
          (Array.isArray(ev.filePaths) &&
            ev.filePaths.some((p) => /graphify-out\//i.test(String(p))))))
    ) {
      graphifyCalls++;
    }

    if (skillName) {
      invokedSkills[skillName] = (invokedSkills[skillName] || 0) + 1;
    }
    if (mcpServer) {
      invokedMcpServers[mcpServer] = (invokedMcpServers[mcpServer] || 0) + 1;
    }

    if (firstEditMs === null && cat === 'edit' && Number.isFinite(ev.elapsedMs)) {
      firstEditMs = Math.max(0, Math.round(ev.elapsedMs));
    }

    const normSummary = String(ev.summary || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (tool && normSummary) {
      const sig = `${tool.toLowerCase()}::${normSummary}`;
      if (seenCalls.has(sig)) duplicateCalls++;
      else seenCalls.add(sig);
    }
  }

  const invokedSkillLower = new Map(
    Object.entries(invokedSkills).map(([k, v]) => [k.toLowerCase(), { name: k, count: v }])
  );
  const skillActivation = [];
  const addedSkillKeys = new Set();
  for (const name of expectedSkills) {
    const key = name.toLowerCase();
    addedSkillKeys.add(key);
    const hit = invokedSkillLower.get(key);
    const count = hit ? hit.count : 0;
    skillActivation.push({
      name,
      count,
      expected: true,
      status: count > 0 ? 'activated' : 'unused'
    });
  }
  for (const [name, count] of Object.entries(invokedSkills)) {
    if (addedSkillKeys.has(name.toLowerCase())) continue;
    skillActivation.push({ name, count, expected: false, status: 'activated' });
  }

  const invokedMcpLower = new Map(
    Object.entries(invokedMcpServers).map(([k, v]) => [k.toLowerCase(), { name: k, count: v }])
  );
  const mcpActivation = [];
  const addedMcpKeys = new Set();
  for (const name of expectedMcps) {
    const key = name.toLowerCase();
    addedMcpKeys.add(key);
    const hit = invokedMcpLower.get(key);
    const count = hit ? hit.count : 0;
    mcpActivation.push({ name, count, expected: true, status: count > 0 ? 'activated' : 'unused' });
  }
  for (const [name, count] of Object.entries(invokedMcpServers)) {
    if (addedMcpKeys.has(name.toLowerCase())) continue;
    mcpActivation.push({ name, count, expected: false, status: 'activated' });
  }

  return {
    totalCalls,
    errorCount,
    errorRatePct: totalCalls ? Math.round((errorCount / totalCalls) * 1000) / 10 : 0,
    duplicateCalls,
    firstEditMs,
    maxTurnGapMs,
    stallCount,
    graphifyCalls,
    categories,
    invokedSkills,
    invokedMcpServers,
    skillActivation,
    mcpActivation
  };
}

function parseTraceMetricsOf(run) {
  if (run?.trace_metrics && typeof run.trace_metrics === 'object') return run.trace_metrics;
  if (typeof run?.trace_metrics_json === 'string' && run.trace_metrics_json) {
    try {
      const parsed = JSON.parse(run.trace_metrics_json);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  if (Array.isArray(run?.trace) && run.trace.length) {
    return analyzeRunTrace(run.trace, run.config || {});
  }
  return null;
}

export function computeExperimentSummary(experiment, runs = []) {
  const configuredVariants = Array.isArray(experiment?.variants)
    ? experiment.variants
    : typeof experiment?.variants_json === 'string'
      ? JSON.parse(experiment.variants_json || '[]')
      : [];

  const order = new Map();
  for (let i = 0; i < configuredVariants.length; i++) {
    order.set(configuredVariants[i].id, i);
  }

  const byVariant = new Map();
  for (const v of configuredVariants) {
    byVariant.set(v.id, {
      variantId: v.id,
      label: v.label || v.id,
      isBaseline: Boolean(v.isBaseline),
      config: v,
      runs: []
    });
  }
  for (const r of runs) {
    const vid = r.variant_id || r.variantId;
    let bucket = byVariant.get(vid);
    if (!bucket) {
      const cfg =
        r.config && typeof r.config === 'object'
          ? r.config
          : typeof r.config_json === 'string'
            ? JSON.parse(r.config_json || '{}')
            : {};
      bucket = {
        variantId: vid,
        label: r.variant_label || cfg.label || vid,
        isBaseline: Boolean(r.is_baseline || cfg.isBaseline),
        config: cfg,
        runs: []
      };
      byVariant.set(vid, bucket);
    }
    bucket.runs.push(r);
  }

  const variants = [...byVariant.values()]
    .toSorted((a, b) => {
      const oa = a.runs.some((r) => r.is_reference) ? -1 : (order.get(a.variantId) ?? 9999);
      const ob = b.runs.some((r) => r.is_reference) ? -1 : (order.get(b.variantId) ?? 9999);
      return oa - ob;
    })
    .map((bucket) => {
      const sortedRuns = bucket.runs.toSorted(
        (a, b) => (a.repeat_index ?? 0) - (b.repeat_index ?? 0)
      );
      const completed = sortedRuns.filter((r) => COMPLETED_RUN_STATUSES.has(r.status));
      const passed = completed.filter((r) => runPassed(r, experiment));
      const durations = completed
        .map((r) => r.duration_ms)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const firstTokens = completed
        .map((r) => r.first_token_ms)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const totals = completed
        .map((r) => r.total_tokens)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const inputs = completed
        .map((r) => r.input_tokens)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const cacheds = completed
        .map((r) => r.cached_tokens)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const outputs = completed
        .map((r) => r.output_tokens)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const reasonings = completed
        .map((r) => r.reasoning_tokens)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const costs = completed
        .map((r) => r.est_cost_usd)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const creditsList = completed
        .map((r) => r.credits)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const turns = completed.map((r) => r.turns).filter((x) => Number.isFinite(x) && x >= 0);
      const toolCalls = completed
        .map((r) => r.tool_calls)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const tokPerSecs = completed
        .map((r) => calcTokPerSec(r.output_tokens, r.duration_ms))
        .filter((x) => x !== null);
      const diffFiles = completed
        .map((r) => r.diff_files)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const diffAdded = completed
        .map((r) => r.diff_added)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const diffDeleted = completed
        .map((r) => r.diff_deleted)
        .filter((x) => Number.isFinite(x) && x >= 0);

      const rtkParsed = completed
        .map((r) => {
          if (r.rtk_stats && typeof r.rtk_stats === 'object') return r.rtk_stats;
          if (typeof r.rtk_stats_json === 'string' && r.rtk_stats_json) {
            try {
              return JSON.parse(r.rtk_stats_json);
            } catch {
              return null;
            }
          }
          return null;
        })
        .filter(Boolean);
      const rtkSavedTokens = median(
        rtkParsed.map((x) => x.savedTokens).filter((n) => Number.isFinite(n) && n >= 0)
      );
      const rtkSavedPct = median(
        rtkParsed.map((x) => x.savingsPct).filter((n) => Number.isFinite(n) && n >= 0)
      );
      const rtkCommands = median(
        rtkParsed.map((x) => x.commands).filter((n) => Number.isFinite(n) && n >= 0)
      );

      const judgeScores = sortedRuns
        .map((r) => r.judge_score)
        .filter((x) => Number.isFinite(x) && x > 0);
      const humanScores = sortedRuns
        .map((r) => r.human_score)
        .filter((x) => Number.isFinite(x) && x > 0);
      const diffOverlaps = completed
        .map((r) => r.diff_overlap_pct)
        .filter((x) => Number.isFinite(x) && x >= 0);

      const traceMetricsList = completed.map(parseTraceMetricsOf).filter(Boolean);
      const toolErrors = traceMetricsList
        .map((m) => m.errorCount)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const dupCalls = traceMetricsList
        .map((m) => m.duplicateCalls)
        .filter((x) => Number.isFinite(x) && x >= 0);
      const firstEdits = traceMetricsList
        .map((m) => m.firstEditMs)
        .filter((x) => Number.isFinite(x) && x >= 0);

      const mergeActivation = (field) => {
        const byKey = new Map();
        for (const m of traceMetricsList) {
          for (const item of m[field] || []) {
            const key = String(item.name || '').toLowerCase();
            if (!key) continue;
            const prev = byKey.get(key) || {
              name: item.name,
              count: 0,
              expected: Boolean(item.expected)
            };
            prev.count += Number(item.count) || 0;
            prev.expected = prev.expected || Boolean(item.expected);
            byKey.set(key, prev);
          }
        }
        return [...byKey.values()].map((x) => ({
          ...x,
          status: x.count > 0 ? 'activated' : 'unused'
        }));
      };
      const skillActivation = mergeActivation('skillActivation');
      const mcpActivation = mergeActivation('mcpActivation');

      const totalTokensSum = totals.reduce((a, b) => a + b, 0);
      const totalCostSum = costs.reduce((a, b) => a + b, 0);
      const totalCreditsSum = creditsList.reduce((a, b) => a + b, 0);
      const inputSum = inputs.reduce((a, b) => a + b, 0);
      const cachedSum = cacheds.reduce((a, b) => a + b, 0);
      const medCostUsd = median(costs);
      const medCredits = median(creditsList);
      const avgJudge = mean(judgeScores);

      return {
        variantId: bucket.variantId,
        label: bucket.label,
        isBaseline: bucket.isBaseline,
        isReference: sortedRuns.some((r) => Boolean(r.is_reference)),
        config: bucket.config,
        totalRuns: sortedRuns.length,
        completedRuns: completed.length,
        passedRuns: passed.length,
        failedRuns: completed.length - passed.length,
        runningRuns: sortedRuns.filter((r) => r.status === 'running').length,
        passRate: completed.length ? (passed.length / completed.length) * 100 : null,
        medianDurationMs: median(durations),
        minDurationMs: durations.length ? Math.min(...durations) : null,
        maxDurationMs: durations.length ? Math.max(...durations) : null,
        medianFirstTokenMs: median(firstTokens),
        medianTurns: median(turns),
        medianToolCalls: median(toolCalls),
        medianTokPerSec: median(tokPerSecs),
        medianTokens: median(totals),
        minTokens: totals.length ? Math.min(...totals) : null,
        maxTokens: totals.length ? Math.max(...totals) : null,
        medianInput: median(inputs),
        medianCached: median(cacheds),
        medianOutput: median(outputs),
        medianReasoning: median(reasonings),
        cacheRate: inputSum ? (cachedSum / inputSum) * 100 : 0,
        tokensPerSuccess: passed.length ? totalTokensSum / passed.length : null,
        medianCostUsd: medCostUsd,
        costPerSuccess: passed.length && costs.length ? totalCostSum / passed.length : null,
        medianCredits: medCredits,
        creditsPerSuccess:
          passed.length && creditsList.length ? totalCreditsSum / passed.length : null,
        qualityPerDollar:
          avgJudge != null && medCostUsd != null && medCostUsd > 0
            ? Math.round((avgJudge / medCostUsd) * 10) / 10
            : null,
        rtkSavedTokens,
        rtkSavedPct,
        rtkCommands,
        medianDiffFiles: median(diffFiles),
        medianDiffAdded: median(diffAdded),
        medianDiffDeleted: median(diffDeleted),
        medianDiffOverlapPct: median(diffOverlaps),
        medianToolErrors: median(toolErrors),
        medianDuplicateCalls: median(dupCalls),
        medianFirstEditMs: median(firstEdits),
        skillActivation,
        mcpActivation,
        judgeScore: avgJudge,
        humanScore: mean(humanScores),
        runs: sortedRuns
      };
    });

  const baseline =
    variants.find((v) => v.isBaseline) ||
    variants.find((v) => v.label.toLowerCase() === 'baseline') ||
    variants[0] ||
    null;

  for (const v of variants) {
    const isRef = baseline && v.variantId === baseline.variantId;
    v.isEffectiveBaseline = Boolean(isRef);
    v.deltaDurationPct = isRef ? 0 : ratioDelta(v.medianDurationMs, baseline?.medianDurationMs);
    v.deltaTokPerSecPct = isRef ? 0 : ratioDelta(v.medianTokPerSec, baseline?.medianTokPerSec);
    v.deltaTokensPct = isRef ? 0 : ratioDelta(v.medianTokens, baseline?.medianTokens);
    v.deltaTokensPerSuccessPct = isRef
      ? 0
      : ratioDelta(v.tokensPerSuccess, baseline?.tokensPerSuccess);
    v.deltaCostPct = isRef ? 0 : ratioDelta(v.medianCostUsd, baseline?.medianCostUsd);
    v.deltaCreditsPct = isRef ? 0 : ratioDelta(v.medianCredits, baseline?.medianCredits);
    v.deltaToolCallsPct = isRef ? 0 : ratioDelta(v.medianToolCalls, baseline?.medianToolCalls);
    v.deltaToolErrors = isRef
      ? 0
      : v.medianToolErrors != null && baseline?.medianToolErrors != null
        ? v.medianToolErrors - baseline.medianToolErrors
        : null;
    v.deltaJudge = isRef
      ? 0
      : v.judgeScore != null && baseline?.judgeScore != null
        ? v.judgeScore - baseline.judgeScore
        : null;
    v.deltaHuman = isRef
      ? 0
      : v.humanScore != null && baseline?.humanScore != null
        ? v.humanScore - baseline.humanScore
        : null;
  }

  return {
    variants,
    baselineId: baseline?.variantId ?? null,
    totalRuns: runs.length,
    completedRuns: runs.filter((r) => COMPLETED_RUN_STATUSES.has(r.status)).length,
    passedRuns: runs.filter((r) => runPassed(r, experiment)).length,
    runningRuns: runs.filter((r) => r.status === 'running').length
  };
}

export function computeManualCohorts(sessions, { crossModel = false } = {}) {
  const eligible = sessions.filter(
    (s) => s.task && s.strategy && ['pass', 'fail'].includes(s.outcome)
  );
  const grouped = Map.groupBy(eligible, (s) =>
    crossModel ? JSON.stringify([s.task]) : JSON.stringify([s.task, modelOf(s)])
  );

  return [...grouped.values()].map((ss) => {
    const task = ss[0].task;
    const models = [...new Set(ss.map((s) => modelOf(s)))].toSorted();
    const projects = [...new Set(ss.map((s) => projectName(s.project)))];
    const stratGroups = Map.groupBy(ss, (s) =>
      crossModel ? `${s.strategy} · ${modelOf(s)}` : s.strategy
    );
    const stats = [...stratGroups].map(([name, rs]) => {
      const totals = rs.map((s) => sumEvents(s.events).total);
      const costs = rs.map((s) => sumEvents(s.events).cost);
      const creditsList = rs
        .map((s) => sumEvents(s.events).credits)
        .filter((x) => x !== null && Number.isFinite(x));
      const durations = rs
        .map((s) => {
          const times = (s.events || []).map((e) => e.time).filter(Number.isFinite);
          if (!times.length) return null;
          const start =
            Number.isFinite(s.started) && s.started > 0 ? s.started : Math.min(...times);
          return Math.max(0, Math.max(...times) - start);
        })
        .filter((d) => d !== null);
      const passed = rs.filter((s) => s.outcome === 'pass').length;
      return {
        name,
        strategy: rs[0].strategy,
        model: modelOf(rs[0]),
        n: rs.length,
        passed,
        med: median(totals),
        min: Math.min(...totals),
        max: Math.max(...totals),
        medCost: median(costs),
        medCredits: median(creditsList),
        medDurationMs: median(durations),
        per: passed ? totals.reduce((a, b) => a + b, 0) / passed : null
      };
    });
    const baseline =
      stats.find((x) => x.strategy.toLowerCase() === 'baseline') ||
      stats.find((x) => x.name.toLowerCase() === 'baseline') ||
      null;
    for (const x of stats) {
      x.deltaPct = baseline?.per && x.per !== null ? (x.per / baseline.per - 1) * 100 : null;
      x.deltaDurationPct = ratioDelta(x.medDurationMs, baseline?.medDurationMs);
    }
    return {
      task,
      modelLabel: crossModel
        ? `${models.length} model${models.length === 1 ? '' : 's'}`
        : models[0],
      models,
      projectLabel: projects.join(' · '),
      stats
    };
  });
}

export function modelsForAgent(agent, sessions = [], capabilities = null) {
  const ag = String(agent || 'copilot').toLowerCase();
  const fromCap = Array.isArray(capabilities?.[ag]?.models) ? capabilities[ag].models : [];
  const fromProvider = [];
  for (const s of sessions || []) {
    if ((s.provider || 'codex') !== ag) continue;
    for (const e of s.events || []) {
      if (e.model) fromProvider.push(e.model);
    }
  }
  if (fromCap.length) {
    return [...new Set(fromCap)];
  }
  if (fromProvider.length) {
    const sorted = [...new Set(fromProvider)].toSorted();
    return ag === 'copilot' && !sorted.includes('auto') ? ['auto', ...sorted] : sorted;
  }
  const all = [
    ...new Set(
      (sessions || []).flatMap((s) => (s.events || []).map((e) => e.model)).filter(Boolean)
    )
  ];
  if (ag === 'claude') {
    return [
      ...new Set(
        all
          .filter((m) => /^claude-(?:opus|sonnet|haiku)-/i.test(m) && !/thinking/i.test(m))
          .map((m) => m.replace(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)$/i, '$1-$2'))
      )
    ].toSorted();
  }
  if (ag === 'codex') {
    return all.filter((m) => /^(?:gpt-|o[134])/i.test(m)).toSorted();
  }
  return [];
}

export function buildVerifyScriptOptions(scripts = [], { changedFiles = [] } = {}) {
  const list = Array.isArray(scripts) ? scripts : [];
  if (!list.length) return [];
  const hasWorkspaces = list.some((s) => Boolean(s.workspacePath));
  const files = (changedFiles || []).map((f) => String(f ?? '').replace(/\\/g, '/'));
  const touchedWorkspaces = new Set();
  if (hasWorkspaces && files.length) {
    for (const s of list) {
      const wp = String(s.workspacePath || '');
      if (!wp) continue;
      if (files.some((f) => f === wp || f.startsWith(`${wp}/`))) {
        touchedWorkspaces.add(wp);
      }
    }
  }

  const ordered = touchedWorkspaces.size
    ? [
        ...list.filter((s) => touchedWorkspaces.has(s.workspacePath || '')),
        ...list.filter((s) => !touchedWorkspaces.has(s.workspacePath || ''))
      ]
    : list;

  return ordered.map((s) => {
    const runCmd = String(s.runCmd || '');
    const wp = String(s.workspacePath || '');
    const pkgName = String(s.packageName || '');
    const parts = [];
    if (s.isPlaywright) parts.push('PW');
    if (hasWorkspaces) {
      if (!wp) {
        parts.push('root');
      } else {
        const wsHint =
          pkgName && !runCmd.includes(pkgName)
            ? runCmd.includes(wp)
              ? pkgName
              : `${pkgName} (${wp})`
            : !runCmd.includes(wp)
              ? wp
              : '';
        if (touchedWorkspaces.has(wp)) {
          parts.push(wsHint ? `PR · ${wsHint}` : `PR · ${wp}`);
        } else if (wsHint) {
          parts.push(wsHint);
        }
      }
    }
    if (s.command) parts.push(String(s.command));
    return {
      value: runCmd,
      label: runCmd,
      sub: parts.join(' · ')
    };
  });
}

export function selectExperimentRange(
  orderedIds,
  { currentIds = [], anchorId = null, targetId, shiftKey = false, toggleKey = false } = {}
) {
  const list = Array.isArray(orderedIds) ? orderedIds : [];
  const current = new Set(currentIds || []);
  const targetIdx = list.indexOf(targetId);
  if (targetIdx === -1) return { selectedIds: current, anchorId };

  if (shiftKey) {
    const anchorIdx = anchorId ? list.indexOf(anchorId) : -1;
    const next = new Set(toggleKey ? current : []);
    if (anchorIdx === -1) {
      next.add(targetId);
      return { selectedIds: next, anchorId: targetId };
    }
    const lo = Math.min(anchorIdx, targetIdx);
    const hi = Math.max(anchorIdx, targetIdx);
    for (let i = lo; i <= hi; i++) next.add(list[i]);
    return { selectedIds: next, anchorId };
  }

  if (toggleKey) {
    const next = new Set(current);
    if (next.size === 0 && anchorId && anchorId !== targetId && list.includes(anchorId)) {
      next.add(anchorId);
    }
    if (next.has(targetId)) next.delete(targetId);
    else next.add(targetId);
    return { selectedIds: next, anchorId: targetId };
  }

  return { selectedIds: new Set(), anchorId: targetId };
}

export function rectsIntersect(a, b) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function runConfigOf(run, exp) {
  if (run?.config && typeof run.config === 'object') return run.config;
  if (typeof run?.config_json === 'string') {
    try {
      return JSON.parse(run.config_json || '{}');
    } catch {}
  }
  const variant = (exp?.variants || []).find((v) => v.id === (run?.variant_id || run?.variantId));
  return variant || {};
}

function highscoreSettingsTags(cfg) {
  const tags = [];
  if (cfg.effort && cfg.effort !== 'default') tags.push(`effort:${cfg.effort}`);
  if (cfg.rtk && cfg.rtk !== 'off') tags.push(`rtk:${cfg.rtk}`);
  if (cfg.graphify && cfg.graphify !== 'off') tags.push(`graphify:${cfg.graphify}`);
  if (cfg.instructions && cfg.instructions !== 'project') {
    tags.push(`instr:${cfg.instructions === 'working-tree' ? 'local' : cfg.instructions}`);
  }
  if (cfg.includePersonalInstructions) tags.push('instr:+personal');
  const sk = cfg.skills && typeof cfg.skills === 'object' ? cfg.skills : null;
  if (sk) {
    if (sk.mode === 'none') tags.push('skills:off');
    else if (sk.mode === 'select' && Array.isArray(sk.enable) && sk.enable.length) {
      tags.push(`skills:${sk.enable.toSorted().join(',')}`);
    } else if (sk.useWorkingTree) {
      tags.push('skills:local');
    }
  }
  if (cfg.mcp === 'default') tags.push('mcp:on');
  else if (cfg.mcp === 'select' && Array.isArray(cfg.mcpServers) && cfg.mcpServers.length) {
    tags.push(`mcp:${cfg.mcpServers.toSorted().join(',')}`);
  }
  return tags;
}

function highscoreBucketKey(cfg, groupBy) {
  const agent = String(cfg.agent || 'copilot')
    .trim()
    .toLowerCase();
  const rawModel = String(cfg.model ?? '').trim();
  const modelKey = rawModel ? rawModel.toLowerCase() : `default:${agent}`;
  const modelDisplay = rawModel || `default (${agent})`;
  if (groupBy === 'config') {
    const effort = String(cfg.effort || 'default').toLowerCase();
    const rtk = String(cfg.rtk || 'off').toLowerCase();
    const graphify = String(cfg.graphify || 'off').toLowerCase();
    const instructions = String(cfg.instructions || 'project').toLowerCase();
    const mcp = String(cfg.mcp || 'off').toLowerCase();
    const extra = [];
    if (graphify !== 'off') extra.push(`gr:${graphify}`);
    if (cfg.includePersonalInstructions) extra.push('pi:1');
    const sk = cfg.skills && typeof cfg.skills === 'object' ? cfg.skills : null;
    if (sk) {
      if (sk.mode && sk.mode !== 'default') extra.push(`sk:${sk.mode}`);
      if (sk.mode === 'select' && Array.isArray(sk.enable) && sk.enable.length) {
        extra.push(
          `ske:${sk.enable
            .map((s) => s.toLowerCase())
            .toSorted()
            .join(',')}`
        );
      }
      if (sk.mode === 'default' && Array.isArray(sk.disable) && sk.disable.length) {
        extra.push(
          `skd:${sk.disable
            .map((s) => s.toLowerCase())
            .toSorted()
            .join(',')}`
        );
      }
      if (sk.useWorkingTree) extra.push('skwt:1');
    }
    if (mcp === 'select' && Array.isArray(cfg.mcpServers) && cfg.mcpServers.length) {
      extra.push(
        `mcps:${cfg.mcpServers
          .map((s) => s.toLowerCase())
          .toSorted()
          .join(',')}`
      );
    }
    const suffix = extra.length ? `|${extra.join('|')}` : '';
    return {
      key: `${modelKey}|${agent}|${effort}|${rtk}|${instructions}|${mcp}${suffix}`,
      model: modelDisplay,
      hasExplicitModel: Boolean(rawModel),
      agent,
      config: {
        agent,
        model: rawModel,
        effort,
        rtk,
        graphify,
        instructions,
        includePersonalInstructions: Boolean(cfg.includePersonalInstructions),
        skills: sk || null,
        mcp,
        mcpServers: Array.isArray(cfg.mcpServers) ? cfg.mcpServers : []
      }
    };
  }
  return {
    key: modelKey,
    model: modelDisplay,
    hasExplicitModel: Boolean(rawModel),
    agent,
    config: null
  };
}

export function compareNullable(a, b, dir) {
  const aNil = a === null || a === undefined || !Number.isFinite(a);
  const bNil = b === null || b === undefined || !Number.isFinite(b);
  if (aNil && bNil) return 0;
  if (aNil) return 1;
  if (bNil) return -1;
  return (a - b) * dir;
}

export function computeExperimentHighscores(
  experiments = [],
  {
    project = '',
    mode = 'all',
    agent = '',
    groupBy = 'model',
    minRuns = 1,
    scoredOnly = false,
    query = '',
    sort = { key: 'score', dir: -1 }
  } = {}
) {
  const projectExps = filterExperimentsByProject(experiments, project);
  const modeFilter = mode === 'ab' || mode === 'replay' ? mode : 'all';
  const modeExps =
    modeFilter === 'all'
      ? projectExps
      : projectExps.filter((e) => (e?.mode || 'ab') === modeFilter);

  const agentFilter = String(agent || '')
    .trim()
    .toLowerCase();
  const availableAgentSet = new Set();
  const buckets = new Map();
  const countedExpIds = new Set();
  let totalRuns = 0;

  for (const exp of modeExps) {
    const runToBucketKey = new Map();
    for (const r of exp?.runs || []) {
      if (r?.is_reference) continue;
      if (!COMPLETED_RUN_STATUSES.has(r?.status)) continue;
      const cfg = runConfigOf(r, exp);
      const runAgent = String(cfg.agent || 'copilot')
        .trim()
        .toLowerCase();
      availableAgentSet.add(runAgent);
      if (agentFilter && runAgent !== agentFilter) continue;

      const info = highscoreBucketKey(cfg, groupBy);
      let b = buckets.get(info.key);
      if (!b) {
        b = {
          key: info.key,
          model: info.model,
          hasExplicitModel: info.hasExplicitModel,
          config: info.config,
          settingsTags: info.config ? highscoreSettingsTags(info.config) : [],
          agents: new Set(),
          expIds: new Set(),
          expNames: new Set(),
          runs: 0,
          passedRuns: 0,
          durations: [],
          totals: [],
          costs: [],
          credits: [],
          judgeScores: [],
          humanScores: [],
          arenaScores: [],
          arenaBattles: 0,
          arenaWins: 0
        };
        buckets.set(info.key, b);
      }

      b.agents.add(runAgent);
      b.expIds.add(exp.id);
      if (exp.name) b.expNames.add(exp.name);
      b.runs += 1;
      totalRuns += 1;
      countedExpIds.add(exp.id);
      if (runPassed(r, exp)) b.passedRuns += 1;
      if (Number.isFinite(r.duration_ms) && r.duration_ms >= 0) b.durations.push(r.duration_ms);
      if (Number.isFinite(r.total_tokens) && r.total_tokens >= 0) b.totals.push(r.total_tokens);
      if (Number.isFinite(r.est_cost_usd) && r.est_cost_usd >= 0) b.costs.push(r.est_cost_usd);
      if (Number.isFinite(r.credits) && r.credits >= 0) b.credits.push(r.credits);
      if (Number.isFinite(r.judge_score)) b.judgeScores.push(r.judge_score);
      if (Number.isFinite(r.human_score)) b.humanScores.push(r.human_score);
      if (r.id) runToBucketKey.set(r.id, info.key);
    }

    const arena = exp?.arena_result;
    const bmap = arena?.blindingMap;
    const verdict = arena?.verdict;
    if (bmap && verdict) {
      for (const [label, meta] of Object.entries(bmap)) {
        if (!meta || meta.isReference) continue;
        const bKey = meta.runId ? runToBucketKey.get(meta.runId) : null;
        if (!bKey) continue;
        const b = buckets.get(bKey);
        if (!b) continue;
        b.arenaBattles += 1;
        if (verdict.outcome !== 'no_passing_candidate' && verdict.winner === label) {
          b.arenaWins += 1;
        }
        const sc = verdict.scores?.[label];
        if (sc && !sc.disqualified && Number.isFinite(sc.overall)) {
          b.arenaScores.push(sc.overall);
        }
      }
    }
  }

  const rawEntries = [...buckets.values()].map((b) => {
    const passRate = b.runs > 0 ? (b.passedRuns / b.runs) * 100 : null;
    const arenaWinRate = b.arenaBattles > 0 ? (b.arenaWins / b.arenaBattles) * 100 : null;
    const avgArenaScore = mean(b.arenaScores);
    const avgJudgeScore = mean(b.judgeScores);
    const avgHumanScore = mean(b.humanScores);
    const allQuality = [...b.arenaScores, ...b.judgeScores, ...b.humanScores];
    const qualityScore = mean(allQuality);
    const sumTokens = b.totals.reduce((s, x) => s + x, 0);
    const sumCost = b.costs.reduce((s, x) => s + x, 0);
    const sumCredits = b.credits.reduce((s, x) => s + x, 0);
    const medianDurationMs = median(b.durations);
    const medianTokens = median(b.totals);
    const medianCostUsd = median(b.costs);
    const medianCredits = median(b.credits);
    const tokensPerSuccess = b.passedRuns > 0 && b.totals.length ? sumTokens / b.passedRuns : null;
    const costPerSuccess = b.passedRuns > 0 && b.costs.length ? sumCost / b.passedRuns : null;
    const creditsPerSuccess =
      b.passedRuns > 0 && b.credits.length ? sumCredits / b.passedRuns : null;
    const qualityPerDollar =
      qualityScore !== null && medianCostUsd !== null && medianCostUsd > 0
        ? qualityScore / medianCostUsd
        : null;

    return {
      key: b.key,
      model: b.model,
      hasExplicitModel: b.hasExplicitModel,
      config: b.config,
      settingsTags: b.settingsTags,
      agents: [...b.agents].toSorted(),
      experiments: b.expIds.size,
      expNames: [...b.expNames],
      runs: b.runs,
      passedRuns: b.passedRuns,
      passRate,
      arenaBattles: b.arenaBattles,
      arenaWins: b.arenaWins,
      arenaWinRate,
      avgArenaScore,
      avgJudgeScore,
      avgHumanScore,
      qualityScore,
      medianDurationMs,
      medianTokens,
      medianCostUsd,
      totalCostUsd: sumCost,
      medianCredits,
      totalCredits: b.credits.length ? sumCredits : null,
      tokensPerSuccess,
      costPerSuccess,
      creditsPerSuccess,
      qualityPerDollar,
      score: 0
    };
  });

  // Compute relative efficiency baseline across all entries in scope
  const posCosts = rawEntries
    .map((e) => e.costPerSuccess)
    .filter((x) => Number.isFinite(x) && x > 0);
  const posToks = rawEntries
    .map((e) => e.tokensPerSuccess)
    .filter((x) => Number.isFinite(x) && x > 0);
  const posDurs = rawEntries
    .map((e) => e.medianDurationMs)
    .filter((x) => Number.isFinite(x) && x > 0);
  const minCostPerSuccess = posCosts.length ? Math.min(...posCosts) : null;
  const minTokensPerSuccess = posToks.length ? Math.min(...posToks) : null;
  const minDurationMs = posDurs.length ? Math.min(...posDurs) : null;

  for (const e of rawEntries) {
    let weighted = 0;
    let totalWeight = 0;
    if (e.passRate !== null) {
      weighted += (e.passRate / 100) * 0.45;
      totalWeight += 0.45;
    }
    if (e.qualityScore !== null) {
      weighted += Math.min(1, Math.max(0, e.qualityScore / 5)) * 0.3;
      totalWeight += 0.3;
    }
    if (e.arenaWinRate !== null) {
      weighted += (e.arenaWinRate / 100) * 0.15;
      totalWeight += 0.15;
    }
    let eff = null;
    if (minCostPerSuccess !== null && e.costPerSuccess > 0) {
      eff = Math.min(1, minCostPerSuccess / e.costPerSuccess);
    } else if (minTokensPerSuccess !== null && e.tokensPerSuccess > 0) {
      eff = Math.min(1, minTokensPerSuccess / e.tokensPerSuccess);
    } else if (minDurationMs !== null && e.passedRuns > 0 && e.medianDurationMs > 0) {
      eff = Math.min(1, minDurationMs / e.medianDurationMs);
    } else if (e.runs > 0) {
      eff = 0;
    }
    if (eff !== null) {
      weighted += eff * 0.1;
      totalWeight += 0.1;
    }
    e.score = totalWeight > 0 ? Math.round((weighted / totalWeight) * 1000) / 10 : 0;
  }

  const minRunsNum = Math.max(1, Math.round(Number(minRuns) || 1));
  const terms = String(query || '')
    .trim()
    .toLowerCase()
    .split(/[\s,+]+/)
    .filter(Boolean);

  const filtered = rawEntries.filter((e) => {
    if (e.runs < minRunsNum) return false;
    if (scoredOnly && e.qualityScore === null && e.arenaBattles === 0) return false;
    if (terms.length) {
      const hay = [e.model, ...e.agents, ...e.settingsTags, ...e.expNames].join(' ').toLowerCase();
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const sortKey = sort?.key || 'score';
  const sortDir = sort?.dir === 1 ? 1 : -1;

  const sorted = filtered.toSorted((a, b) => {
    let cmp = 0;
    if (sortKey === 'model') cmp = a.model.localeCompare(b.model) * sortDir;
    else if (sortKey === 'passRate') cmp = compareNullable(a.passRate, b.passRate, sortDir);
    else if (sortKey === 'arenaWinRate') {
      cmp =
        compareNullable(a.arenaWinRate, b.arenaWinRate, sortDir) ||
        (a.arenaWins - b.arenaWins) * sortDir;
    } else if (sortKey === 'quality')
      cmp = compareNullable(a.qualityScore, b.qualityScore, sortDir);
    else if (sortKey === 'duration')
      cmp = compareNullable(a.medianDurationMs, b.medianDurationMs, sortDir);
    else if (sortKey === 'tokens') cmp = compareNullable(a.medianTokens, b.medianTokens, sortDir);
    else if (sortKey === 'tokensPerPass')
      cmp = compareNullable(a.tokensPerSuccess, b.tokensPerSuccess, sortDir);
    else if (sortKey === 'credits')
      cmp =
        compareNullable(a.creditsPerSuccess, b.creditsPerSuccess, sortDir) ||
        compareNullable(a.medianCredits, b.medianCredits, sortDir);
    else if (sortKey === 'cost') cmp = compareNullable(a.costPerSuccess, b.costPerSuccess, sortDir);
    else if (sortKey === 'runs') cmp = (a.runs - b.runs) * sortDir;
    else if (sortKey === 'experiments') cmp = (a.experiments - b.experiments) * sortDir;
    else cmp = (a.score - b.score) * sortDir;

    if (cmp !== 0) return cmp;
    return (
      b.score - a.score ||
      (b.passRate ?? -1) - (a.passRate ?? -1) ||
      b.runs - a.runs ||
      a.model.localeCompare(b.model)
    );
  });

  const byScoreDesc = [...filtered].toSorted(
    (a, b) => b.score - a.score || b.runs - a.runs || a.model.localeCompare(b.model)
  );
  const arenaEligible = filtered.filter((e) => e.arenaBattles > 0);
  arenaEligible.sort(
    (a, b) =>
      (b.arenaWinRate ?? -1) - (a.arenaWinRate ?? -1) ||
      b.arenaWins - a.arenaWins ||
      b.score - a.score
  );
  const qualityEligible = filtered.filter((e) => e.qualityScore !== null);
  qualityEligible.sort(
    (a, b) => (b.qualityScore ?? -1) - (a.qualityScore ?? -1) || b.runs - a.runs
  );
  const passingEntries = filtered.filter((e) => e.passedRuns > 0);
  const fastest =
    passingEntries
      .filter((e) => e.medianDurationMs !== null)
      .toSorted((a, b) => a.medianDurationMs - b.medianDurationMs)[0] || null;
  const bestValue =
    passingEntries
      .filter((e) => e.costPerSuccess !== null && e.costPerSuccess > 0)
      .toSorted((a, b) => a.costPerSuccess - b.costPerSuccess)[0] ||
    passingEntries
      .filter((e) => e.tokensPerSuccess !== null && e.tokensPerSuccess > 0)
      .toSorted((a, b) => a.tokensPerSuccess - b.tokensPerSuccess)[0] ||
    null;

  return {
    entries: sorted,
    totalEntries: rawEntries.length,
    totalExperiments: countedExpIds.size,
    totalRuns,
    availableAgents: [...availableAgentSet].toSorted(),
    leaders: {
      overall: byScoreDesc[0] || null,
      arena: arenaEligible[0] || null,
      quality: qualityEligible[0] || null,
      fastest,
      bestValue
    }
  };
}
