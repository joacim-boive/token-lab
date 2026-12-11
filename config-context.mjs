import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const INSTRUCTION_RE =
  /^(?:(?:.+\/)?(?:AGENTS|CLAUDE)\.md|\.github\/copilot-instructions\.md|\.github\/instructions\/.+\.instructions\.md)$/i;
const SKILL_RE = /^\.(?:github|agents|claude)\/skills\/([^/]+)\/.+/;
const MCP_RE = /^(?:\.mcp\.json|\.vscode\/mcp\.json)$/;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function parseJsoncLoose(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {}
  try {
    const noComments = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) =>
      m.startsWith('"') ? m : ''
    );
    const noTrailing = noComments.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (m) =>
      m.startsWith('"') ? m : ''
    );
    return JSON.parse(noTrailing);
  } catch {
    return fallback;
  }
}

export function classifyConfigPath(relPath) {
  const norm = String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!norm || norm.includes('..') || norm.startsWith('.git/')) return null;
  if (INSTRUCTION_RE.test(norm)) return { relPath: norm, kind: 'instruction' };
  const sm = SKILL_RE.exec(norm);
  if (sm) return { relPath: norm, kind: 'skill', skillName: sm[1] };
  if (MCP_RE.test(norm)) return { relPath: norm, kind: 'mcp' };
  return null;
}

export function parseSkillFrontmatter(markdownText, fallbackName = '') {
  const text = String(markdownText ?? '');
  let name = String(fallbackName ?? '').trim();
  let description = '';
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nm = line.match(/^name\s*:\s*(.*)$/);
      if (nm) {
        const val = nm[1].trim().replace(/^["']|["']$/g, '');
        if (val) name = val;
        continue;
      }
      const dm = line.match(/^description\s*:\s*(.*)$/);
      if (dm) {
        let val = dm[1].trim();
        if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '') {
          const buf = [];
          for (let j = i + 1; j < lines.length; j++) {
            if (/^\s+/.test(lines[j])) {
              const trimmed = lines[j].trim();
              if (trimmed) buf.push(trimmed);
            } else {
              break;
            }
          }
          val = buf.join(' ');
        } else {
          val = val.replace(/^["']|["']$/g, '');
        }
        description = val.replace(/\s+/g, ' ').trim().slice(0, 180);
      }
    }
  }
  return { name: name || String(fallbackName ?? '').trim(), description };
}

async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function scanSkillRoot(rootDir, source, { dirtySkillDirs, repoRoot }) {
  const found = [];
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const skillDir = path.join(rootDir, ent.name);
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try {
        isDir = (await stat(skillDir)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const skillMd = path.join(skillDir, 'SKILL.md');
    let raw;
    try {
      raw = await readFile(skillMd, 'utf8');
    } catch {
      continue;
    }
    const { name, description } = parseSkillFrontmatter(raw, ent.name);
    if (!name) continue;
    const relDir =
      source === 'repo' && repoRoot
        ? path.relative(repoRoot, skillDir).replace(/\\/g, '/')
        : skillDir;
    const dirty = source === 'repo' && dirtySkillDirs.has(relDir);
    found.push({
      name,
      dirName: ent.name,
      source,
      dir: skillDir,
      relDir,
      description,
      dirty
    });
  }
  return found;
}

export function getPersonalSkillRoots({ copilotHome, homeDir } = {}) {
  const home = homeDir || os.homedir();
  const cpHome = copilotHome || process.env.COPILOT_HOME || path.join(home, '.copilot');
  return [
    path.join(cpHome, 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills')
  ];
}

export function getRepoSkillRoots(repoRoot) {
  return [
    path.join(repoRoot, '.github', 'skills'),
    path.join(repoRoot, '.agents', 'skills'),
    path.join(repoRoot, '.claude', 'skills')
  ];
}

function inferMcpType(entry) {
  if (!entry || typeof entry !== 'object') return 'stdio';
  if (typeof entry.type === 'string' && entry.type.trim()) {
    return entry.type.trim().toLowerCase();
  }
  if (entry.url || entry.serverUrl || entry.httpUrl) return 'http';
  return 'stdio';
}

function extractMcpMap(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const map = rawObj.mcpServers || rawObj.mcp_servers || rawObj.servers;
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

export async function loadRawMcpServerConfigs(repoRoot, { copilotHome, homeDir } = {}) {
  const home = homeDir || os.homedir();
  const cpHome = copilotHome || process.env.COPILOT_HOME || path.join(home, '.copilot');
  const sources = [
    { file: path.join(cpHome, 'mcp-config.json'), source: 'user' },
    { file: path.join(cpHome, 'config.json'), source: 'user' }
  ];
  if (repoRoot) {
    sources.push(
      { file: path.join(repoRoot, '.mcp.json'), source: 'repo' },
      { file: path.join(repoRoot, '.vscode', 'mcp.json'), source: 'repo' }
    );
  }
  const byName = new Map();
  for (const s of sources) {
    let raw;
    try {
      raw = await readFile(s.file, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseJsoncLoose(raw, null);
    const map = extractMcpMap(parsed);
    for (const [name, def] of Object.entries(map)) {
      if (!name || !def || typeof def !== 'object') continue;
      // Later sources (repo) override earlier sources (user) for same server name.
      byName.set(name, { name, source: s.source, type: inferMcpType(def), rawConfig: def });
    }
  }
  return byName;
}

export async function discoverMcpServers(repoRoot, opts = {}) {
  const rawMap = await loadRawMcpServerConfigs(repoRoot, opts);
  // Redact all config internals (env, headers, command, args, urls, tokens).
  const servers = [...rawMap.values()]
    .map((s) => ({ name: s.name, source: s.source, type: s.type }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  if (!servers.some((s) => s.name === 'github-mcp-server')) {
    servers.push({ name: 'github-mcp-server', source: 'builtin', type: 'builtin' });
  }
  return servers;
}

function parseGitStatusPorcelainZ(stdout) {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const items = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relPath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const oldPath = tokens[i + 1] || '';
      i += 1;
      if (oldPath && (x === 'R' || y === 'R')) {
        items.push({ relPath: oldPath, status: 'D' });
      }
      items.push({ relPath, status: 'A' });
      continue;
    }
    let status = 'M';
    if (x === '?' && y === '?') status = '?';
    else if (x === 'D' || y === 'D') status = 'D';
    else if (x === 'A' || y === 'A') status = 'A';
    items.push({ relPath, status });
  }
  return items;
}

export async function resolveGitRepoRoot(repo) {
  const target = path.resolve(String(repo ?? '').trim());
  if (!target) throw new Error('Repository path is required');
  const { stdout } = await execFileAsync('git', ['-C', target, 'rev-parse', '--show-toplevel'], {
    timeout: 15000
  });
  return stdout.trim();
}

export async function inspectConfigContext(repo, { baseRef = 'HEAD', copilotHome, homeDir } = {}) {
  const home = homeDir || os.homedir();
  const cpHome = copilotHome || process.env.COPILOT_HOME || path.join(home, '.copilot');
  const rawRepo = String(repo ?? '').trim();

  let gitRoot = '';
  let isGitRepo = false;
  if (rawRepo) {
    try {
      gitRoot = await resolveGitRepoRoot(rawRepo);
      isGitRepo = true;
    } catch {
      gitRoot = path.resolve(rawRepo);
    }
  }

  const dirtyFiles = [];
  const seenDirty = new Set();
  const dirtySkillDirs = new Set();
  if (isGitRepo) {
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['-C', gitRoot, 'status', '--porcelain=v1', '-z', '-uall'],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
    );
    for (const item of parseGitStatusPorcelainZ(statusOut)) {
      const cls = classifyConfigPath(item.relPath);
      if (!cls || seenDirty.has(cls.relPath)) continue;
      seenDirty.add(cls.relPath);
      dirtyFiles.push({
        relPath: cls.relPath,
        kind: cls.kind,
        status: item.status,
        ...(cls.skillName ? { skillName: cls.skillName } : {})
      });
      if (cls.kind === 'skill') {
        const parts = cls.relPath.split('/');
        if (parts.length >= 3) dirtySkillDirs.add(parts.slice(0, 3).join('/'));
      }
    }
    dirtyFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  }

  const skillMap = new Map();
  const addSkills = (list) => {
    for (const sk of list) {
      const key = sk.name.toLowerCase();
      if (!skillMap.has(key)) {
        skillMap.set(key, sk);
      }
    }
  };
  if (isGitRepo) {
    for (const root of getRepoSkillRoots(gitRoot)) {
      addSkills(await scanSkillRoot(root, 'repo', { dirtySkillDirs, repoRoot: gitRoot }));
    }
  }
  for (const root of getPersonalSkillRoots({ copilotHome: cpHome, homeDir: home })) {
    addSkills(await scanSkillRoot(root, 'personal', { dirtySkillDirs, repoRoot: gitRoot || null }));
  }
  const skills = [...skillMap.values()].toSorted((a, b) => {
    if (a.dirty !== b.dirty) return a.dirty ? -1 : 1;
    if (a.source !== b.source) return a.source === 'repo' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const mcpServers = await discoverMcpServers(isGitRepo ? gitRoot : null, {
    copilotHome: cpHome,
    homeDir: home
  });

  let hasPersonalInstructions = await pathExists(path.join(cpHome, 'copilot-instructions.md'));
  if (!hasPersonalInstructions) {
    try {
      const instrEntries = await readdir(path.join(cpHome, 'instructions'));
      hasPersonalInstructions = instrEntries.some((f) => f.endsWith('.instructions.md'));
    } catch {}
  }

  return {
    repo: gitRoot,
    isGitRepo,
    baseRef: String(baseRef || 'HEAD').trim() || 'HEAD',
    dirtyFiles,
    skills,
    mcpServers,
    hasPersonalInstructions
  };
}

export async function snapshotWorkingTreeConfig(
  repoRoot,
  dirtyFiles,
  { kinds = ['instruction', 'skill'] } = {}
) {
  const kindSet = new Set(kinds);
  const entries = [];
  const warnings = [];
  for (const f of dirtyFiles || []) {
    if (!kindSet.has(f.kind)) continue;
    const abs = path.join(repoRoot, f.relPath);
    if (f.status === 'D') {
      entries.push({
        relPath: f.relPath,
        kind: f.kind,
        skillName: f.skillName || null,
        deleted: true,
        bytes: null,
        hash: null
      });
      continue;
    }
    try {
      const st = await stat(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_CONFIG_FILE_BYTES) {
        warnings.push(`Skipped ${f.relPath}: exceeds 1 MiB snapshot limit`);
        continue;
      }
      const bytes = await readFile(abs);
      entries.push({
        relPath: f.relPath,
        kind: f.kind,
        skillName: f.skillName || null,
        deleted: false,
        bytes,
        hash: sha256(bytes)
      });
    } catch {
      warnings.push(`Dirty config file vanished before snapshot: ${f.relPath}`);
    }
  }
  return { entries, warnings };
}
