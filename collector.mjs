import { createReadStream } from 'node:fs';
import { readdir, stat, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const num = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
const uriToPath = (u) => {
  if (!u || typeof u !== 'string') return null;
  if (u.startsWith('file://')) {
    try {
      return fileURLToPath(u);
    } catch {
      return u;
    }
  }
  return u;
};
const cleanText = (s, max = 140) => {
  if (!s || typeof s !== 'string') return '';
  let t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t
      .slice(1, -1)
      .replace(/\\[nrt]/g, ' ')
      .replace(/\\(["'\\])/g, '$1');
  }
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

async function readWorkspaceYaml(file) {
  try {
    const raw = await readFile(path.join(path.dirname(file), 'workspace.yaml'), 'utf8');
    let name = '',
      branch = '';
    for (const line of raw.split(/\r?\n/)) {
      if (!name && line.startsWith('name:')) name = cleanText(line.slice(5), 140);
      else if (!branch && line.startsWith('branch:')) branch = cleanText(line.slice(7), 100);
      if (name && branch) break;
    }
    return { title: name, branch };
  } catch {
    return { title: '', branch: '' };
  }
}

export async function* walk(dir) {
  let list;
  try {
    list = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const x of list) {
    const p = path.join(dir, x.name);
    if (x.isDirectory()) yield* walk(p);
    else if (x.isFile()) yield p;
  }
}

export async function parseCodex(file) {
  let meta = {},
    model = 'unknown',
    prev = null,
    events = [],
    quotas = [],
    warnings = 0,
    turns = 0;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      warnings++;
      continue;
    }
    const p = r.payload ?? {};
    if (r.type === 'session_meta') {
      meta = { ...meta, ...p };
      model = p.model ?? model;
    }
    if (r.type === 'turn_context') model = p.model ?? model;
    if (r.type !== 'event_msg') continue;
    if (p.type === 'task_complete' || p.type === 'turn_complete') turns++;
    if (p.type !== 'token_count') continue;
    const time = Date.parse(r.timestamp);
    if (!Number.isFinite(time)) {
      warnings++;
      continue;
    }
    if (p.rate_limits) {
      for (const slot of ['primary', 'secondary']) {
        const q = p.rate_limits[slot];
        if (q && Number.isFinite(q.used_percent)) {
          quotas.push({
            time,
            slot,
            percent: q.used_percent,
            minutes: q.window_minutes ?? null,
            reset: q.resets_at ?? null,
            limit: p.rate_limits.limit_id ?? 'default'
          });
        }
      }
    }
    const t = p.info?.total_token_usage;
    if (!t || !Number.isSafeInteger(t.input_tokens) || !Number.isSafeInteger(t.output_tokens))
      continue;
    const next = Object.fromEntries(fields.map((k) => [k, num(t[k])]));
    if (
      prev &&
      (next.input_tokens < prev.input_tokens || next.output_tokens < prev.output_tokens)
    ) {
      warnings++;
      continue;
    }
    const d = Object.fromEntries(fields.map((k) => [k, Math.max(0, next[k] - (prev?.[k] ?? 0))]));
    prev = next;
    if (!d.input_tokens && !d.output_tokens) continue;
    const cached = Math.min(d.input_tokens, d.cached_input_tokens);
    const reasoning = Math.min(d.output_tokens, d.reasoning_output_tokens);
    if (cached !== d.cached_input_tokens || reasoning !== d.reasoning_output_tokens) warnings++;
    events.push({ time, model, input: d.input_tokens, cached, output: d.output_tokens, reasoning });
  }
  const branch = cleanText(meta.git?.branch ?? meta.branch ?? '', 100);
  const title = cleanText(meta.title ?? '', 140);
  return {
    id: meta.id ?? file,
    provider: 'codex',
    project: meta.cwd ?? 'unknown',
    started: Date.parse(meta.timestamp) || events[0]?.time || 0,
    events,
    quotas,
    warnings,
    turns,
    title,
    branch
  };
}

export async function parseFreehand(file) {
  const sessionDir = path.dirname(path.dirname(file));
  let meta = {},
    cfg = {};
  try {
    meta = JSON.parse(await readFile(path.join(sessionDir, 'session.json'), 'utf8'));
  } catch {}
  try {
    cfg = JSON.parse(await readFile(path.join(sessionDir, 'config.json'), 'utf8'));
  } catch {}

  let defaultModel = cleanText(cfg.model ?? '', 120) || 'unknown';
  let events = [],
    warnings = 0,
    turns = 0;

  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      warnings++;
      continue;
    }
    if (r.kind === 'user') {
      turns++;
      continue;
    }
    if (r.kind !== 'model_call') continue;
    const ts = Number(r.ts);
    const time = Number.isFinite(ts) && ts > 0 ? Math.round(ts * 1000) : 0;
    if (!time) {
      warnings++;
      continue;
    }
    const input = num(r.input_tokens);
    const output = num(r.output_tokens);
    if (!input && !output) continue;
    const cached = Math.min(input, num(r.cached_tokens));
    const reasoning = Math.min(output, num(r.reasoning_tokens));
    const model = r.model || r.request_model || defaultModel;
    events.push({ time, model, input, cached, output, reasoning });
  }

  const started = Date.parse(meta.created) || events[0]?.time || 0;
  const project = meta.project || meta.cwd || cfg.workdir || 'unknown';
  const title = cleanText(meta.title ?? '', 140);
  const id = meta.id ? `freehand:${meta.id}` : `freehand:${path.basename(sessionDir)}`;
  if (!turns && events.length) turns = 1;

  return {
    id,
    provider: 'freehand',
    project,
    started,
    events,
    quotas: [],
    warnings,
    turns,
    title,
    branch: ''
  };
}

export async function* walkFreehand(dir) {
  let list;
  try {
    list = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const x of list) {
    if (!x.isDirectory()) continue;
    const journal = path.join(dir, x.name, 'log', 'journal.jsonl');
    try {
      const st = await stat(journal);
      if (st.isFile()) yield journal;
    } catch {}
  }
}

export async function parseCopilot(file) {
  let id = null,
    project = 'unknown',
    started = 0,
    defaultModel = 'unknown',
    events = [],
    lastShutdown = null,
    warnings = 0,
    turns = 0,
    branch = '';
  const wy = await readWorkspaceYaml(file);
  branch = wy.branch;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (
      !line.includes('"session.start"') &&
      !line.includes('"session.usage_record"') &&
      !line.includes('"session.shutdown"') &&
      !line.includes('"assistant.turn_end"')
    )
      continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      warnings++;
      continue;
    }
    const d = r.data ?? {};
    if (r.type === 'session.start') {
      id = d.sessionId ?? id;
      project = d.context?.cwd ?? d.context?.gitRoot ?? d.context?.repository ?? project;
      branch = branch || cleanText(d.context?.branch ?? '', 100);
      started = Date.parse(d.startTime || r.timestamp) || started;
      defaultModel = d.selectedModel ?? defaultModel;
    } else if (r.type === 'assistant.turn_end') {
      turns++;
    } else if (r.type === 'session.usage_record') {
      const u = d.usage;
      if (!u) continue;
      const time = Date.parse(r.timestamp);
      if (!Number.isFinite(time)) {
        warnings++;
        continue;
      }
      const input = num(u.inputTokens),
        output = num(u.outputTokens);
      if (!input && !output) continue;
      const cached = Math.min(input, num(u.cacheReadTokens));
      const reasoning = Math.min(output, num(u.reasoningTokens));
      const nano = u.copilotUsage?.totalNanoAiu ?? u.totalNanoAiu;
      const credits =
        Number.isFinite(nano) && nano >= 0
          ? nano / 1e9
          : Number.isFinite(u.copilotCredits) && u.copilotCredits >= 0
            ? u.copilotCredits
            : undefined;
      events.push({
        time,
        model: u.model || u.responseModel || defaultModel,
        input,
        cached,
        output,
        reasoning,
        ...(credits !== undefined ? { credits } : {})
      });
    } else if (r.type === 'session.shutdown') {
      const metrics =
        d.modelMetrics && typeof d.modelMetrics === 'object'
          ? d.modelMetrics
          : d.accountingSnapshot?.modelMetrics &&
              typeof d.accountingSnapshot.modelMetrics === 'object'
            ? d.accountingSnapshot.modelMetrics
            : null;
      if (metrics) {
        const time = Date.parse(r.timestamp);
        lastShutdown = { time: Number.isFinite(time) ? time : 0, metrics };
      }
    }
  }
  if (!events.length && lastShutdown) {
    const t = lastShutdown.time || started;
    for (const [model, m] of Object.entries(lastShutdown.metrics)) {
      const u = m?.usage;
      if (!u) continue;
      const input = num(u.inputTokens),
        output = num(u.outputTokens);
      if (!input && !output) continue;
      const nano = m?.totalNanoAiu;
      const credits = Number.isFinite(nano) && nano >= 0 ? nano / 1e9 : undefined;
      events.push({
        time: t,
        model: model || defaultModel,
        input,
        cached: Math.min(input, num(u.cacheReadTokens)),
        output,
        reasoning: Math.min(output, num(u.reasoningTokens)),
        ...(credits !== undefined ? { credits } : {})
      });
    }
  }
  return {
    id: id ?? file,
    provider: 'copilot',
    project,
    started: started || events[0]?.time || 0,
    events,
    quotas: [],
    warnings,
    turns,
    title: wy.title,
    branch
  };
}

const reqStub = (r) => ({
  timestamp: Number.isFinite(r?.timestamp) ? r.timestamp : 0,
  modelId: typeof r?.modelId === 'string' ? r.modelId : null,
  promptTokens: Number.isSafeInteger(r?.promptTokens) ? r.promptTokens : null,
  completionTokens: Number.isSafeInteger(r?.completionTokens) ? r.completionTokens : null,
  copilotCredits:
    Number.isFinite(r?.copilotCredits) && r.copilotCredits >= 0 ? r.copilotCredits : null,
  resolvedModel: r?.result?.metadata?.resolvedModel ?? null,
  metaPrompt: Number.isSafeInteger(r?.result?.metadata?.promptTokens)
    ? r.result.metadata.promptTokens
    : null,
  metaOutput: Number.isSafeInteger(r?.result?.metadata?.outputTokens)
    ? r.result.metadata.outputTokens
    : null,
  metaCredits:
    Number.isFinite(r?.result?.metadata?.copilotCredits) && r.result.metadata.copilotCredits >= 0
      ? r.result.metadata.copilotCredits
      : null,
  completedAt: Number.isFinite(r?.modelState?.completedAt) ? r.modelState.completedAt : 0
});

async function workspaceProject(file) {
  try {
    const ws = JSON.parse(
      await readFile(path.join(path.dirname(path.dirname(file)), 'workspace.json'), 'utf8')
    );
    return uriToPath(ws.folder ?? ws.workspace) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const CHAT_BRANCH_MAX_AGE_MS = 15 * 60 * 1000;

async function readGitBranch(dir, requireWorktree = false) {
  if (!dir || dir === 'unknown') return '';
  let cur = dir;
  for (let i = 0; i < 20; i++) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = await stat(dotGit);
      let gitDir;
      if (st.isDirectory()) {
        if (requireWorktree) return '';
        gitDir = dotGit;
      } else if (st.isFile()) {
        const raw = await readFile(dotGit, 'utf8');
        const m = /^gitdir:\s*(.+)/m.exec(raw);
        if (!m) return '';
        gitDir = path.resolve(cur, m[1].trim());
      } else {
        return '';
      }
      const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
      return head.startsWith('ref: refs/heads/') ? cleanText(head.slice(16), 100) : '';
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return '';
      cur = parent;
    }
  }
  return '';
}

export async function parseVscodeCopilot(file, projectOverride) {
  let id = null,
    started = 0,
    requests = [],
    warnings = 0,
    title = '';
  const project = projectOverride ?? (await workspaceProject(file));
  if (file.endsWith('.json')) {
    try {
      const s = JSON.parse(await readFile(file, 'utf8'));
      id = s.sessionId ?? null;
      started = Number.isFinite(s.creationDate) ? s.creationDate : 0;
      title = cleanText(s.customTitle ?? '', 140);
      if (Array.isArray(s.requests)) requests = s.requests.map(reqStub);
    } catch {
      warnings++;
    }
  } else {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (
        !line.includes('"kind":0') &&
        !line.includes('"customTitle"') &&
        !line.includes('"k":["requests"]') &&
        !line.includes(',"promptTokens"]') &&
        !line.includes(',"completionTokens"]') &&
        !line.includes(',"copilotCredits"]') &&
        !line.includes(',"result"]') &&
        !line.includes(',"modelState"]')
      )
        continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        warnings++;
        continue;
      }
      if (o.kind === 0 && o.v && typeof o.v === 'object') {
        id = o.v.sessionId ?? id;
        started = Number.isFinite(o.v.creationDate) ? o.v.creationDate : started;
        if (typeof o.v.customTitle === 'string') title = cleanText(o.v.customTitle, 140);
        if (Array.isArray(o.v.requests)) requests = o.v.requests.map(reqStub);
      } else if (
        o.kind === 1 &&
        Array.isArray(o.k) &&
        o.k.length === 1 &&
        o.k[0] === 'customTitle' &&
        typeof o.v === 'string'
      ) {
        title = cleanText(o.v, 140);
      } else if (
        o.kind === 2 &&
        Array.isArray(o.k) &&
        o.k.length === 1 &&
        o.k[0] === 'requests' &&
        Array.isArray(o.v)
      ) {
        const items = o.v.map(reqStub);
        if (Number.isSafeInteger(o.i) && o.i >= 0)
          requests.splice(o.i, requests.length - o.i, ...items);
        else requests.push(...items);
      } else if (
        o.kind === 1 &&
        Array.isArray(o.k) &&
        o.k.length === 3 &&
        o.k[0] === 'requests' &&
        Number.isSafeInteger(o.k[1])
      ) {
        const req = requests[o.k[1]];
        if (!req) continue;
        if (o.k[2] === 'promptTokens' && Number.isSafeInteger(o.v)) req.promptTokens = o.v;
        else if (o.k[2] === 'completionTokens' && Number.isSafeInteger(o.v))
          req.completionTokens = o.v;
        else if (o.k[2] === 'copilotCredits' && Number.isFinite(o.v) && o.v >= 0)
          req.copilotCredits = o.v;
        else if (o.k[2] === 'modelState' && Number.isFinite(o.v?.completedAt))
          req.completedAt = o.v.completedAt;
        else if (o.k[2] === 'result' && o.v && typeof o.v === 'object') {
          const m = o.v.metadata;
          if (m?.resolvedModel) req.resolvedModel = m.resolvedModel;
          if (Number.isSafeInteger(m?.promptTokens)) req.metaPrompt = m.promptTokens;
          if (Number.isSafeInteger(m?.outputTokens)) req.metaOutput = m.outputTokens;
          if (Number.isFinite(m?.copilotCredits) && m.copilotCredits >= 0)
            req.metaCredits = m.copilotCredits;
        }
      }
    }
  }
  const events = [];
  for (const req of requests) {
    const input = num(req.promptTokens ?? req.metaPrompt);
    const output = num(req.completionTokens ?? req.metaOutput);
    if (!input && !output) continue;
    const time = req.completedAt || req.timestamp || started;
    if (!Number.isFinite(time) || time <= 0) continue;
    const model =
      req.resolvedModel || (req.modelId ? req.modelId.replace(/^copilot\//, '') : 'unknown');
    const credits = req.copilotCredits ?? req.metaCredits;
    events.push({
      time,
      model,
      input,
      cached: 0,
      output,
      reasoning: 0,
      ...(credits !== null ? { credits } : {})
    });
  }
  let branch = '';
  try {
    const { mtimeMs } = await stat(file);
    const isRecent = Date.now() - mtimeMs <= CHAT_BRANCH_MAX_AGE_MS;
    branch = await readGitBranch(project, !isRecent);
  } catch {
    branch = '';
  }
  return {
    id: id ?? file,
    provider: 'copilot-chat',
    project,
    started: started || events[0]?.time || 0,
    events,
    quotas: [],
    warnings,
    turns: requests.length,
    title,
    branch
  };
}

const asText = (v) => {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && !ArrayBuffer.isView(v)) return null;
  return Buffer.from(v).toString('utf8');
};

const parseJson = (v) => {
  if (v == null) return null;
  if (typeof v === 'object' && !ArrayBuffer.isView(v)) return v;
  try {
    return JSON.parse(asText(v));
  } catch {
    return null;
  }
};

const cursorProject = (obj) => {
  const uri = obj?.workspaceIdentifier?.uri;
  const fsPath = typeof uri?.fsPath === 'string' ? uri.fsPath : '';
  if (fsPath) return fsPath;
  const repo = obj?.trackedGitRepos?.[0]?.repoPath;
  return typeof repo === 'string' && repo ? repo : 'unknown';
};

const cursorBranch = (obj) => {
  const repos = obj?.trackedGitRepos;
  if (!Array.isArray(repos)) return '';
  let name = '';
  let at = -1;
  for (const repo of repos) {
    const branches = Array.isArray(repo?.branches) ? repo.branches : [];
    for (const b of branches) {
      const branchName = cleanText(b?.branchName ?? '', 100);
      const stamp = Number(b?.lastInteractionAt) || 0;
      if (branchName && stamp >= at) {
        name = branchName;
        at = stamp;
      }
    }
  }
  return name;
};

// Latest context-window snapshot from a Cursor composer. Not per-turn billed usage.
export function parseCursorComposer(headerRow, dataRaw) {
  const header = parseJson(headerRow?.value) ?? {};
  const data = parseJson(dataRaw) ?? {};
  const id = header.composerId || headerRow?.composerId || data.composerId;
  if (!id) return null;
  const input = num(data.contextTokensUsed);
  if (!input) return null;
  const modified =
    Number(headerRow?.lastUpdatedAt ?? data.lastUpdatedAt ?? header.lastUpdatedAt) || 0;
  const started = Number(headerRow?.createdAt ?? data.createdAt ?? header.createdAt) || modified;
  let project = cursorProject(header);
  if (project === 'unknown') project = cursorProject(data);
  const model = cleanText(data.modelConfig?.modelName || 'unknown', 80) || 'unknown';
  return {
    id: `cursor:${id}`,
    file: `cursor:${id}`,
    provider: 'cursor',
    project,
    started,
    modified,
    size: input,
    events: [{ time: modified || started, model, input, cached: 0, output: 0, reasoning: 0 }],
    quotas: [],
    warnings: 0,
    turns: 1,
    title: cleanText(data.name || header.name || '', 140),
    branch: cursorBranch(header) || cursorBranch(data)
  };
}

export function loadCursorSessions(dbPath, isUnchanged = () => false) {
  if (!dbPath) return { sessions: [], scanned: 0 };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    if (e?.code === 'ERR_SQLITE_ERROR' || e?.code === 'ENOENT') return { sessions: [], scanned: 0 };
    throw e;
  }
  try {
    let headers;
    try {
      headers = db
        .prepare('SELECT composerId, createdAt, lastUpdatedAt, value FROM composerHeaders')
        .all();
    } catch (e) {
      if (String(e?.message || '').includes('no such table')) return { sessions: [], scanned: 0 };
      throw e;
    }
    let dataStmt;
    try {
      dataStmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
    } catch (e) {
      if (String(e?.message || '').includes('no such table')) return { sessions: [], scanned: 0 };
      throw e;
    }
    const sessions = [];
    for (const row of headers) {
      const file = `cursor:${row.composerId}`;
      const modified = Number(row.lastUpdatedAt) || 0;
      if (isUnchanged(file, modified)) continue;
      const dataRaw = dataStmt.get(`composerData:${row.composerId}`)?.value ?? null;
      const session = parseCursorComposer(row, dataRaw);
      if (session) sessions.push(session);
    }
    return { sessions, scanned: headers.length };
  } finally {
    db.close();
  }
}

const EDIT_TOOLS = new Set([
  'edit',
  'create',
  'apply_patch',
  'write_file',
  'replace_string_in_file',
  'multi_replace_string_in_file',
  'create_file'
]);

function addTouched(map, rawPath, op = 'edit') {
  const p = uriToPath(rawPath);
  if (!p || typeof p !== 'string') return;
  const cur = map.get(p) || { path: p, count: 0, op };
  cur.count += 1;
  if (op === 'create' && cur.count === 1) cur.op = 'create';
  map.set(p, cur);
}

const EXT_TO_IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif'
};
const SAFE_IMAGE_MIMES = new Set(Object.values(EXT_TO_IMAGE_MIME));
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MD_FILE_LINK_RE = /!?\[([^\]]*)\]\((file:\/\/[^)]+)\)/g;

const normalizeImageMime = (m) => {
  if (!m || typeof m !== 'string') return null;
  const base = m.split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg');
  return SAFE_IMAGE_MIMES.has(base) ? base : null;
};

const mimeFromExt = (nameOrPath) => {
  if (!nameOrPath || typeof nameOrPath !== 'string') return null;
  return EXT_TO_IMAGE_MIME[path.extname(nameOrPath).toLowerCase()] || null;
};

const sniffImageMime = (buf) => {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    ['avif', 'avis', 'mif1'].includes(buf.subarray(8, 12).toString('ascii'))
  )
    return 'image/avif';
  return null;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function extractMarkdownImageLinks(raw) {
  if (!raw || typeof raw !== 'string') return { text: '', links: [] };
  const links = [];
  const text = raw.replace(MD_FILE_LINK_RE, (full, label, url) => {
    const fsPath = uriToPath(url);
    const mimeType = mimeFromExt(fsPath);
    if (!fsPath || !mimeType) return full;
    const name = cleanText(label || path.basename(fsPath), 80) || path.basename(fsPath);
    links.push({ kind: 'file', paths: [fsPath], mimeType, name });
    return '';
  });
  return { text, links };
}

function extractCopilotPromptImages(rawContent, attachments) {
  const { text, links } = extractMarkdownImageLinks(rawContent);
  const images = [];
  const usedLinks = new Set();

  if (Array.isArray(attachments)) {
    for (const a of attachments) {
      if (!a || typeof a !== 'object') continue;
      const mime = normalizeImageMime(a.mimeType) || mimeFromExt(a.path || a.displayName);
      if (!mime) continue;
      const name =
        cleanText(a.displayName || (a.path ? path.basename(a.path) : 'Image'), 80) || 'Image';
      if (a.type === 'file' && typeof a.path === 'string' && a.path) {
        const paths = [a.path];
        const key = name.toLowerCase();
        const matchIdx = links.findIndex(
          (l, i) =>
            !usedLinks.has(i) &&
            (l.name.toLowerCase() === key || path.basename(l.paths[0]).toLowerCase() === key)
        );
        if (matchIdx >= 0) {
          usedLinks.add(matchIdx);
          if (links[matchIdx].paths[0] !== a.path) paths.push(links[matchIdx].paths[0]);
        }
        images.push({ kind: 'file', paths, mimeType: mime, name });
      } else if (a.type === 'blob' && typeof a.data === 'string' && a.data) {
        images.push({ kind: 'base64', data: a.data, mimeType: mime, name });
      }
    }
  }

  links.forEach((l, i) => {
    if (!usedLinks.has(i)) images.push(l);
  });

  return { text, images };
}

function extractChatPromptImages(rawText, variables) {
  let text = typeof rawText === 'string' ? rawText : '';
  const images = [];
  if (Array.isArray(variables)) {
    for (const v of variables) {
      if (!v || typeof v !== 'object') continue;
      const isImg =
        v.kind === 'image' ||
        Boolean(normalizeImageMime(v.mimeType)) ||
        Boolean(normalizeImageMime(v.value?.mimeType));
      if (!isImg) continue;
      const name = cleanText(v.name || 'Image', 80) || 'Image';
      const mime =
        normalizeImageMime(v.mimeType) ||
        normalizeImageMime(v.value?.mimeType) ||
        mimeFromExt(name);
      let entry = null;
      if (typeof v.value?.$base64 === 'string' && v.value.$base64) {
        entry = { kind: 'base64', data: v.value.$base64, mimeType: mime || 'image/png', name };
      } else if (v.value?.type === 'Buffer' && Array.isArray(v.value.data)) {
        entry = { kind: 'bytes', data: v.value.data, mimeType: mime || 'image/png', name };
      } else if (typeof v.value?.fsPath === 'string' || typeof v.value?.path === 'string') {
        const p = v.value.fsPath || v.value.path;
        entry = { kind: 'file', paths: [p], mimeType: mime || mimeFromExt(p), name };
      } else if (typeof v.id === 'string' && v.id.startsWith('file://')) {
        const p = uriToPath(v.id);
        if (p) entry = { kind: 'file', paths: [p], mimeType: mime || mimeFromExt(p), name };
      }
      if (entry) {
        images.push(entry);
        if (typeof v.name === 'string' && v.name) {
          text = text.replace(new RegExp(`#attachment:${escapeRegex(v.name)}`, 'g'), '');
        }
      }
    }
  }
  const md = extractMarkdownImageLinks(text);
  for (const l of md.links) images.push(l);
  return { text: md.text, images };
}

function extractCodexContentImages(content) {
  const images = [];
  if (!Array.isArray(content)) return images;
  for (const c of content) {
    if (c?.type === 'input_image' && typeof c.image_url === 'string') {
      const m = c.image_url.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
      if (m) {
        const mime = normalizeImageMime(m[1]);
        if (mime) images.push({ kind: 'base64', data: m[2], mimeType: mime, name: 'Image' });
      }
    }
  }
  return images;
}

async function scanSessionPreview(file, provider = 'codex', targetAtt = null) {
  if (provider === 'cursor')
    return { missing: false, title: '', branch: '', prompts: [], files: [], target: null };
  const prompts = [];
  const filesMap = new Map();
  let title = '',
    branch = '';
  let attSeq = 0;
  let target = null;

  try {
    await stat(file);
  } catch {
    return { missing: true, title: '', branch: '', prompts: [], files: [], target: null };
  }

  const registerImages = (rawImages) => {
    const meta = [];
    for (const img of rawImages || []) {
      const index = attSeq++;
      if (targetAtt !== null && index === targetAtt) target = img;
      meta.push({ index, name: img.name });
    }
    return meta;
  };

  const pushPrompt = (time, raw, rawImages = []) => {
    const text = cleanText(raw, 220);
    if (!text && !rawImages.length) return;
    if (prompts.length && prompts.at(-1).text === text) {
      if (rawImages.length && !prompts.at(-1).images?.length) {
        prompts.at(-1).images = registerImages(rawImages);
      }
      return;
    }
    const images = registerImages(rawImages);
    prompts.push({
      time: Number.isFinite(time) ? time : 0,
      text,
      ...(images.length ? { images } : {})
    });
  };

  if (provider === 'copilot') {
    const wy = await readWorkspaceYaml(file);
    title = wy.title;
    branch = wy.branch;
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (targetAtt !== null && target) break;
      if (!line.trim()) continue;
      if (
        !line.includes('"user.message"') &&
        !line.includes('"tool.execution_start"') &&
        !line.includes('"session.start"')
      )
        continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const d = o.data ?? {};
      if (o.type === 'session.start' && !branch && d.context?.branch) {
        branch = cleanText(d.context.branch, 100);
      } else if (o.type === 'user.message' && typeof d.content === 'string') {
        const { text, images } = extractCopilotPromptImages(d.content, d.attachments);
        pushPrompt(Date.parse(o.timestamp), text, images);
      } else if (
        targetAtt === null &&
        o.type === 'tool.execution_start' &&
        EDIT_TOOLS.has(d.toolName)
      ) {
        const p = d.arguments?.path || d.arguments?.filePath;
        if (p) addTouched(filesMap, p, d.toolName.includes('create') ? 'create' : 'edit');
      }
    }
  } else if (provider === 'copilot-chat') {
    const extractReq = (r) => {
      if (!r || typeof r !== 'object') return;
      if (!r.hiddenFromTranscript && typeof r.message?.text === 'string') {
        const { text, images } = extractChatPromptImages(r.message.text, r.variableData?.variables);
        pushPrompt(r.timestamp, text, images);
      }
      if (targetAtt !== null) return;
      if (Array.isArray(r.response)) {
        for (const item of r.response) {
          if (item?.kind === 'textEditGroup' && item.uri)
            addTouched(filesMap, item.uri.fsPath || item.uri.path, 'edit');
        }
      }
      if (Array.isArray(r.editedFileEvents)) {
        for (const ev of r.editedFileEvents) {
          if (ev?.uri) addTouched(filesMap, ev.uri.fsPath || ev.uri.path, 'edit');
        }
      }
    };

    if (file.endsWith('.json')) {
      try {
        const s = JSON.parse(await readFile(file, 'utf8'));
        title = cleanText(s.customTitle ?? '', 140);
        if (Array.isArray(s.requests)) s.requests.forEach(extractReq);
      } catch {}
    } else {
      const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      for await (const line of lines) {
        if (targetAtt !== null && target) break;
        if (!line.trim()) continue;
        if (
          !line.includes('"kind":0') &&
          !line.includes('"customTitle"') &&
          !line.includes('"requests"') &&
          !line.includes('"textEditGroup"') &&
          !line.includes('"editedFileEvents"')
        )
          continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o.kind === 0 && o.v && typeof o.v === 'object') {
          if (typeof o.v.customTitle === 'string') title = cleanText(o.v.customTitle, 140);
          if (Array.isArray(o.v.requests)) o.v.requests.forEach(extractReq);
        } else if (
          o.kind === 1 &&
          Array.isArray(o.k) &&
          o.k.length === 1 &&
          o.k[0] === 'customTitle' &&
          typeof o.v === 'string'
        ) {
          title = cleanText(o.v, 140);
        } else if (
          o.kind === 2 &&
          Array.isArray(o.k) &&
          o.k.length === 1 &&
          o.k[0] === 'requests' &&
          Array.isArray(o.v)
        ) {
          o.v.forEach(extractReq);
        } else if (
          targetAtt === null &&
          o.kind === 2 &&
          Array.isArray(o.k) &&
          o.k[0] === 'requests' &&
          o.k[2] === 'response' &&
          Array.isArray(o.v)
        ) {
          for (const item of o.v) {
            if (item?.kind === 'textEditGroup' && item.uri)
              addTouched(filesMap, item.uri.fsPath || item.uri.path, 'edit');
          }
        } else if (
          targetAtt === null &&
          o.kind === 1 &&
          Array.isArray(o.k) &&
          o.k[0] === 'requests' &&
          o.k[2] === 'editedFileEvents' &&
          Array.isArray(o.v)
        ) {
          for (const ev of o.v) {
            if (ev?.uri) addTouched(filesMap, ev.uri.fsPath || ev.uri.path, 'edit');
          }
        }
      }
    }
  } else if (provider === 'freehand') {
    const sessionDir = path.dirname(path.dirname(file));
    try {
      const meta = JSON.parse(await readFile(path.join(sessionDir, 'session.json'), 'utf8'));
      title = cleanText(meta.title ?? '', 140);
    } catch {}
    let loadedMessages = false;
    try {
      const msgs = JSON.parse(await readFile(path.join(sessionDir, 'messages.json'), 'utf8'));
      if (Array.isArray(msgs) && msgs.length) {
        loadedMessages = true;
        for (const m of msgs) {
          if (typeof m?.text === 'string') {
            const t = Number(m.time);
            pushPrompt(Number.isFinite(t) && t > 0 ? Math.round(t * 1000) : 0, m.text);
          }
        }
      }
    } catch {}
    if (!loadedMessages) {
      const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line.trim() || !line.includes('"user"')) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o.kind === 'user' && typeof o.text === 'string') {
          const raw = o.text.replace(/^<context>[\s\S]*?<\/context>\s*/i, '');
          const ts = Number(o.ts);
          pushPrompt(Number.isFinite(ts) && ts > 0 ? Math.round(ts * 1000) : 0, raw);
        }
      }
    }
  } else {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (targetAtt !== null && target) break;
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const p = o.payload ?? {};
      if (o.type === 'session_meta') {
        branch = branch || cleanText(p.git?.branch ?? p.branch ?? '', 100);
        title = title || cleanText(p.title ?? '', 140);
      } else if (
        o.type === 'event_msg' &&
        p.type === 'user_message' &&
        typeof p.message === 'string'
      ) {
        const { text, links } = extractMarkdownImageLinks(p.message);
        pushPrompt(Date.parse(o.timestamp), text, links);
      } else if (o.type === 'response_item' && p.role === 'user' && Array.isArray(p.content)) {
        const rawTxt = p.content.map((c) => c?.text || '').join(' ');
        const { text, links } = extractMarkdownImageLinks(rawTxt);
        const imgs = [...extractCodexContentImages(p.content), ...links];
        pushPrompt(Date.parse(o.timestamp), text, imgs);
      }
    }
  }

  const files = [...filesMap.values()].toSorted((a, b) => b.count - a.count).slice(0, 30);
  const annotatedPrompts = prompts.map((p, i) => ({
    ...p,
    endTime: prompts[i + 1]?.time ?? null
  }));
  return {
    missing: false,
    title,
    branch,
    promptCount: annotatedPrompts.length,
    prompts: annotatedPrompts.slice(0, 40),
    files,
    target
  };
}

// On-demand session context preview read directly from local log (never persisted to SQLite).
export async function previewSession(file, provider = 'codex') {
  const { target: _target, ...preview } = await scanSessionPreview(file, provider, null);
  return preview;
}

export async function readSessionAttachment(file, provider = 'codex', attIndex = 0) {
  if (!Number.isInteger(attIndex) || attIndex < 0) return null;
  const { target } = await scanSessionPreview(file, provider, attIndex);
  if (!target) return null;

  if (target.kind === 'file') {
    for (const p of target.paths || []) {
      try {
        const st = await stat(p);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) continue;
        const buffer = await readFile(p);
        const mimeType = sniffImageMime(buffer) || normalizeImageMime(target.mimeType);
        if (mimeType) return { buffer, mimeType, name: target.name };
      } catch {}
    }
    return null;
  }

  if (target.kind === 'base64' && typeof target.data === 'string') {
    if (target.data.length > MAX_ATTACHMENT_BYTES * 1.4) return null;
    const buffer = Buffer.from(target.data, 'base64');
    if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) return null;
    const mimeType = sniffImageMime(buffer) || normalizeImageMime(target.mimeType);
    return mimeType ? { buffer, mimeType, name: target.name } : null;
  }

  if (target.kind === 'bytes' && Array.isArray(target.data)) {
    if (!target.data.length || target.data.length > MAX_ATTACHMENT_BYTES) return null;
    const buffer = Buffer.from(target.data);
    const mimeType = sniffImageMime(buffer) || normalizeImageMime(target.mimeType);
    return mimeType ? { buffer, mimeType, name: target.name } : null;
  }

  return null;
}

export async function fingerprint(root) {
  const names = [
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    '.github/copilot-instructions.md',
    '.cursor/rules',
    '.agents/skills',
    '.codex/skills',
    '.graphify',
    'graphify-out/GRAPH_REPORT.md'
  ];
  const groups = await Promise.all(
    names.map(async (name) => {
      const p = path.join(root, name);
      try {
        const s = await stat(p);
        const entries = s.isFile() ? [p] : await collect(walk(p));
        const hashed = await Promise.all(
          entries
            .toSorted()
            .slice(0, 200)
            .map(async (f) => {
              const st = await stat(f);
              if (st.size > 1024 * 1024) return null;
              return {
                path: path.relative(root, f),
                hash: createHash('sha256')
                  .update(await readFile(f))
                  .digest('hex')
              };
            })
        );
        return hashed.filter(Boolean);
      } catch {
        return [];
      }
    })
  );
  const files = groups.flat().toSorted((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    hash: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    captured: new Date().toISOString()
  };
}

async function collect(it) {
  const a = [];
  for await (const x of it) a.push(x);
  return a;
}
