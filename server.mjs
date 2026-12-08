import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, stat, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  walk,
  parseCodex,
  parseCopilot,
  parseVscodeCopilot,
  previewSession,
  fingerprint
} from './collector.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const vscodeDefault = () =>
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage')
    : process.platform === 'win32'
      ? path.join(
          process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
          'Code',
          'User',
          'workspaceStorage'
        )
      : path.join(os.homedir(), '.config', 'Code', 'User', 'workspaceStorage');

const json = (res, x, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(x));
};

async function* walkVscode(dir) {
  let list;
  try {
    list = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  const dirs = list
    .filter((x) => x.isDirectory())
    .map((x) => path.join(dir, x.name, 'chatSessions'));
  const batches = await Promise.all(
    dirs.map(async (cs) => {
      try {
        const files = await readdir(cs, { withFileTypes: true });
        return files
          .filter((f) => f.isFile() && (f.name.endsWith('.jsonl') || f.name.endsWith('.json')))
          .map((f) => path.join(cs, f.name));
      } catch {
        return [];
      }
    })
  );
  for (const batch of batches) {
    for (const file of batch) yield file;
  }
}

export async function createApp({
  dataDir = process.env.TOKEN_LAB_DATA ?? path.join(os.homedir(), '.token-lab'),
  sources = [
    {
      provider: 'codex',
      dir:
        process.env.CODEX_SESSIONS ??
        path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions'),
      files: (d) => walk(d),
      match: (f) => f.endsWith('.jsonl'),
      parse: parseCodex
    },
    {
      provider: 'copilot',
      dir:
        process.env.COPILOT_SESSIONS ??
        path.join(process.env.COPILOT_HOME ?? path.join(os.homedir(), '.copilot'), 'session-state'),
      files: (d) => walk(d),
      match: (f) => path.basename(f) === 'events.jsonl',
      parse: parseCopilot
    },
    {
      provider: 'copilot-chat',
      dir: process.env.VSCODE_STORAGE ?? vscodeDefault(),
      files: (d) => walkVscode(d),
      match: () => true,
      parse: parseVscodeCopilot
    }
  ]
} = {}) {
  const source = sources.map((s) => `${s.provider}: ${s.dir}`).join(' | ');
  await mkdir(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'usage.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, file TEXT, project TEXT, started INTEGER, modified REAL, size INTEGER, events TEXT, quotas TEXT, warnings INTEGER, turns INTEGER, provider TEXT NOT NULL DEFAULT 'codex', title TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS tags(id TEXT PRIMARY KEY, strategy TEXT, task TEXT, outcome TEXT, revision TEXT);`);
  try {
    db.exec("ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'");
  } catch {}
  try {
    db.exec("ALTER TABLE sessions ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  } catch {}
  try {
    db.exec("ALTER TABLE sessions ADD COLUMN branch TEXT NOT NULL DEFAULT ''");
  } catch {}
  const uv = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
  if (uv < 3) {
    db.exec('UPDATE sessions SET modified = -1; PRAGMA user_version = 3;');
  }

  const saved = db.prepare('SELECT modified,size FROM sessions WHERE file=?');
  const up = db.prepare(
    'INSERT INTO sessions(id,file,project,started,modified,size,events,quotas,warnings,turns,provider,title,branch) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET file=excluded.file,project=excluded.project,started=excluded.started,modified=excluded.modified,size=excluded.size,events=excluded.events,quotas=excluded.quotas,warnings=excluded.warnings,turns=excluded.turns,provider=excluded.provider,title=excluded.title,branch=excluded.branch WHERE excluded.modified>=sessions.modified'
  );

  let scanning = false;
  let version = 1;
  let scan = { last: null, error: null, files: 0, changed: 0 };
  const sseClients = new Set();

  function broadcast(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const c of sseClients) {
      try {
        c.res.write(msg);
      } catch {
        sseClients.delete(c);
      }
    }
  }

  async function refresh() {
    if (scanning) return scan;
    scanning = true;
    try {
      let count = 0;
      let changed = 0;
      for (const src of sources) {
        for await (const f of src.files(src.dir)) {
          if (!src.match(f)) continue;
          count++;
          const s = await stat(f);
          const old = saved.get(f);
          if (old && old.modified === s.mtimeMs && old.size === s.size) continue;
          const x = await src.parse(f);
          up.run(
            x.id,
            f,
            x.project,
            x.started,
            s.mtimeMs,
            s.size,
            JSON.stringify(x.events),
            JSON.stringify(x.quotas),
            x.warnings,
            x.turns,
            x.provider ?? src.provider,
            x.title ?? '',
            x.branch ?? ''
          );
          changed++;
        }
      }
      if (changed > 0) version++;
      scan = { last: new Date().toISOString(), error: null, files: count, changed };
      if (changed > 0)
        broadcast('update', { version, changed, scan: { ...scan, scanning: false, source } });
      else broadcast('scan', { version, changed: 0, scan: { ...scan, scanning: false, source } });
    } catch (e) {
      scan.error = e.message;
    } finally {
      scanning = false;
    }
    return scan;
  }

  const rows = () =>
    db
      .prepare(
        'SELECT s.id,s.file,s.provider,s.project,s.title,s.branch,s.started,s.events,s.quotas,s.warnings,s.turns,t.strategy,t.task,t.outcome,t.revision FROM sessions s LEFT JOIN tags t ON s.id=t.id ORDER BY started DESC'
      )
      .all()
      .map((r) => ({
        ...r,
        events: JSON.parse(r.events),
        quotas: JSON.parse(r.quotas),
        revision: r.revision ? JSON.parse(r.revision) : null
      }));

  const assets = {
    '/': 'index.html',
    '/app.js': 'app.js',
    '/analytics.js': 'analytics.js',
    '/style.css': 'style.css'
  };

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      const host = req.headers.host ?? '';
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host))
        return json(res, { error: 'Local access only' }, 403);
      if (req.method === 'POST' && req.headers.origin && req.headers.origin !== `http://${host}`)
        return json(res, { error: 'Invalid origin' }, 403);

      if (req.method === 'GET' && u.pathname === '/api/data') {
        return json(res, { sessions: rows(), scan: { ...scan, scanning, source }, version });
      }
      if (req.method === 'GET' && u.pathname === '/api/session/preview') {
        const id = u.searchParams.get('id') || '';
        const row = db
          .prepare('SELECT id,file,provider,title,branch FROM sessions WHERE id=?')
          .get(id);
        if (!row) return json(res, { error: 'Unknown session' }, 404);
        const p = await previewSession(row.file, row.provider);
        return json(res, {
          id: row.id,
          file: row.file,
          provider: row.provider,
          ...p,
          title: p.title || row.title || '',
          branch: p.branch || row.branch || ''
        });
      }
      if (req.method === 'GET' && u.pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive'
        });
        const client = { res, live: u.searchParams.get('live') === '1' };
        sseClients.add(client);
        res.write(
          `event: ready\ndata: ${JSON.stringify({ version, scan: { ...scan, scanning, source } })}\n\n`
        );
        const cleanup = () => sseClients.delete(client);
        req.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }
      if (req.method === 'POST' && u.pathname === '/api/refresh') {
        await refresh();
        return json(res, { ...scan, version });
      }
      if (req.method === 'POST' && u.pathname === '/api/tag') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 20000) return json(res, { error: 'Payload too large' }, 413);
        }
        const b = JSON.parse(body);
        const s = db.prepare('SELECT project FROM sessions WHERE id=?').get(b.id);
        if (!s) return json(res, { error: 'Unknown session' }, 404);
        const old = db.prepare('SELECT revision FROM tags WHERE id=?').get(b.id);
        const revision = b.capture
          ? JSON.stringify(await fingerprint(s.project))
          : (old?.revision ?? null);
        db.prepare(
          'INSERT INTO tags VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET strategy=excluded.strategy,task=excluded.task,outcome=excluded.outcome,revision=excluded.revision'
        ).run(
          b.id,
          String(b.strategy ?? '')
            .trim()
            .slice(0, 200),
          String(b.task ?? '')
            .trim()
            .slice(0, 200),
          ['pass', 'fail', 'unknown'].includes(b.outcome) ? b.outcome : 'unknown',
          revision
        );
        version++;
        broadcast('update', { version, changed: 1, scan: { ...scan, scanning, source } });
        return json(res, { ok: true, version });
      }
      if (req.method === 'GET' && u.pathname === '/favicon.ico') {
        const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#13181c"/><circle cx="16" cy="16" r="7" fill="#8fe8ad"/></svg>`;
        res.writeHead(200, {
          'content-type': 'image/svg+xml',
          'cache-control': 'public, max-age=86400'
        });
        return res.end(icon);
      }
      if (req.method === 'GET' && assets[u.pathname]) {
        const f = assets[u.pathname];
        res.writeHead(200, {
          'content-type': f.endsWith('.js')
            ? 'text/javascript; charset=utf-8'
            : f.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy':
            "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"
        });
        return res.end(await readFile(path.join(root, 'public', f)));
      }
      return json(res, { error: 'Not found' }, 404);
    } catch (e) {
      json(res, { error: e.message }, 500);
    }
  });

  let tick = 0;
  const pollTimer = setInterval(() => {
    tick++;
    const hasLive = [...sseClients].some((c) => c.live);
    if (hasLive || tick % 5 === 0) void refresh();
  }, 3000);
  pollTimer.unref();

  const pingTimer = setInterval(() => {
    for (const c of sseClients) {
      try {
        c.res.write(': ping\n\n');
      } catch {
        sseClients.delete(c);
      }
    }
  }, 25000);
  pingTimer.unref();

  function close() {
    clearInterval(pollTimer);
    clearInterval(pingTimer);
    for (const c of sseClients) {
      try {
        c.res.end();
      } catch {}
    }
    sseClients.clear();
    db.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, refresh, close, source, sseClients };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = await createApp();
  app.server.listen(Number(process.env.PORT ?? 4317), '127.0.0.1', () => {
    console.log(`Token Lab: http://localhost:${app.server.address().port} | ${app.source}`);
  });
  void app.refresh();
}
