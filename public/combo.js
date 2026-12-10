import { filterOptions } from './analytics.js';

const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

export function normalizeComboOption(opt) {
  if (Array.isArray(opt)) {
    const value = String(opt[0] ?? '');
    return {
      value,
      label: String(opt[1] ?? value),
      sub: opt[2] ? String(opt[2]) : ''
    };
  }
  if (opt && typeof opt === 'object') {
    const value = String(opt.value ?? '');
    return {
      value,
      label: String(opt.label ?? value),
      sub: opt.sub ? String(opt.sub) : ''
    };
  }
  const value = String(opt ?? '');
  return { value, label: value, sub: '' };
}

export function buildComboEntries(
  rawOptions,
  {
    query = '',
    searchable = false,
    allLabel = null,
    emptyLabel = null,
    allowCustom = false,
    currentValue = ''
  } = {}
) {
  const options = (rawOptions || []).map(normalizeComboOption);
  const trimmed = String(query || '').trim();
  const clearLabel = allLabel || emptyLabel;

  let pool = options;
  if (allowCustom && currentValue && !options.some((o) => o.value === currentValue)) {
    pool = [{ value: currentValue, label: currentValue, sub: 'custom' }, ...options];
  }

  const matched =
    searchable && trimmed
      ? filterOptions(pool, trimmed, (o) => `${o.value} ${o.label} ${o.sub}`)
      : pool;

  const entries = [];
  if (clearLabel && !trimmed && !pool.some((o) => o.value === '')) {
    entries.push({ value: '', label: clearLabel, sub: '', isEmpty: true });
  }
  for (const o of matched) {
    entries.push({ value: o.value, label: o.label, sub: o.sub });
  }
  if (allowCustom && trimmed && !matched.some((o) => o.value === trimmed)) {
    entries.push({
      value: trimmed,
      label: `Use "${trimmed}"`,
      sub: 'Custom value',
      isCustomAction: true
    });
  }
  return entries;
}

export function resolveComboDisplay(
  rawOptions,
  value,
  { allLabel = null, placeholder = '', emptyLabel = null, highlightWhenSet = false } = {}
) {
  const val = String(value ?? '');
  const options = (rawOptions || []).map(normalizeComboOption);
  const found = options.find((o) => o.value === val);
  if (val) {
    const label = found ? found.label : val;
    const title = found?.sub ? `${label} — ${found.sub}` : label;
    return {
      text: label,
      title,
      isPlaceholder: false,
      hasValue: Boolean(highlightWhenSet)
    };
  }
  if (found) {
    return {
      text: found.label,
      title: found.sub ? `${found.label} — ${found.sub}` : found.label,
      isPlaceholder: false,
      hasValue: false
    };
  }
  if (allLabel) {
    return { text: allLabel, title: allLabel, isPlaceholder: false, hasValue: false };
  }
  const ph = placeholder || emptyLabel || '';
  return { text: ph, title: ph, isPlaceholder: Boolean(ph), hasValue: false };
}

/* DOM controller */

const registry = new WeakMap();
let openEl = null;
let justClosedOnEsc = false;
let globalBound = false;

function resolveComboEl(target) {
  if (!target) return null;
  if (typeof target === 'string') {
    const el = document.getElementById(target);
    return el ? el.closest('.combo') : null;
  }
  if (target.classList?.contains('combo')) return target;
  return target.closest?.('.combo') || null;
}

function getInput(comboEl) {
  return comboEl?.querySelector('input[type="hidden"]') || null;
}

function getTrigger(comboEl) {
  return comboEl?.querySelector('.combo-trigger') || null;
}

function getPopover(comboEl) {
  return comboEl?.querySelector('.combo-popover') || null;
}

function getSearch(comboEl) {
  return comboEl?.querySelector('.combo-search') || null;
}

function getList(comboEl) {
  return comboEl?.querySelector('.combo-list') || null;
}

function getRecord(comboEl) {
  if (!comboEl) return null;
  let rec = registry.get(comboEl);
  if (rec) return rec;
  if (comboEl.dataset.comboConfig) {
    try {
      const cfg = JSON.parse(comboEl.dataset.comboConfig);
      return initCombo(comboEl, cfg);
    } catch {
      return null;
    }
  }
  return null;
}

function entriesFor(comboEl, rec) {
  const cur = getInput(comboEl)?.value ?? '';
  return buildComboEntries(rec.options, {
    query: rec.query,
    searchable: rec.searchable,
    allLabel: rec.allLabel,
    emptyLabel: rec.emptyLabel,
    allowCustom: rec.allowCustom,
    currentValue: cur
  });
}

function positionPopover(comboEl) {
  if (!comboEl?.isConnected) {
    if (openEl === comboEl) openEl = null;
    return;
  }
  const trig = getTrigger(comboEl);
  const pop = getPopover(comboEl);
  const list = getList(comboEl);
  if (!trig || !pop || pop.hidden) return;
  const rec = getRecord(comboEl);
  const rect = trig.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
    closeCombo(comboEl, false);
    return;
  }

  const desiredMin = Math.max(rect.width, rec?.searchable ? 240 : 140);
  pop.style.minWidth = `${Math.min(desiredMin, vw - 16)}px`;
  pop.style.maxWidth = `${Math.min(Math.max(480, rect.width), vw - 16)}px`;
  if (list) list.style.maxHeight = '';

  const popRect = pop.getBoundingClientRect();
  const gap = 4;
  const pad = 8;
  const spaceBelow = vh - rect.bottom - pad - gap;
  const spaceAbove = rect.top - pad - gap;
  const openBelow = spaceBelow >= popRect.height || spaceBelow >= spaceAbove;
  const availH = Math.max(100, openBelow ? spaceBelow : spaceAbove);

  if (list && popRect.height > availH) {
    const chrome = popRect.height - list.getBoundingClientRect().height;
    list.style.maxHeight = `${Math.max(80, availH - chrome)}px`;
  }

  const finalH = pop.getBoundingClientRect().height;
  const top = openBelow ? rect.bottom + gap : Math.max(pad, rect.top - finalH - gap);
  const finalW = pop.getBoundingClientRect().width;
  const left = Math.max(pad, Math.min(rect.left, vw - finalW - pad));

  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

function renderList(comboEl) {
  const rec = getRecord(comboEl);
  const listEl = getList(comboEl);
  if (!rec || !listEl) return;
  const cur = getInput(comboEl)?.value ?? '';
  const entries = entriesFor(comboEl, rec);
  if (!entries.length) {
    rec.hi = 0;
    listEl.innerHTML = '<div class="combo-empty">No matches</div>';
    return;
  }
  rec.hi = Math.max(0, Math.min(rec.hi, entries.length - 1));
  listEl.innerHTML = entries
    .map((entry, idx) => {
      const selected = !entry.isCustomAction && entry.value === cur;
      const cls = [
        'combo-opt',
        selected ? 'selected' : '',
        idx === rec.hi ? 'highlighted' : '',
        entry.isCustomAction ? 'is-custom' : ''
      ]
        .filter(Boolean)
        .join(' ');
      return `<button type="button" role="option" aria-selected="${selected}" class="${cls}" data-combo-opt="1" data-combo-val="${esc(entry.value)}" title="${esc(entry.sub ? `${entry.label} — ${entry.sub}` : entry.value || entry.label)}">
        <span class="combo-opt-label">${esc(entry.label)}</span>
        ${entry.sub ? `<span class="combo-opt-sub">${esc(entry.sub)}</span>` : ''}
      </button>`;
    })
    .join('');
}

export function syncCombo(target) {
  const comboEl = resolveComboEl(target);
  const rec = getRecord(comboEl);
  const trig = getTrigger(comboEl);
  const inp = getInput(comboEl);
  if (!rec || !trig || !inp) return;
  const disp = resolveComboDisplay(rec.options, inp.value, {
    allLabel: rec.allLabel,
    placeholder: rec.placeholder,
    emptyLabel: rec.emptyLabel,
    highlightWhenSet: rec.highlightWhenSet
  });
  trig.textContent = disp.text;
  trig.title = rec.title ? `${rec.title}: ${disp.title}` : disp.title;
  trig.classList.toggle('is-placeholder', disp.isPlaceholder);
  trig.classList.toggle('has-value', disp.hasValue);
}

export function closeCombo(target, restoreFocus = false) {
  const comboEl = resolveComboEl(target);
  if (!comboEl) return;
  const rec = registry.get(comboEl);
  if (rec) {
    rec.open = false;
    rec.query = '';
  }
  const pop = getPopover(comboEl);
  const trig = getTrigger(comboEl);
  if (pop) pop.hidden = true;
  if (trig) {
    trig.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trig.focus();
  }
  if (openEl === comboEl) openEl = null;
}

export function closeAllCombos(restoreFocus = false) {
  if (openEl) closeCombo(openEl, restoreFocus);
}

export function openCombo(target) {
  const comboEl = resolveComboEl(target);
  const rec = getRecord(comboEl);
  if (!comboEl || !rec) return;
  if (openEl && openEl !== comboEl) closeCombo(openEl, false);
  rec.open = true;
  rec.query = '';
  openEl = comboEl;
  const cur = getInput(comboEl)?.value ?? '';
  const idx = entriesFor(comboEl, rec).findIndex((e) => !e.isCustomAction && e.value === cur);
  rec.hi = idx >= 0 ? idx : 0;

  const search = getSearch(comboEl);
  if (search) search.value = '';
  renderList(comboEl);

  const pop = getPopover(comboEl);
  const trig = getTrigger(comboEl);
  if (pop) pop.hidden = false;
  if (trig) trig.setAttribute('aria-expanded', 'true');
  positionPopover(comboEl);
  getList(comboEl)?.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  search?.focus();
}

function selectValue(comboEl, val) {
  const rec = getRecord(comboEl);
  const inp = getInput(comboEl);
  if (!rec || !inp) return;
  const prev = inp.value;
  inp.value = val;
  syncCombo(comboEl);
  closeCombo(comboEl, true);
  if (rec.onChange) rec.onChange(val, prev);
  inp.dispatchEvent(new Event('change', { bubbles: true }));
}

export function initCombo(target, config = {}) {
  bindComboGlobalEvents();
  const comboEl = resolveComboEl(target);
  if (!comboEl) return null;
  const hasSearchEl = Boolean(getSearch(comboEl));
  const rec = {
    options: (config.options || []).map(normalizeComboOption),
    searchable: config.searchable ?? hasSearchEl,
    allLabel: config.allLabel ?? null,
    emptyLabel: config.emptyLabel ?? null,
    placeholder: config.placeholder ?? '',
    allowCustom: Boolean(config.allowCustom),
    highlightWhenSet: Boolean(config.highlightWhenSet),
    title: config.title ?? '',
    onChange: config.onChange ?? null,
    open: false,
    query: '',
    hi: 0
  };
  registry.set(comboEl, rec);
  if (config.value !== undefined) {
    const inp = getInput(comboEl);
    if (inp) inp.value = String(config.value ?? '');
  }
  syncCombo(comboEl);
  return rec;
}

export function setComboOptions(target, options, { clearInvalid = false } = {}) {
  const comboEl = resolveComboEl(target);
  const rec = getRecord(comboEl);
  const inp = getInput(comboEl);
  if (!rec || !inp) return;
  rec.options = (options || []).map(normalizeComboOption);
  if (
    clearInvalid &&
    !rec.allowCustom &&
    inp.value &&
    !rec.options.some((o) => o.value === inp.value)
  ) {
    inp.value = '';
  }
  syncCombo(comboEl);
  if (rec.open) {
    renderList(comboEl);
    positionPopover(comboEl);
  }
}

export function setComboValue(target, value) {
  const comboEl = resolveComboEl(target);
  const inp = getInput(comboEl);
  if (!comboEl || !inp) return;
  inp.value = String(value ?? '');
  syncCombo(comboEl);
}

let comboSeq = 0;

function formatAttrs(attrs) {
  return Object.entries(attrs || {})
    .filter(([, v]) => v !== false && v !== null && v !== undefined)
    .map(([k, v]) => (v === true ? k : `${k}="${esc(v)}"`))
    .join(' ');
}

export function renderComboHtml(config = {}) {
  const {
    id,
    name,
    value = '',
    options = [],
    searchable = false,
    allLabel = null,
    emptyLabel = null,
    placeholder = '',
    searchPlaceholder = '',
    allowCustom = false,
    highlightWhenSet = false,
    title = '',
    ariaLabel = '',
    ariaLabelledby = '',
    className = '',
    inputAttrs = {}
  } = config;
  const uid = `cbo-${++comboSeq}`;
  const trigId = id ? `${id}-trigger` : `${uid}-trigger`;
  const popId = id ? `${id}-popover` : `${uid}-popover`;
  const normOpts = options.map(normalizeComboOption);
  const disp = resolveComboDisplay(normOpts, value, {
    allLabel,
    placeholder,
    emptyLabel,
    highlightWhenSet
  });
  const storedCfg = {
    options: normOpts,
    searchable,
    allLabel,
    emptyLabel,
    placeholder,
    allowCustom,
    highlightWhenSet,
    title
  };
  const inpAttrStr = formatAttrs({
    type: 'hidden',
    id,
    name,
    value,
    ...inputAttrs
  });
  const trigAttrs = formatAttrs({
    type: 'button',
    id: trigId,
    class: `combo-trigger${disp.isPlaceholder ? ' is-placeholder' : ''}${disp.hasValue ? ' has-value' : ''}`,
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': popId,
    'aria-label': ariaLabel || undefined,
    'aria-labelledby': ariaLabelledby || undefined,
    title: title ? `${title}: ${disp.title}` : disp.title
  });
  const sPh = searchPlaceholder || (allowCustom ? 'Filter or type custom…' : 'Filter…');
  return `<div class="combo${className ? ` ${esc(className)}` : ''}" data-combo-config="${esc(JSON.stringify(storedCfg))}">
    <input ${inpAttrStr} />
    <button ${trigAttrs}>${esc(disp.text)}</button>
    <div class="combo-popover" id="${esc(popId)}" hidden>
      ${searchable ? `<input type="search" class="combo-search" placeholder="${esc(sPh)}" autocomplete="off" spellcheck="false" aria-label="${esc(sPh)}" />` : ''}
      <div class="combo-list" role="listbox"${ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : ''}></div>
    </div>
  </div>`;
}

export function createCombo(config = {}) {
  bindComboGlobalEvents();
  const tpl = document.createElement('template');
  const { onChange, ...rest } = config;
  // Pass empty options into attribute so large dynamic lists stay in WeakMap only.
  tpl.innerHTML = renderComboHtml({ ...rest, options: [] }).trim();
  const el = tpl.content.firstElementChild;
  delete el.dataset.comboConfig;
  initCombo(el, { ...rest, onChange });
  return el;
}

export function bindComboGlobalEvents() {
  if (globalBound || typeof document === 'undefined') return;
  globalBound = true;

  document.addEventListener('click', (e) => {
    const trig = e.target.closest?.('.combo-trigger');
    if (trig) {
      const comboEl = trig.closest('.combo');
      if (comboEl) {
        if (openEl === comboEl) closeCombo(comboEl, false);
        else openCombo(comboEl);
      }
      return;
    }

    const optBtn = e.target.closest?.('[data-combo-opt]');
    if (optBtn) {
      const comboEl = optBtn.closest('.combo');
      if (comboEl) selectValue(comboEl, optBtn.dataset.comboVal ?? '');
      return;
    }

    if (openEl && !e.target.closest?.('.combo')) {
      closeCombo(openEl, false);
    }
  });

  document.addEventListener('input', (e) => {
    if (!e.target.classList?.contains('combo-search')) return;
    const comboEl = e.target.closest('.combo');
    const rec = getRecord(comboEl);
    if (!rec) return;
    rec.query = e.target.value;
    rec.hi = 0;
    renderList(comboEl);
    positionPopover(comboEl);
  });

  document.addEventListener('keydown', (e) => {
    if (openEl && !openEl.isConnected) openEl = null;
    if (openEl) {
      const rec = getRecord(openEl);
      if (!rec) {
        openEl = null;
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        justClosedOnEsc = true;
        setTimeout(() => {
          justClosedOnEsc = false;
        }, 0);
        closeCombo(openEl, true);
        return;
      }
      if (e.key === 'Tab') {
        closeCombo(openEl, false);
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const entries = entriesFor(openEl, rec);
        if (!entries.length) return;
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        rec.hi = (rec.hi + delta + entries.length) % entries.length;
        renderList(openEl);
        getList(openEl)?.querySelector('.highlighted')?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (
        e.key === 'Enter' &&
        (e.target.classList?.contains('combo-search') ||
          e.target.classList?.contains('combo-trigger'))
      ) {
        e.preventDefault();
        const entries = entriesFor(openEl, rec);
        const picked = entries[rec.hi];
        if (picked) selectValue(openEl, picked.value);
        return;
      }
      return;
    }

    if (
      (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
      e.target.classList?.contains('combo-trigger')
    ) {
      const comboEl = e.target.closest('.combo');
      if (comboEl) {
        e.preventDefault();
        openCombo(comboEl);
      }
    }
  });

  // Prevent Escape (CloseWatcher) from closing a parent <dialog> while a combo popover is open.
  document.addEventListener(
    'cancel',
    (e) => {
      if (openEl || justClosedOnEsc) {
        e.preventDefault();
        justClosedOnEsc = false;
        if (openEl) closeCombo(openEl, true);
      }
    },
    true
  );

  document.addEventListener(
    'close',
    () => {
      if (openEl) closeCombo(openEl, false);
    },
    true
  );

  window.addEventListener('resize', () => {
    if (openEl) positionPopover(openEl);
  });

  document.addEventListener(
    'scroll',
    (e) => {
      if (!openEl) return;
      if (e.target instanceof Node && openEl.contains(e.target)) return;
      positionPopover(openEl);
    },
    true
  );
}
