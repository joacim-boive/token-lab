import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  fingerprint,
  loadCursorSessions,
  parseCodex,
  parseCopilot,
  parseFreehand,
  parseVscodeCopilot,
  walkFreehand,
  previewSession,
  readSessionAttachment,
  walk
} from './collector.mjs';
import { inspectConfigContext } from './config-context.mjs';
import {
  appendRepeatRound,
  createExperimentRecord,
  createExperimentRunner,
  deleteExperiment,
  getExperiment,
  getExperimentRun,
  getRepoPrefs,
  initExperimentSchema,
  listExperiments,
  lookupBranchHistory,
  normalizeExperimentSpec,
  rateExperimentRun,
  resolveBaseCommit,
  resolveBinaries,
  startExperimentRecord,
  updateExperimentRecord
} from './runner.mjs';
import {
  detectRepoScripts,
  inspectTarget,
  listLocalBranches,
  listPullRequests,
  listTrackedGitRepos,
  resolveGitRoot,
  resolveScmBinaries
} from './scm.mjs';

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
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(x));
};

async function readJsonBody(req, maxBytes = 64000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
  }
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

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
  runnerBins = {},
  scmBins = {},
  killGraceMs = 4000,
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
    },
    {
      provider: 'freehand',
      dir:
        process.env.FREEHAND_SESSIONS ??
        path.join(process.env.FREEHAND_HOME ?? path.join(os.homedir(), '.freehand'), 'sessions'),
      files: (d) => walkFreehand(d),
      match: () => true,
      parse: parseFreehand
    }
  ],
  cursorState = null,
  watchPublic = false,
  publicDir = path.join(root, 'public'),
  dbSyncIntervalMs = 1000
} = {}) {
  const source = [
    sources.map((s) => `${s.provider}: ${s.dir}`).join(' | '),
    cursorState ? `cursor: ${cursorState}` : ''
  ]
    .filter(Boolean)
    .join(' | ');
  await mkdir(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'usage.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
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
    db.exec('UPDATE sessions SET modified = -1;');
  } else if (uv < 6) {
    db.exec("UPDATE sessions SET modified = -1 WHERE provider IN ('copilot', 'copilot-chat');");
  }
  initExperimentSchema(db);
  if (uv < 6) {
    db.exec('PRAGMA user_version = 6;');
  }

  const saved = db.prepare('SELECT modified,size FROM sessions WHERE file=?');
  const up = db.prepare(
    "INSERT INTO sessions(id,file,project,started,modified,size,events,quotas,warnings,turns,provider,title,branch) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET file=excluded.file,project=excluded.project,started=excluded.started,modified=excluded.modified,size=excluded.size,events=excluded.events,quotas=excluded.quotas,warnings=excluded.warnings,turns=excluded.turns,provider=excluded.provider,title=excluded.title,branch=COALESCE(NULLIF(excluded.branch,''),sessions.branch) WHERE excluded.modified>=sessions.modified"
  );

  const bootId = randomUUID();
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

  const bins = resolveBinaries(runnerBins);
  const resolvedScmBins = resolveScmBinaries({ git: bins.git, ...scmBins });
  const expRunner = createExperimentRunner(db, {
    emit: (ev) => broadcast('experiment', ev),
    bins,
    killGraceMs
  });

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
      let cursorError = null;
      if (cursorState) {
        try {
          const cursor = loadCursorSessions(cursorState, (file, modified) => {
            const old = saved.get(file);
            return !!(old && old.modified === modified);
          });
          count += cursor.scanned;
          for (const x of cursor.sessions) {
            up.run(
              x.id,
              x.file,
              x.project,
              x.started,
              x.modified,
              x.size,
              JSON.stringify(x.events),
              JSON.stringify(x.quotas),
              x.warnings,
              x.turns,
              x.provider,
              x.title ?? '',
              x.branch ?? ''
            );
            changed++;
          }
        } catch (e) {
          cursorError = e instanceof Error ? e.message : String(e);
        }
      }
      if (changed > 0) version++;
      scan = {
        last: new Date().toISOString(),
        error: cursorError,
        files: count,
        changed
      };
      if (changed > 0)
        broadcast('update', {
          version,
          changed,
          scan: { ...scan, scanning: false, source }
        });
      else
        broadcast('scan', {
          version,
          changed: 0,
          scan: { ...scan, scanning: false, source }
        });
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
    '/combo.js': 'combo.js',
    '/experiments.js': 'experiments.js',
    '/style.css': 'style.css'
  };
  const assetNames = new Set(Object.values(assets));

  let reloadTimer = null;
  const changedAssets = new Set();
  const publicWatcher = watchPublic
    ? watch(publicDir, (_event, filename) => {
        if (filename && !assetNames.has(String(filename))) return;
        changedAssets.add(filename ? String(filename) : '*');
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          const files = [...changedAssets];
          changedAssets.clear();
          const cssOnly = files.length > 0 && files.every((f) => f.endsWith('.css'));
          broadcast('reload', { files, cssOnly });
        }, 80);
      })
    : null;
  publicWatcher?.on('error', () => {});

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      const host = req.headers.host ?? '';
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host))
        return json(res, { error: 'Local access only' }, 403);
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        req.headers.origin &&
        req.headers.origin !== `http://${host}`
      )
        return json(res, { error: 'Invalid origin' }, 403);

      if (req.method === 'GET' && u.pathname === '/api/data') {
        return json(res, {
          sessions: rows(),
          scan: { ...scan, scanning, source },
          version
        });
      }
      if (req.method === 'GET' && u.pathname === '/api/session/attachment') {
        const id = u.searchParams.get('id') || '';
        const attRaw = u.searchParams.get('att');
        const attIndex = attRaw !== null && /^\d+$/.test(attRaw) ? Number(attRaw) : -1;
        if (attIndex < 0) return json(res, { error: 'Invalid attachment index' }, 400);
        const row = db.prepare('SELECT id,file,provider FROM sessions WHERE id=?').get(id);
        if (!row) return json(res, { error: 'Unknown session' }, 404);
        const att = await readSessionAttachment(row.file, row.provider, attIndex);
        if (!att) return json(res, { error: 'Attachment unavailable' }, 404);
        res.writeHead(200, {
          'content-type': att.mimeType,
          'content-length': att.buffer.length,
          'cache-control': 'private, max-age=300',
          'x-content-type-options': 'nosniff'
        });
        return res.end(att.buffer);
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
          `event: ready\ndata: ${JSON.stringify({ bootId, version, scan: { ...scan, scanning, source } })}\n\n`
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
        const b = await readJsonBody(req, 20000);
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
        broadcast('update', {
          version,
          changed: 1,
          scan: { ...scan, scanning, source }
        });
        return json(res, { ok: true, version });
      }
      if (req.method === 'GET' && u.pathname === '/api/scm/repos') {
        const repos = await listTrackedGitRepos(db, resolvedScmBins.git);
        return json(res, { repos });
      }
      if (req.method === 'GET' && u.pathname === '/api/scm/scripts') {
        const repoParam = u.searchParams.get('repo') || '';
        if (!repoParam.trim()) return json(res, { error: 'repo query param required' }, 400);
        try {
          const repoDir = await resolveGitRoot(repoParam, resolvedScmBins.git).catch(() =>
            path.resolve(repoParam)
          );
          const scriptsInfo = await detectRepoScripts(repoDir).catch(() => ({
            packageManager: null,
            workspaces: [],
            scripts: []
          }));
          return json(res, {
            repo: repoDir,
            prefs: getRepoPrefs(db, repoDir),
            packageManager: scriptsInfo.packageManager,
            workspaces: scriptsInfo.workspaces,
            scripts: scriptsInfo.scripts
          });
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      if (req.method === 'GET' && u.pathname === '/api/scm/branches') {
        const repoParam = u.searchParams.get('repo') || '';
        if (!repoParam.trim()) return json(res, { error: 'repo query param required' }, 400);
        try {
          const resBranches = await listLocalBranches(repoParam, { bins: resolvedScmBins });
          const scriptsInfo = await detectRepoScripts(resBranches.repo).catch(() => ({
            packageManager: null,
            workspaces: [],
            scripts: []
          }));
          return json(res, {
            ...resBranches,
            prefs: getRepoPrefs(db, resBranches.repo),
            packageManager: scriptsInfo.packageManager,
            workspaces: scriptsInfo.workspaces,
            scripts: scriptsInfo.scripts
          });
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      if (req.method === 'GET' && u.pathname === '/api/scm/prs') {
        const repoParam = u.searchParams.get('repo') || '';
        const statusParam = u.searchParams.get('status') || 'all';
        if (!repoParam.trim()) return json(res, { error: 'repo query param required' }, 400);
        try {
          const data = await listPullRequests(repoParam, {
            bins: resolvedScmBins,
            status: statusParam
          });
          return json(res, data);
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      if (req.method === 'POST' && u.pathname === '/api/experiments/inspect') {
        const b = await readJsonBody(req, 32000);
        try {
          const inspected = await inspectTarget(b.repo, {
            kind: b.kind === 'pr' ? 'pr' : 'branch',
            prId: b.prId,
            branch: b.branch,
            baseBranch: b.baseBranch,
            bins: resolvedScmBins
          });
          return json(res, {
            ...inspected,
            prefs: getRepoPrefs(db, inspected.repo),
            history: lookupBranchHistory(db, inspected.repo, inspected.sourceBranch)
          });
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      if (req.method === 'POST' && u.pathname === '/api/experiments/synthesize-spec') {
        const b = await readJsonBody(req, 512000);
        try {
          const out = await expRunner.synthesizeSpec(
            {
              title: b.title,
              description: b.description,
              commitMessages: b.commitMessages,
              diffPatch: b.diffPatch
            },
            { agent: b.agent || 'copilot', model: b.model || '' }
          );
          return json(res, out);
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      if (req.method === 'GET' && u.pathname === '/api/experiments/capabilities') {
        return json(
          res,
          await expRunner.capabilities({ refresh: u.searchParams.get('refresh') === '1' })
        );
      }
      if (req.method === 'GET' && u.pathname === '/api/experiments/config-context') {
        const repo = u.searchParams.get('repo') || '';
        const baseRef = u.searchParams.get('baseRef') || 'HEAD';
        try {
          const ctx = await inspectConfigContext(repo, { baseRef });
          return json(res, ctx);
        } catch (err) {
          return json(res, { error: err.message || 'Failed to inspect config context' }, 400);
        }
      }
      if (req.method === 'GET' && u.pathname === '/api/experiments') {
        return json(res, {
          experiments: listExperiments(db),
          activeId: expRunner.activeId(),
          liveRuns: expRunner.listLiveRuns()
        });
      }
      if (req.method === 'DELETE' && u.pathname === '/api/experiments') {
        const body = await readJsonBody(req);
        const ids = [
          ...new Set(
            (Array.isArray(body?.ids) ? body.ids : [])
              .map((id) => String(id || '').trim())
              .filter(Boolean)
          )
        ];
        if (!ids.length) return json(res, { error: 'ids array required' }, 400);
        const deleted = [];
        for (const expId of ids) {
          await expRunner.cancel(expId);
          if (deleteExperiment(db, expId)) deleted.push(expId);
        }
        if (deleted.length) {
          broadcast('experiment', {
            kind: 'experiment_deleted',
            experimentIds: deleted
          });
        }
        return json(res, { ok: true, deleted });
      }
      if (req.method === 'POST' && u.pathname === '/api/experiments') {
        const raw = await readJsonBody(req, 512000);
        let spec;
        let baseSha;
        try {
          if (raw.mode === 'replay' && raw.source && !raw.source.diffPatch) {
            const inspected = await inspectTarget(raw.repo, {
              kind: raw.source.kind === 'pr' ? 'pr' : 'branch',
              prId: raw.source.prId,
              branch: raw.source.sourceBranch || raw.source.branch,
              baseBranch: raw.source.targetBranch || raw.baseRef,
              bins: resolvedScmBins
            });
            raw.baseRef = raw.baseRef || inspected.baseSha;
            raw.source = {
              ...raw.source,
              provider: inspected.provider,
              prId: inspected.pr?.id || raw.source.prId || '',
              prUrl: inspected.pr?.url || raw.source.prUrl || '',
              prTitle: inspected.pr?.title || raw.source.prTitle || '',
              sourceBranch: inspected.sourceBranch,
              targetBranch: inspected.targetBranch,
              targetSha: inspected.targetSha,
              changedFiles: inspected.changedFiles,
              testFiles: inspected.testFiles,
              deletedTestFiles: inspected.deletedTestFiles,
              diffFiles: inspected.diffFiles,
              diffAdded: inspected.diffAdded,
              diffDeleted: inspected.diffDeleted,
              diffPatch: inspected.diffPatch
            };
          }
          spec = normalizeExperimentSpec(raw);
          baseSha = await resolveBaseCommit(spec.repo, spec.baseRef, bins.git);
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
        const shouldStart = raw.start !== false && raw.draft !== true;
        const exp = createExperimentRecord(db, spec, baseSha, {
          status: shouldStart ? 'queued' : 'draft'
        });
        broadcast('experiment', {
          kind: 'experiment_created',
          experimentId: exp.id
        });
        if (shouldStart) void expRunner.enqueue(exp.id);
        return json(res, { experiment: exp }, 201);
      }
      const runRateMatch = /^\/api\/experiments\/runs\/([^/]+)\/rate$/.exec(u.pathname);
      if (req.method === 'POST' && runRateMatch) {
        const b = await readJsonBody(req, 20000);
        const runId = decodeURIComponent(runRateMatch[1]);
        const updated = rateExperimentRun(db, runId, {
          humanScore: b.humanScore,
          humanNotes: b.humanNotes
        });
        if (!updated) return json(res, { error: 'Unknown run' }, 404);
        broadcast('experiment', {
          kind: 'run_rated',
          experimentId: updated.experiment_id,
          runId: updated.id
        });
        return json(res, { run: updated });
      }
      const runLiveMatch = /^\/api\/experiments\/runs\/([^/]+)\/live$/.exec(u.pathname);
      if (req.method === 'GET' && runLiveMatch) {
        const runId = decodeURIComponent(runLiveMatch[1]);
        const includeDiff = u.searchParams.get('diff') !== '0';
        const live = await expRunner.getLiveRun(runId, { includeDiff });
        if (live) return json(res, live);
        const run = getExperimentRun(db, runId);
        if (!run) return json(res, { error: 'Unknown run' }, 404);
        return json(res, { live: false, run });
      }
      const runGetMatch = /^\/api\/experiments\/runs\/([^/]+)$/.exec(u.pathname);
      if (req.method === 'GET' && runGetMatch) {
        const run = getExperimentRun(db, decodeURIComponent(runGetMatch[1]));
        if (!run) return json(res, { error: 'Unknown run' }, 404);
        return json(res, { run });
      }
      const expActionMatch = /^\/api\/experiments\/([^/]+)\/(start|cancel|rerun|judge|arena)$/.exec(
        u.pathname
      );
      if (req.method === 'POST' && expActionMatch) {
        const expId = decodeURIComponent(expActionMatch[1]);
        const action = expActionMatch[2];
        if (!getExperiment(db, expId)) return json(res, { error: 'Unknown experiment' }, 404);
        if (action === 'start') {
          const b = await readJsonBody(req, 20000);
          try {
            const exp = startExperimentRecord(db, expId, { reset: Boolean(b?.reset) });
            broadcast('experiment', {
              kind: 'experiment_queued',
              experimentId: expId
            });
            void expRunner.enqueue(expId);
            return json(res, { experiment: exp });
          } catch (err) {
            return json(res, { error: err.message }, err.status || 400);
          }
        }
        if (action === 'cancel') {
          const cancelled = await expRunner.cancel(expId);
          return json(res, { ok: true, cancelled });
        }
        if (action === 'rerun') {
          const exp = appendRepeatRound(db, expId);
          broadcast('experiment', {
            kind: 'experiment_queued',
            experimentId: expId
          });
          void expRunner.enqueue(expId);
          return json(res, { experiment: exp });
        }
        if (action === 'arena') {
          const b = await readJsonBody(req, 20000);
          try {
            const arenaResult = await expRunner.runArena(expId, b);
            return json(res, { ok: true, arenaResult });
          } catch (err) {
            return json(res, { error: err.message }, 400);
          }
        }
        const b = await readJsonBody(req, 20000);
        try {
          const results = await expRunner.judgeExperiment(expId, b);
          return json(res, { ok: true, results });
        } catch (err) {
          return json(res, { error: err.message }, 400);
        }
      }
      const expIdMatch = /^\/api\/experiments\/([^/]+)$/.exec(u.pathname);
      if (expIdMatch) {
        const expId = decodeURIComponent(expIdMatch[1]);
        if (req.method === 'GET') {
          const exp = getExperiment(db, expId);
          if (!exp) return json(res, { error: 'Unknown experiment' }, 404);
          return json(res, {
            experiment: exp,
            activeId: expRunner.activeId(),
            liveRuns: expRunner.listLiveRuns(expId)
          });
        }
        if (req.method === 'PUT' || req.method === 'PATCH') {
          const existing = getExperiment(db, expId);
          if (!existing) return json(res, { error: 'Unknown experiment' }, 404);
          if (
            expRunner.activeId() === expId ||
            existing.status === 'running' ||
            existing.status === 'queued'
          ) {
            return json(
              res,
              { error: 'Cannot edit a running or queued experiment; stop it first' },
              409
            );
          }
          const raw = await readJsonBody(req, 512000);
          const rerun = Boolean(raw.rerun);
          raw.mode = raw.mode || existing.mode;
          if (raw.verifyRetries === undefined) raw.verifyRetries = existing.verify_retries;
          let spec;
          let baseSha;
          try {
            if (raw.mode === 'replay' && raw.source && !raw.source.diffPatch) {
              const sameTarget =
                existing.mode === 'replay' &&
                raw.repo &&
                path.resolve(String(raw.repo)) === path.resolve(existing.repo) &&
                String(raw.source.sourceBranch || '') ===
                  String(existing.source?.sourceBranch || '') &&
                String(raw.source.targetSha || '') === String(existing.source?.targetSha || '');
              const hasExistingRef = Boolean(existing.runs?.some((r) => r.is_reference));
              const needInspect =
                !sameTarget || (rerun && raw.source.includeOriginal !== false && !hasExistingRef);
              if (needInspect) {
                const inspected = await inspectTarget(raw.repo, {
                  kind: raw.source.kind === 'pr' ? 'pr' : 'branch',
                  prId: raw.source.prId,
                  branch: raw.source.sourceBranch || raw.source.branch,
                  baseBranch: raw.source.targetBranch || raw.baseRef,
                  bins: resolvedScmBins
                });
                raw.baseRef = raw.baseRef || inspected.baseSha;
                raw.source = {
                  ...raw.source,
                  provider: inspected.provider,
                  prId: inspected.pr?.id || raw.source.prId || '',
                  prUrl: inspected.pr?.url || raw.source.prUrl || '',
                  prTitle: inspected.pr?.title || raw.source.prTitle || '',
                  sourceBranch: inspected.sourceBranch,
                  targetBranch: inspected.targetBranch,
                  targetSha: inspected.targetSha,
                  changedFiles: inspected.changedFiles,
                  testFiles: inspected.testFiles,
                  deletedTestFiles: inspected.deletedTestFiles,
                  diffFiles: inspected.diffFiles,
                  diffAdded: inspected.diffAdded,
                  diffDeleted: inspected.diffDeleted,
                  diffPatch: inspected.diffPatch
                };
              } else {
                raw.baseRef = raw.baseRef || existing.base_ref;
                raw.source = {
                  ...existing.source,
                  ...raw.source
                };
              }
            }
            spec = normalizeExperimentSpec(raw);
            if (!rerun && spec.repo === existing.repo && spec.baseRef === existing.base_ref) {
              baseSha = existing.base_sha;
            } else {
              baseSha = await resolveBaseCommit(spec.repo, spec.baseRef, bins.git);
            }
          } catch (err) {
            return json(res, { error: err.message }, 400);
          }
          const exp = updateExperimentRecord(db, expId, spec, baseSha, { rerun });
          broadcast('experiment', {
            kind: rerun ? 'experiment_queued' : 'experiment_updated',
            experimentId: exp.id
          });
          if (rerun) void expRunner.enqueue(exp.id);
          return json(res, { experiment: exp });
        }
        if (req.method === 'DELETE') {
          await expRunner.cancel(expId);
          const ok = deleteExperiment(db, expId);
          if (!ok) return json(res, { error: 'Unknown experiment' }, 404);
          broadcast('experiment', {
            kind: 'experiment_deleted',
            experimentId: expId
          });
          return json(res, { ok: true });
        }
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
        return res.end(await readFile(path.join(publicDir, f)));
      }
      return json(res, { error: 'Not found' }, 404);
    } catch (e) {
      json(res, { error: e.message }, e.status || 500);
    }
  });

  let lastDataVersion = db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
  const dbSyncTimer =
    dbSyncIntervalMs > 0
      ? setInterval(() => {
          if (!sseClients.size) return;
          try {
            const dv = db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
            if (dv !== lastDataVersion) {
              lastDataVersion = dv;
              broadcast('experiment', { kind: 'external_sync' });
            }
          } catch {}
        }, dbSyncIntervalMs)
      : null;
  dbSyncTimer?.unref();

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

  async function close() {
    if (dbSyncTimer) clearInterval(dbSyncTimer);
    clearInterval(pollTimer);
    clearInterval(pingTimer);
    clearTimeout(reloadTimer);
    publicWatcher?.close();
    await expRunner.close();
    for (const c of sseClients) {
      try {
        c.res.end();
      } catch {}
    }
    sseClients.clear();
    db.close();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return { server, refresh, close, source, sseClients, runner: expRunner, bootId };
}

const DEFAULT_PORT = 4317;
const PORT_ATTEMPTS = 100;

export function listenOnFreePort(server, preferredPort, host = '127.0.0.1') {
  const start = Number(preferredPort);
  if (!Number.isInteger(start) || start < 0 || start > 65535) {
    return Promise.reject(new Error(`Invalid port: ${preferredPort}`));
  }

  return new Promise((resolve, reject) => {
    const attempt = (port, remaining) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && remaining > 1 && port > 0 && port < 65535) {
          attempt(port + 1, remaining - 1);
          return;
        }
        if (err.code === 'EADDRINUSE') {
          reject(new Error(`No free port found from ${start} through ${port}`));
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    attempt(start, PORT_ATTEMPTS);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const cursorStateDefault = () =>
  process.platform === 'darwin'
    ? path.join(
        os.homedir(),
        'Library',
        'Application Support',
        'Cursor',
        'User',
        'globalStorage',
        'state.vscdb'
      )
    : process.platform === 'win32'
      ? path.join(
          process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
          'Cursor',
          'User',
          'globalStorage',
          'state.vscdb'
        )
      : path.join(os.homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');

if (isMain) {
  const app = await createApp({
    cursorState: process.env.CURSOR_STATE ?? cursorStateDefault(),
    watchPublic: process.env.TOKEN_LAB_NO_WATCH !== '1'
  });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  const preferred = process.env.PORT === undefined ? DEFAULT_PORT : Number(process.env.PORT);
  try {
    const port = await listenOnFreePort(app.server, preferred);
    const moved = port === preferred ? '' : ` (${preferred} was in use)`;
    console.log(`Token Lab: http://localhost:${port}${moved} | ${app.source}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
  void app.refresh();
}
