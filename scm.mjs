import { execFile } from 'node:child_process';
import { access, constants as fsConstants, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_DIFF_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;

function capText(str, maxBytes = MAX_DIFF_BYTES) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  return buf.subarray(0, maxBytes).toString('utf8') + '\n…[truncated]';
}

function safeRef(ref) {
  const s = String(ref ?? '').trim();
  if (!s || s.startsWith('-') || /[\0\r\n]/.test(s)) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
  return s;
}

function stripRefsHeads(ref) {
  return String(ref ?? '').replace(/^refs\/heads\//, '');
}

export function resolveScmBinaries(overrides = {}) {
  return {
    git: overrides.git || process.env.TOKEN_LAB_GIT_BIN || 'git',
    gh: overrides.gh || process.env.TOKEN_LAB_GH_BIN || 'gh',
    az: overrides.az || process.env.TOKEN_LAB_AZ_BIN || 'az'
  };
}

export function parseRemoteUrl(rawUrl) {
  const url = String(rawUrl ?? '').trim();
  if (!url) return { provider: 'git', remoteUrl: '' };

  // Azure DevOps HTTPS: https://[user@]dev.azure.com/{org}/{project}/_git/{repo}
  const azdoHttps =
    /^https?:\/\/(?:[^/@]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i.exec(
      url
    );
  if (azdoHttps) {
    const [, org, project, repo] = azdoHttps;
    return {
      provider: 'azdo',
      org: decodeURIComponent(org),
      orgUrl: `https://dev.azure.com/${org}`,
      project: decodeURIComponent(project),
      repo: decodeURIComponent(repo),
      remoteUrl: url
    };
  }

  // Azure DevOps SSH: git@ssh.dev.azure.com:v3/{org}/{project}/{repo}
  const azdoSsh =
    /^(?:[^@]+@)?ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/([^/?#]+?)(?:\.git)?$/i.exec(url);
  if (azdoSsh) {
    const [, org, project, repo] = azdoSsh;
    return {
      provider: 'azdo',
      org: decodeURIComponent(org),
      orgUrl: `https://dev.azure.com/${org}`,
      project: decodeURIComponent(project),
      repo: decodeURIComponent(repo),
      remoteUrl: url
    };
  }

  // Legacy Azure DevOps visualstudio.com HTTPS
  const vstsHttps =
    /^https?:\/\/([^/.]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i.exec(
      url
    );
  if (vstsHttps) {
    const [, org, project, repo] = vstsHttps;
    return {
      provider: 'azdo',
      org: decodeURIComponent(org),
      orgUrl: `https://dev.azure.com/${org}`,
      project: decodeURIComponent(project),
      repo: decodeURIComponent(repo),
      remoteUrl: url
    };
  }

  // Legacy Azure DevOps visualstudio.com SSH
  const vstsSsh =
    /^(?:[^@]+@)?vs-ssh\.visualstudio\.com:v3\/([^/]+)\/([^/]+)\/([^/?#]+?)(?:\.git)?$/i.exec(url);
  if (vstsSsh) {
    const [, org, project, repo] = vstsSsh;
    return {
      provider: 'azdo',
      org: decodeURIComponent(org),
      orgUrl: `https://dev.azure.com/${org}`,
      project: decodeURIComponent(project),
      repo: decodeURIComponent(repo),
      remoteUrl: url
    };
  }

  // GitHub HTTPS or SSH
  const ghHttps = /^https?:\/\/(?:[^/@]+@)?github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(
    url
  );
  if (ghHttps) {
    return {
      provider: 'github',
      owner: ghHttps[1],
      repo: ghHttps[2],
      remoteUrl: url
    };
  }
  const ghSsh = /^(?:git@)?github\.com:([^/]+)\/([^/?#]+?)(?:\.git)?$/i.exec(url);
  if (ghSsh) {
    return {
      provider: 'github',
      owner: ghSsh[1],
      repo: ghSsh[2],
      remoteUrl: url
    };
  }

  return { provider: 'git', remoteUrl: url };
}

export function isTestFile(filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/');
  if (!p) return false;
  if (/(^|\/)(__tests__|tests?|e2e|playwright|cypress|specs?)\//i.test(p)) return true;
  if (/\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$/i.test(p)) return true;
  if (/(_test|\.test)\.(py|go|rs|rb|cs|java|kt)$/i.test(p)) return true;
  if (/(^|\/)test_[^/]+\.py$/i.test(p)) return true;
  return false;
}

async function runCmd(bin, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return execFileAsync(bin, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 12 * 1024 * 1024
  });
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function resolveGitRoot(repoPath, gitBin = 'git') {
  const abs = path.resolve(String(repoPath ?? '').trim());
  const st = await stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`Repository directory not found: ${abs}`);
  try {
    const { stdout } = await runCmd(gitBin, ['-C', abs, 'rev-parse', '--show-toplevel']);
    return stdout.trim();
  } catch (e) {
    throw new Error(`Not a git repository: ${abs}`, { cause: e });
  }
}

async function detectDefaultBranch(repoPath, gitBin) {
  try {
    const { stdout } = await runCmd(gitBin, [
      '-C',
      repoPath,
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD'
    ]);
    const ref = stdout.trim().replace(/^origin\//, '');
    if (ref) return ref;
  } catch {}
  for (const candidate of ['main', 'master', 'develop']) {
    try {
      await runCmd(gitBin, ['-C', repoPath, 'rev-parse', '--verify', `refs/heads/${candidate}`]);
      return candidate;
    } catch {}
  }
  try {
    const { stdout } = await runCmd(gitBin, ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD']);
    const cur = stdout.trim();
    if (cur && cur !== 'HEAD') return cur;
  } catch {}
  return 'HEAD';
}

async function isExecutableFile(p) {
  try {
    const st = await stat(p);
    if (!st.isFile()) return false;
    await access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function probeBin(bin) {
  const name = String(bin ?? '').trim();
  if (!name) return false;
  const isWin = process.platform === 'win32';
  const exts =
    isWin && !path.extname(name)
      ? ['', ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
      : [''];

  if (name.includes('/') || name.includes('\\')) {
    for (const ext of exts) {
      if (await isExecutableFile(`${name}${ext}`)) return true;
    }
    return false;
  }

  const dirs = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      if (await isExecutableFile(path.join(dir, `${name}${ext}`))) return true;
    }
  }
  return false;
}

export async function detectScm(repoPath, binOverrides = {}) {
  const bins = resolveScmBinaries(binOverrides);
  const root = await resolveGitRoot(repoPath, bins.git);
  let remoteUrl = '';
  try {
    const { stdout } = await runCmd(bins.git, ['-C', root, 'remote', 'get-url', 'origin']);
    remoteUrl = stdout.trim();
  } catch {}
  const remote = parseRemoteUrl(remoteUrl);
  const defaultBranch = await detectDefaultBranch(root, bins.git);

  let cliAvailable = true;
  let hint = '';
  if (remote.provider === 'azdo') {
    cliAvailable = await probeBin(bins.az);
    if (!cliAvailable) {
      hint =
        'Azure CLI (az) not found — install az + azure-devops extension, or use Local Branches.';
    }
  } else if (remote.provider === 'github') {
    cliAvailable = await probeBin(bins.gh);
    if (!cliAvailable) {
      hint = 'GitHub CLI (gh) not found — install gh, or use Local Branches.';
    }
  }

  return {
    repo: root,
    provider: remote.provider,
    defaultBranch,
    remote,
    cliAvailable,
    hint
  };
}

const SKIP_WORKSPACE_DIRS = new Set([
  'node_modules',
  '.git',
  '.pnpm-store',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.nuxt',
  '.vite'
]);

const SKIP_NESTED_SCAN_DIRS = new Set([
  ...SKIP_WORKSPACE_DIRS,
  'public',
  'static',
  'scripts',
  'test',
  'tests',
  '__tests__',
  'e2e',
  'playwright',
  'fixtures',
  '__fixtures__',
  'vendor',
  'target',
  'bin',
  'obj',
  'docs',
  'examples'
]);

const MAX_WORKSPACE_PACKAGES = 200;

function shellArg(s) {
  const str = String(s ?? '');
  return /^[a-zA-Z0-9_@./:+-]+$/.test(str) ? str : `'${str.replace(/'/g, "'\\''")}'`;
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return s;
}

function splitYamlFlowItems(inner) {
  const items = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      const val = unquoteYamlScalar(cur);
      if (val) items.push(val);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = unquoteYamlScalar(cur);
  if (tail) items.push(tail);
  return items;
}

export function parsePnpmWorkspacePackages(yamlText) {
  const lines = String(yamlText ?? '').split(/\r?\n/);
  const patterns = [];
  let inPackages = false;

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;

    if (!inPackages) {
      const top = /^packages\s*:(.*)$/.exec(cleaned);
      if (!top) continue;
      const rest = top[1].trim();
      if (rest.startsWith('[') && rest.endsWith(']')) {
        return splitYamlFlowItems(rest.slice(1, -1));
      }
      if (!rest) inPackages = true;
      continue;
    }

    const item = /^\s*-\s+(.+)$/.exec(cleaned);
    if (item) {
      const val = unquoteYamlScalar(item[1]);
      if (val) patterns.push(val);
      continue;
    }
    if (!/^\s/.test(cleaned)) break;
  }

  return patterns;
}

function normalizeWorkspacePattern(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  const negated = s.startsWith('!');
  if (negated) s = s.slice(1).trim();
  s = s.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s || s === '.') return null;
  return { negated, pattern: s };
}

function segmentGlobToRegExp(seg) {
  const escaped = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
}

function globToRegExp(pattern) {
  const parts = pattern.split('/');
  let re = '^';
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === '**') {
      if (i === 0 && parts.length === 1) {
        re += '.*';
      } else if (i === 0) {
        re += '(?:.*/)?';
      } else if (i === parts.length - 1) {
        re += '(?:/.*)?';
      } else {
        re += '(?:/|/.+/)';
      }
    } else {
      if (i > 0 && parts[i - 1] !== '**') re += '/';
      re += seg
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]');
    }
  }
  re += '$';
  return new RegExp(re);
}

async function expandWorkspacePatterns(repoPath, rawPatterns) {
  const positives = [];
  const negatives = [];
  for (const raw of rawPatterns || []) {
    const parsed = normalizeWorkspacePattern(raw);
    if (!parsed) continue;
    if (parsed.negated) negatives.push(globToRegExp(parsed.pattern));
    else positives.push(parsed.pattern);
  }
  if (!positives.length) return [];

  const matched = new Set();

  async function walkSegments(absDir, relDir, segments, idx, depth) {
    if (matched.size >= MAX_WORKSPACE_PACKAGES || depth > 6) return;
    if (idx >= segments.length) {
      if (relDir && !negatives.some((re) => re.test(relDir))) {
        matched.add(relDir);
      }
      return;
    }

    const seg = segments[idx];
    if (seg === '**') {
      // Match 0 levels first
      await walkSegments(absDir, relDir, segments, idx + 1, depth);
      const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (matched.size >= MAX_WORKSPACE_PACKAGES) break;
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || SKIP_WORKSPACE_DIRS.has(entry.name)) continue;
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        await walkSegments(path.join(absDir, entry.name), nextRel, segments, idx, depth + 1);
      }
      return;
    }

    if (!seg.includes('*') && !seg.includes('?')) {
      const nextAbs = path.join(absDir, seg);
      const st = await stat(nextAbs).catch(() => null);
      if (!st?.isDirectory()) return;
      const nextRel = relDir ? `${relDir}/${seg}` : seg;
      await walkSegments(nextAbs, nextRel, segments, idx + 1, depth + 1);
      return;
    }

    const segRe = segmentGlobToRegExp(seg);
    const allowHidden = seg.startsWith('.');
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (matched.size >= MAX_WORKSPACE_PACKAGES) break;
      if (!entry.isDirectory()) continue;
      if ((!allowHidden && entry.name.startsWith('.')) || SKIP_WORKSPACE_DIRS.has(entry.name)) {
        continue;
      }
      if (!segRe.test(entry.name)) continue;
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      await walkSegments(path.join(absDir, entry.name), nextRel, segments, idx + 1, depth + 1);
    }
  }

  for (const pat of positives) {
    if (matched.size >= MAX_WORKSPACE_PACKAGES) break;
    await walkSegments(repoPath, '', pat.split('/'), 0, 0);
  }

  return [...matched].toSorted((a, b) => a.localeCompare(b));
}

async function scanNestedPackages(repoPath, maxDepth = 3) {
  const found = [];

  async function walk(absDir, relDir, depth) {
    if (depth > maxDepth || found.length >= MAX_WORKSPACE_PACKAGES) return;
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (found.length >= MAX_WORKSPACE_PACKAGES) break;
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_NESTED_SCAN_DIRS.has(entry.name)) continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (await exists(path.join(nextAbs, 'package.json'))) {
        found.push(nextRel);
        continue;
      }
      if (depth < maxDepth) {
        await walk(nextAbs, nextRel, depth + 1);
      }
    }
  }

  await walk(repoPath, '', 1);
  return found.toSorted((a, b) => a.localeCompare(b));
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function detectPackageManager(dir, pkg, fallback = 'npm') {
  const pmField = String(pkg?.packageManager ?? '');
  if (pmField.startsWith('pnpm')) return 'pnpm';
  if (pmField.startsWith('yarn')) return 'yarn';
  if (pmField.startsWith('bun')) return 'bun';
  if (pmField.startsWith('npm')) return 'npm';
  if (
    (await exists(path.join(dir, 'pnpm-lock.yaml'))) ||
    (await exists(path.join(dir, 'pnpm-workspace.yaml'))) ||
    (await exists(path.join(dir, 'pnpm-workspace.yml')))
  ) {
    return 'pnpm';
  }
  if (await exists(path.join(dir, 'yarn.lock'))) return 'yarn';
  if ((await exists(path.join(dir, 'bun.lock'))) || (await exists(path.join(dir, 'bun.lockb')))) {
    return 'bun';
  }
  if (await exists(path.join(dir, 'package-lock.json'))) return 'npm';
  return fallback;
}

async function readRootWorkspacePatterns(repoPath, rootPkg) {
  for (const file of ['pnpm-workspace.yaml', 'pnpm-workspace.yml']) {
    try {
      const content = await readFile(path.join(repoPath, file), 'utf8');
      const patterns = parsePnpmWorkspacePackages(content);
      if (patterns.length) return { patterns, fromPnpm: true };
    } catch {}
  }

  const rawWorkspaces = rootPkg?.workspaces;
  if (Array.isArray(rawWorkspaces) && rawWorkspaces.length) {
    return { patterns: rawWorkspaces.filter((x) => typeof x === 'string'), fromPnpm: false };
  }
  if (rawWorkspaces && Array.isArray(rawWorkspaces.packages) && rawWorkspaces.packages.length) {
    return {
      patterns: rawWorkspaces.packages.filter((x) => typeof x === 'string'),
      fromPnpm: false
    };
  }

  return { patterns: [], fromPnpm: false };
}

function classifyScript(name, command) {
  const n = String(name ?? '');
  const c = String(command ?? '');
  const isPlaywright =
    /(^|:|-)pw($|:|-)/i.test(n) ||
    /\bplaywright\s+test\b|run-pw-tests/i.test(c) ||
    (/playwright/i.test(n) && !/(^|:|-)(mcp|dev|install|report|trace)($|:|-)/i.test(n));
  const isTest =
    isPlaywright ||
    /(^|:|-)(tests?|specs?|e2e|check|lint|typecheck|tc|tl|vitest|jest|mocha)($|:|-)/i.test(n) ||
    /\b(vitest|jest|playwright\s+test|mocha|node\s+--test)\b/i.test(c);
  return { isPlaywright, isTest };
}

function buildRunCmd({ pm, name, workspacePath, packageName, isWorkspaceMember, uniqueName }) {
  const safeName = shellArg(name);
  if (!workspacePath) {
    if (pm === 'npm') return name === 'test' ? 'npm test' : `npm run ${safeName}`;
    return `${pm} ${safeName}`;
  }
  if (isWorkspaceMember) {
    const selector = uniqueName ? packageName : `./${workspacePath}`;
    if (pm === 'pnpm') return `pnpm --filter ${shellArg(selector)} run ${safeName}`;
    if (pm === 'bun') return `bun --filter ${shellArg(selector)} run ${safeName}`;
    if (pm === 'npm') {
      return `npm --workspace ${shellArg(uniqueName ? packageName : workspacePath)} run ${safeName}`;
    }
    if (pm === 'yarn') {
      return uniqueName
        ? `yarn workspace ${shellArg(packageName)} ${safeName}`
        : `yarn --cwd ${shellArg(workspacePath)} ${safeName}`;
    }
  }
  if (pm === 'pnpm') return `pnpm --dir ${shellArg(workspacePath)} run ${safeName}`;
  if (pm === 'npm') return `npm --prefix ${shellArg(workspacePath)} run ${safeName}`;
  if (pm === 'yarn') return `yarn --cwd ${shellArg(workspacePath)} ${safeName}`;
  if (pm === 'bun') return `bun --cwd ${shellArg(workspacePath)} run ${safeName}`;
  return `${pm} ${safeName}`;
}

function scriptPriority(x) {
  return x.isPlaywright ? 0 : x.isTest ? 1 : 2;
}

export async function detectRepoScripts(repoPath) {
  const rootPkg = await readJsonSafe(path.join(repoPath, 'package.json'));
  const { patterns: wsPatterns, fromPnpm } = await readRootWorkspacePatterns(repoPath, rootPkg);
  const rootPm =
    rootPkg || wsPatterns.length
      ? await detectPackageManager(repoPath, rootPkg, fromPnpm ? 'pnpm' : 'npm')
      : null;

  const isWorkspaceMonorepo = wsPatterns.length > 0;
  const subDirs = isWorkspaceMonorepo
    ? await expandWorkspacePatterns(repoPath, wsPatterns)
    : await scanNestedPackages(repoPath);

  const subPkgs = (
    await Promise.all(
      subDirs.map(async (relDir) => {
        const absDir = path.join(repoPath, relDir);
        const pkg = await readJsonSafe(path.join(absDir, 'package.json'));
        if (!pkg || typeof pkg !== 'object') return null;
        const pm = isWorkspaceMonorepo
          ? rootPm || (await detectPackageManager(absDir, pkg, 'npm'))
          : await detectPackageManager(absDir, pkg, rootPm || 'npm');
        return {
          relDir,
          pkg,
          pm,
          packageName: typeof pkg.name === 'string' ? pkg.name.trim() : '',
          isWorkspaceMember: isWorkspaceMonorepo
        };
      })
    )
  ).filter(Boolean);

  if (!rootPkg && !subPkgs.length) {
    return { packageManager: null, workspaces: [], scripts: [] };
  }

  const nameCounts = new Map();
  for (const item of subPkgs) {
    if (item.packageName) {
      nameCounts.set(item.packageName, (nameCounts.get(item.packageName) || 0) + 1);
    }
  }

  const workspaces = [];
  const scripts = [];

  const collectFromPkg = ({ pkg, pm, workspacePath, packageName, isWorkspaceMember }) => {
    const rawScripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const entries = Object.entries(rawScripts);
    if (!entries.length) return;
    const label = workspacePath ? packageName || workspacePath : 'root';
    workspaces.push({
      path: workspacePath,
      name: packageName,
      label,
      isRoot: !workspacePath
    });
    const uniqueName = Boolean(packageName && nameCounts.get(packageName) === 1);
    for (const [name, command] of entries) {
      const cmdText = String(command);
      const { isPlaywright, isTest } = classifyScript(name, cmdText);
      const execCmd = buildRunCmd({
        pm,
        name,
        workspacePath,
        packageName,
        isWorkspaceMember,
        uniqueName
      });
      scripts.push({
        name,
        command: cmdText,
        runCmd: execCmd,
        workspace: workspacePath ? label : '',
        workspacePath,
        packageName,
        isTest,
        isPlaywright
      });
    }
  };

  if (rootPkg) {
    collectFromPkg({
      pkg: rootPkg,
      pm: rootPm || 'npm',
      workspacePath: '',
      packageName: typeof rootPkg.name === 'string' ? rootPkg.name.trim() : '',
      isWorkspaceMember: false
    });
  }

  for (const item of subPkgs) {
    collectFromPkg({
      pkg: item.pkg,
      pm: item.pm,
      workspacePath: item.relDir,
      packageName: item.packageName,
      isWorkspaceMember: item.isWorkspaceMember
    });
  }

  scripts.sort((a, b) => {
    const pDiff = scriptPriority(a) - scriptPriority(b);
    if (pDiff !== 0) return pDiff;
    const rootDiff = (a.workspacePath ? 1 : 0) - (b.workspacePath ? 1 : 0);
    if (rootDiff !== 0) return rootDiff;
    const wsDiff = a.workspace.localeCompare(b.workspace);
    if (wsDiff !== 0) return wsDiff;
    return a.name.localeCompare(b.name);
  });

  const resolvedPm = rootPm || subPkgs[0]?.pm || null;
  return { packageManager: resolvedPm, workspaces, scripts };
}

export async function listLocalBranches(repoPath, { bins: binOverrides = {}, limit = 50 } = {}) {
  const bins = resolveScmBinaries(binOverrides);
  const scm = await detectScm(repoPath, bins);
  const { stdout: headOut } = await runCmd(bins.git, [
    '-C',
    scm.repo,
    'rev-parse',
    '--abbrev-ref',
    'HEAD'
  ]).catch(() => ({ stdout: '' }));
  const currentBranch = headOut.trim();

  const sep = '\x1f';
  const { stdout } = await runCmd(bins.git, [
    '-C',
    scm.repo,
    'for-each-ref',
    '--sort=-committerdate',
    `--count=${Math.min(200, Math.max(1, Number(limit) || 50))}`,
    `--format=%(refname:short)${sep}%(objectname:short)${sep}%(committerdate:iso-strict)${sep}%(authorname)${sep}%(subject)`,
    'refs/heads'
  ]);

  const rawRows = stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, sha, committerDate, author, ...rest] = line.split(sep);
      return {
        name,
        sha,
        committerDate,
        author,
        subject: rest.join(sep),
        isCurrent: name === currentBranch,
        isDefault: name === scm.defaultBranch
      };
    });

  const branches = await Promise.all(
    rawRows.map(async (b) => {
      let aheadCount = 0;
      if (!b.isDefault && scm.defaultBranch && scm.defaultBranch !== 'HEAD') {
        try {
          const { stdout: cnt } = await runCmd(bins.git, [
            '-C',
            scm.repo,
            'rev-list',
            '--count',
            `${scm.defaultBranch}..${b.name}`
          ]);
          aheadCount = Number(cnt.trim()) || 0;
        } catch {}
      }
      return { ...b, aheadCount };
    })
  );

  return {
    ...scm,
    branches
  };
}

function normalizeAzdoPr(pr, remote) {
  const id = String(pr.pullRequestId ?? pr.id ?? '');
  const webUrl =
    remote?.orgUrl && remote?.project && remote?.repo && id
      ? `${remote.orgUrl}/${encodeURIComponent(remote.project)}/_git/${encodeURIComponent(remote.repo)}/pullrequest/${id}`
      : pr.url || '';
  return {
    id,
    title: String(pr.title ?? '').trim(),
    description: String(pr.description ?? '').trim(),
    status: String(pr.status ?? '').toLowerCase(),
    author: pr.createdBy?.displayName || pr.createdBy?.uniqueName || '',
    sourceBranch: stripRefsHeads(pr.sourceRefName),
    targetBranch: stripRefsHeads(pr.targetRefName),
    sourceSha: pr.lastMergeSourceCommit?.commitId || '',
    targetSha: pr.lastMergeTargetCommit?.commitId || '',
    createdAt: pr.creationDate || '',
    isDraft: Boolean(pr.isDraft),
    url: webUrl
  };
}

function normalizeGithubPr(pr) {
  return {
    id: String(pr.number ?? pr.id ?? ''),
    title: String(pr.title ?? '').trim(),
    description: String(pr.body ?? '').trim(),
    status: String(pr.state ?? '').toLowerCase(),
    author: pr.author?.name || pr.author?.login || '',
    sourceBranch: String(pr.headRefName ?? ''),
    targetBranch: String(pr.baseRefName ?? ''),
    sourceSha: pr.headRefOid || '',
    targetSha: pr.baseRefOid || '',
    createdAt: pr.createdAt || '',
    isDraft: Boolean(pr.isDraft),
    url: pr.url || ''
  };
}

export async function listPullRequests(
  repoPath,
  { bins: binOverrides = {}, status = 'all', limit = 30 } = {}
) {
  const bins = resolveScmBinaries(binOverrides);
  const scm = await detectScm(repoPath, bins);
  const top = Math.min(100, Math.max(1, Number(limit) || 30));

  if (scm.provider === 'git') {
    return {
      ...scm,
      prs: [],
      error: '',
      hint: 'No GitHub or Azure DevOps remote detected. Use Local Branches tab.'
    };
  }

  if (!scm.cliAvailable) {
    return { ...scm, prs: [], error: scm.hint };
  }

  if (scm.provider === 'azdo') {
    const azStatus = status === 'open' ? 'active' : status === 'closed' ? 'completed' : status;
    try {
      const { stdout } = await runCmd(
        bins.az,
        [
          'repos',
          'pr',
          'list',
          '--org',
          scm.remote.orgUrl,
          '--project',
          scm.remote.project,
          '--repository',
          scm.remote.repo,
          '--status',
          azStatus,
          '--top',
          String(top),
          '--output',
          'json'
        ],
        { cwd: scm.repo, timeoutMs: 25000 }
      );
      const parsed = JSON.parse(stdout || '[]');
      const prs = (Array.isArray(parsed) ? parsed : []).map((p) => normalizeAzdoPr(p, scm.remote));
      return { ...scm, prs, error: '' };
    } catch (e) {
      const msg = String(e.stderr || e.message || 'az repos pr list failed').trim();
      return {
        ...scm,
        prs: [],
        error: msg.slice(0, 400),
        hint: 'Ensure `az login` and `az extension add --name azure-devops` are configured, or switch to Local Branches.'
      };
    }
  }

  // GitHub via gh CLI
  const ghState = status === 'active' ? 'open' : status === 'completed' ? 'merged' : status;
  try {
    const { stdout } = await runCmd(
      bins.gh,
      [
        'pr',
        'list',
        '--state',
        ghState,
        '--limit',
        String(top),
        '--json',
        'number,title,body,state,author,headRefName,baseRefName,headRefOid,baseRefOid,createdAt,url,isDraft'
      ],
      { cwd: scm.repo, timeoutMs: 25000 }
    );
    const parsed = JSON.parse(stdout || '[]');
    const prs = (Array.isArray(parsed) ? parsed : []).map(normalizeGithubPr);
    return { ...scm, prs, error: '' };
  } catch (e) {
    const msg = String(e.stderr || e.message || 'gh pr list failed').trim();
    return {
      ...scm,
      prs: [],
      error: msg.slice(0, 400),
      hint: 'Ensure `gh auth login` is configured, or switch to Local Branches.'
    };
  }
}

async function resolveCommitRef(repo, candidates, gitBin) {
  for (const ref of candidates) {
    if (!ref) continue;
    try {
      const clean = safeRef(ref);
      const { stdout } = await runCmd(gitBin, [
        '-C',
        repo,
        'rev-parse',
        '--verify',
        `${clean}^{commit}`
      ]);
      const sha = stdout.trim();
      if (sha) return sha;
    } catch {}
  }
  return null;
}

async function fetchPrRefIfNeeded(repo, provider, pr, gitBin) {
  const sourceCandidates = [
    pr.sourceSha,
    pr.sourceBranch,
    pr.sourceBranch ? `origin/${pr.sourceBranch}` : ''
  ];
  let sourceSha = await resolveCommitRef(repo, sourceCandidates, gitBin);
  const targetCandidates = [
    pr.targetSha,
    pr.targetBranch,
    pr.targetBranch ? `origin/${pr.targetBranch}` : ''
  ];
  let targetRefSha = await resolveCommitRef(repo, targetCandidates, gitBin);

  if (!sourceSha) {
    const fetchSpecs = [];
    if (pr.sourceBranch) fetchSpecs.push(`refs/heads/${safeRef(pr.sourceBranch)}`);
    if (provider === 'github' && pr.id) fetchSpecs.push(`refs/pull/${pr.id}/head`);
    for (const spec of fetchSpecs) {
      try {
        await runCmd(gitBin, ['-C', repo, 'fetch', '--no-tags', 'origin', spec], {
          timeoutMs: 30000
        });
        sourceSha = await resolveCommitRef(repo, ['FETCH_HEAD', ...sourceCandidates], gitBin);
        if (sourceSha) break;
      } catch {}
    }
  }

  if (!targetRefSha && pr.targetBranch) {
    try {
      await runCmd(
        gitBin,
        ['-C', repo, 'fetch', '--no-tags', 'origin', `refs/heads/${safeRef(pr.targetBranch)}`],
        { timeoutMs: 30000 }
      );
      targetRefSha = await resolveCommitRef(repo, ['FETCH_HEAD', ...targetCandidates], gitBin);
    } catch {}
  }

  return { sourceSha, targetRefSha };
}

function buildSuggestedPrompt({ kind, pr, commitMessages }) {
  if (kind === 'pr' && pr) {
    const parts = [`Implement the following change: ${pr.title}`];
    if (pr.description) {
      parts.push('', 'Requirements / PR description:', pr.description.slice(0, 6000));
    }
    parts.push(
      '',
      'Follow the repository conventions and ensure all tests and checks pass. Do not skip or weaken existing tests.'
    );
    return parts.join('\n');
  }
  const cleanCommits = (commitMessages || []).filter(Boolean).slice(0, 15);
  const parts = cleanCommits.length
    ? ['Implement the following changes:', '', ...cleanCommits.map((c) => `- ${c}`)]
    : ['Implement the requested feature/fix.'];
  parts.push(
    '',
    'Follow the repository conventions and ensure all tests and checks pass. Do not skip or weaken existing tests.'
  );
  return parts.join('\n');
}

export async function inspectTarget(
  repoPath,
  { kind = 'branch', prId = '', branch = '', baseBranch = '', bins: binOverrides = {} } = {}
) {
  const bins = resolveScmBinaries(binOverrides);
  const scm = await detectScm(repoPath, bins);
  const scriptsInfo = await detectRepoScripts(scm.repo);

  let pr = null;
  let sourceBranch = '';
  let targetBranch = baseBranch || scm.defaultBranch;
  let sourceSha = null;
  let targetRefSha = null;

  if (kind === 'pr') {
    const cleanId = String(prId ?? '').trim();
    if (!/^\d+$/.test(cleanId)) throw new Error('PR ID must be a positive integer');
    if (scm.provider === 'azdo') {
      const { stdout } = await runCmd(
        bins.az,
        ['repos', 'pr', 'show', '--id', cleanId, '--org', scm.remote.orgUrl, '--output', 'json'],
        { cwd: scm.repo, timeoutMs: 25000 }
      );
      pr = normalizeAzdoPr(JSON.parse(stdout), scm.remote);
    } else if (scm.provider === 'github') {
      const { stdout } = await runCmd(
        bins.gh,
        [
          'pr',
          'view',
          cleanId,
          '--json',
          'number,title,body,state,author,headRefName,baseRefName,headRefOid,baseRefOid,createdAt,url,isDraft'
        ],
        { cwd: scm.repo, timeoutMs: 25000 }
      );
      pr = normalizeGithubPr(JSON.parse(stdout));
    } else {
      throw new Error('PR inspection requires a GitHub or Azure DevOps remote');
    }

    sourceBranch = pr.sourceBranch;
    targetBranch = baseBranch || pr.targetBranch || scm.defaultBranch;
    const fetched = await fetchPrRefIfNeeded(scm.repo, scm.provider, pr, bins.git);
    sourceSha = fetched.sourceSha;
    targetRefSha = fetched.targetRefSha;
    if (!sourceSha) {
      throw new Error(
        `Cannot locate source commit for PR #${cleanId} (${sourceBranch}). Fetch branch locally first.`
      );
    }
    if (!targetRefSha) {
      throw new Error(`Cannot locate target base branch "${targetBranch}" for PR #${cleanId}.`);
    }
  } else {
    sourceBranch = safeRef(branch);
    targetBranch = safeRef(baseBranch || scm.defaultBranch);
    sourceSha = await resolveCommitRef(
      scm.repo,
      [sourceBranch, `origin/${sourceBranch}`],
      bins.git
    );
    if (!sourceSha) throw new Error(`Cannot resolve branch "${sourceBranch}"`);
    targetRefSha = await resolveCommitRef(
      scm.repo,
      [targetBranch, `origin/${targetBranch}`],
      bins.git
    );
    if (!targetRefSha) throw new Error(`Cannot resolve base branch "${targetBranch}"`);
  }

  let baseSha;
  try {
    const { stdout } = await runCmd(bins.git, [
      '-C',
      scm.repo,
      'merge-base',
      targetRefSha,
      sourceSha
    ]);
    baseSha = stdout.trim();
  } catch {
    baseSha = targetRefSha;
  }

  const [{ stdout: numstat }, { stdout: deletedOut }, { stdout: patch }, { stdout: logOut }] =
    await Promise.all([
      runCmd(bins.git, [
        '-C',
        scm.repo,
        'diff',
        '--numstat',
        '--no-renames',
        '-z',
        baseSha,
        sourceSha
      ]),
      runCmd(bins.git, [
        '-C',
        scm.repo,
        'diff',
        '--diff-filter=D',
        '--name-only',
        '--no-renames',
        '-z',
        baseSha,
        sourceSha
      ]),
      runCmd(bins.git, ['-C', scm.repo, 'diff', baseSha, sourceSha]),
      runCmd(bins.git, [
        '-C',
        scm.repo,
        'log',
        '--format=%s',
        `${baseSha}..${sourceSha}`,
        '-n',
        '25'
      ]).catch(() => ({ stdout: '' }))
    ]);

  const changedFiles = [];
  let diffAdded = 0;
  let diffDeleted = 0;
  for (const entry of numstat.split('\0')) {
    if (!entry) continue;
    const parts = entry.split('\t');
    const a = parts[0];
    const d = parts[1];
    const file = parts.slice(2).join('\t');
    if (file) changedFiles.push(file);
    if (/^\d+$/.test(a)) diffAdded += Number(a);
    if (/^\d+$/.test(d)) diffDeleted += Number(d);
  }

  const deletedSet = new Set(deletedOut.split('\0').filter(Boolean));
  const testFiles = changedFiles.filter((f) => isTestFile(f) && !deletedSet.has(f));
  const deletedTestFiles = changedFiles.filter((f) => isTestFile(f) && deletedSet.has(f));
  const sourceFiles = changedFiles.filter((f) => !isTestFile(f));
  const commitMessages = logOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    provider: scm.provider,
    repo: scm.repo,
    kind,
    pr,
    sourceBranch,
    targetBranch,
    baseSha,
    targetSha: sourceSha,
    commitCount: commitMessages.length,
    commitMessages,
    changedFiles,
    testFiles,
    deletedTestFiles,
    sourceFiles,
    diffFiles: changedFiles.length,
    diffAdded,
    diffDeleted,
    diffPatch: capText(patch, MAX_DIFF_BYTES),
    suggestedName:
      kind === 'pr' && pr
        ? `PR #${pr.id}: ${pr.title}`.slice(0, 120)
        : `Replay: ${sourceBranch}`.slice(0, 120),
    suggestedPrompt: buildSuggestedPrompt({
      kind,
      pr,
      commitMessages
    }),
    packageManager: scriptsInfo.packageManager,
    workspaces: scriptsInfo.workspaces,
    scripts: scriptsInfo.scripts
  };
}

export async function listTrackedGitRepos(db, gitBin = 'git') {
  const candidates = new Set();
  try {
    for (const row of db
      .prepare("SELECT DISTINCT project FROM sessions WHERE project IS NOT NULL AND project != ''")
      .all()) {
      if (row.project) candidates.add(path.resolve(row.project));
    }
  } catch {}
  try {
    for (const row of db
      .prepare("SELECT DISTINCT repo FROM experiments WHERE repo IS NOT NULL AND repo != ''")
      .all()) {
      if (row.repo) candidates.add(path.resolve(row.repo));
    }
  } catch {}

  const out = [];
  for (const dir of candidates) {
    if (!(await exists(dir))) continue;
    try {
      const { stdout } = await runCmd(gitBin, ['-C', dir, 'rev-parse', '--show-toplevel'], {
        timeoutMs: 3000
      });
      const root = stdout.trim();
      if (root && !out.some((x) => x.path === root)) {
        let remoteUrl = '';
        try {
          const r = await runCmd(gitBin, ['-C', root, 'remote', 'get-url', 'origin'], {
            timeoutMs: 3000
          });
          remoteUrl = r.stdout.trim();
        } catch {}
        const parsed = parseRemoteUrl(remoteUrl);
        out.push({
          path: root,
          name: path.basename(root),
          provider: parsed.provider
        });
      }
    } catch {}
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
