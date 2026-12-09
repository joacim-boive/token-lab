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
      events.push({
        time,
        model: u.model || u.responseModel || defaultModel,
        input,
        cached,
        output,
        reasoning
      });
    } else if (
      r.type === 'session.shutdown' &&
      d.modelMetrics &&
      typeof d.modelMetrics === 'object'
    ) {
      const time = Date.parse(r.timestamp);
      lastShutdown = { time: Number.isFinite(time) ? time : 0, metrics: d.modelMetrics };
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
      events.push({
        time: t,
        model: model || defaultModel,
        input,
        cached: Math.min(input, num(u.cacheReadTokens)),
        output,
        reasoning: Math.min(output, num(u.reasoningTokens))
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
  resolvedModel: r?.result?.metadata?.resolvedModel ?? null,
  metaPrompt: Number.isSafeInteger(r?.result?.metadata?.promptTokens)
    ? r.result.metadata.promptTokens
    : null,
  metaOutput: Number.isSafeInteger(r?.result?.metadata?.outputTokens)
    ? r.result.metadata.outputTokens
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
        else if (o.k[2] === 'modelState' && Number.isFinite(o.v?.completedAt))
          req.completedAt = o.v.completedAt;
        else if (o.k[2] === 'result' && o.v && typeof o.v === 'object') {
          const m = o.v.metadata;
          if (m?.resolvedModel) req.resolvedModel = m.resolvedModel;
          if (Number.isSafeInteger(m?.promptTokens)) req.metaPrompt = m.promptTokens;
          if (Number.isSafeInteger(m?.outputTokens)) req.metaOutput = m.outputTokens;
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
    events.push({ time, model, input, cached: 0, output, reasoning: 0 });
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

// On-demand session context preview read directly from local log (never persisted to SQLite).
export async function previewSession(file, provider = 'codex') {
  if (provider === 'cursor')
    return { missing: false, title: '', branch: '', prompts: [], files: [] };
  const prompts = [];
  const filesMap = new Map();
  let title = '',
    branch = '';

  try {
    await stat(file);
  } catch {
    return { missing: true, title: '', branch: '', prompts: [], files: [] };
  }

  const pushPrompt = (time, raw) => {
    const text = cleanText(raw, 220);
    if (!text) return;
    if (prompts.length && prompts.at(-1).text === text) return;
    prompts.push({ time: Number.isFinite(time) ? time : 0, text });
  };

  if (provider === 'copilot') {
    const wy = await readWorkspaceYaml(file);
    title = wy.title;
    branch = wy.branch;
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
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
        pushPrompt(Date.parse(o.timestamp), d.content);
      } else if (o.type === 'tool.execution_start' && EDIT_TOOLS.has(d.toolName)) {
        const p = d.arguments?.path || d.arguments?.filePath;
        if (p) addTouched(filesMap, p, d.toolName.includes('create') ? 'create' : 'edit');
      }
    }
  } else if (provider === 'copilot-chat') {
    const extractReq = (r) => {
      if (!r || typeof r !== 'object') return;
      if (!r.hiddenFromTranscript && typeof r.message?.text === 'string') {
        pushPrompt(r.timestamp, r.message.text);
      }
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
  } else {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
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
        pushPrompt(Date.parse(o.timestamp), p.message);
      } else if (o.type === 'response_item' && p.role === 'user' && Array.isArray(p.content)) {
        const txt = p.content.map((c) => c?.text || '').join(' ');
        pushPrompt(Date.parse(o.timestamp), txt);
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
    files
  };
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
