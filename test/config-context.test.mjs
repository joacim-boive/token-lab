import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyConfigPath,
  discoverMcpServers,
  inspectConfigContext,
  parseSkillFrontmatter,
  snapshotWorkingTreeConfig
} from '../config-context.mjs';

function makeTempGitRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'token-lab-cfg-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(path.join(dir, 'AGENTS.md'), '# Original instructions\n');
  mkdirSync(path.join(dir, '.github'), { recursive: true });
  writeFileSync(path.join(dir, '.github', 'copilot-instructions.md'), 'Baseline rule\n');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'sub', 'AGENTS.md'), '# Sub original\n');
  writeFileSync(path.join(dir, 'README.md'), '# App\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

test('classifyConfigPath distinguishes instructions, skills, mcp, and non-config files', () => {
  assert.deepEqual(classifyConfigPath('AGENTS.md'), { relPath: 'AGENTS.md', kind: 'instruction' });
  assert.deepEqual(classifyConfigPath('packages/ui/AGENTS.md'), {
    relPath: 'packages/ui/AGENTS.md',
    kind: 'instruction'
  });
  assert.deepEqual(classifyConfigPath('.github/instructions/api.instructions.md'), {
    relPath: '.github/instructions/api.instructions.md',
    kind: 'instruction'
  });
  assert.deepEqual(classifyConfigPath('.github/skills/tdd-check/SKILL.md'), {
    relPath: '.github/skills/tdd-check/SKILL.md',
    kind: 'skill',
    skillName: 'tdd-check'
  });
  assert.deepEqual(classifyConfigPath('.mcp.json'), { relPath: '.mcp.json', kind: 'mcp' });
  assert.equal(classifyConfigPath('src/index.ts'), null);
  assert.equal(classifyConfigPath('../AGENTS.md'), null);
});

test('parseSkillFrontmatter extracts name and multiline description with fallback', () => {
  const parsed = parseSkillFrontmatter(
    '---\nname: "tdd-check"\ndescription: >\n  Run unit tests\n  before finishing.\n---\n# Body\n',
    'fallback'
  );
  assert.equal(parsed.name, 'tdd-check');
  assert.equal(parsed.description, 'Run unit tests before finishing.');

  const bare = parseSkillFrontmatter('# Just markdown\n', 'my-folder');
  assert.equal(bare.name, 'my-folder');
  assert.equal(bare.description, '');
});

test('inspectConfigContext detects dirty/untracked/deleted configs, skills, and redacts MCP secrets', async () => {
  const repo = makeTempGitRepo();
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'token-lab-home-'));
  const copilotHome = path.join(fakeHome, '.copilot');
  mkdirSync(copilotHome, { recursive: true });
  try {
    // Modify AGENTS.md, nested sub/AGENTS.md, delete copilot-instructions.md, add untracked skill
    writeFileSync(path.join(repo, 'AGENTS.md'), '# Updated instructions\n');
    writeFileSync(path.join(repo, 'sub', 'AGENTS.md'), '# Sub updated\n');
    unlinkSync(path.join(repo, '.github', 'copilot-instructions.md'));
    mkdirSync(path.join(repo, '.github', 'skills', 'tdd-check'), { recursive: true });
    writeFileSync(
      path.join(repo, '.github', 'skills', 'tdd-check', 'SKILL.md'),
      '---\nname: tdd-check\ndescription: Run tests first\n---\n# TDD\n'
    );
    // Unrelated code edit must not appear in dirtyFiles
    writeFileSync(path.join(repo, 'README.md'), '# Changed readme\n');

    // Personal skill + personal instructions
    mkdirSync(path.join(fakeHome, '.agents', 'skills', 'caveman'), { recursive: true });
    writeFileSync(
      path.join(fakeHome, '.agents', 'skills', 'caveman', 'SKILL.md'),
      '---\nname: caveman\ndescription: Short replies\n---\n# Caveman\n'
    );
    writeFileSync(path.join(copilotHome, 'copilot-instructions.md'), 'Personal pref\n');

    // User + repo MCP configs containing secrets that MUST be redacted
    writeFileSync(
      path.join(copilotHome, 'mcp-config.json'),
      JSON.stringify({
        mcpServers: {
          context7: {
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
            env: { API_KEY: 'super-secret-token' }
          }
        }
      })
    );
    writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          sentry: {
            type: 'http',
            url: 'https://mcp.sentry.io',
            headers: { Authorization: 'Bearer top-secret' }
          }
        }
      })
    );

    const ctx = await inspectConfigContext(repo, { copilotHome, homeDir: fakeHome });
    assert.equal(ctx.hasPersonalInstructions, true);

    const byPath = new Map(ctx.dirtyFiles.map((f) => [f.relPath, f]));
    assert.equal(byPath.get('AGENTS.md')?.status, 'M');
    assert.equal(byPath.get('sub/AGENTS.md')?.status, 'M');
    assert.equal(byPath.get('.github/copilot-instructions.md')?.status, 'D');
    assert.equal(byPath.get('.github/skills/tdd-check/SKILL.md')?.status, '?');
    assert.equal(byPath.get('.github/skills/tdd-check/SKILL.md')?.skillName, 'tdd-check');
    assert.equal(byPath.get('.mcp.json')?.kind, 'mcp');
    assert.equal(byPath.has('README.md'), false);

    const tdd = ctx.skills.find((s) => s.name === 'tdd-check');
    assert.ok(tdd);
    assert.equal(tdd.source, 'repo');
    assert.equal(tdd.dirty, true);
    assert.equal(tdd.description, 'Run tests first');

    const caveman = ctx.skills.find((s) => s.name === 'caveman');
    assert.ok(caveman);
    assert.equal(caveman.source, 'personal');
    assert.equal(caveman.dirty, false);

    // Assert secrets are completely stripped from mcpServers output
    const serialized = JSON.stringify(ctx.mcpServers);
    assert.equal(serialized.includes('super-secret-token'), false);
    assert.equal(serialized.includes('top-secret'), false);
    assert.deepEqual(
      ctx.mcpServers.map((s) => `${s.name}:${s.source}:${s.type}`),
      ['context7:user:stdio', 'sentry:repo:http', 'github-mcp-server:builtin:builtin']
    );

    // Snapshot captures bytes once and stays immune to later edits
    const snap = await snapshotWorkingTreeConfig(repo, ctx.dirtyFiles, {
      kinds: ['instruction', 'skill']
    });
    assert.equal(snap.warnings.length, 0);
    const agentsSnap = snap.entries.find((e) => e.relPath === 'AGENTS.md');
    const delSnap = snap.entries.find((e) => e.relPath === '.github/copilot-instructions.md');
    assert.equal(agentsSnap?.bytes?.toString('utf8'), '# Updated instructions\n');
    assert.equal(delSnap?.deleted, true);

    writeFileSync(path.join(repo, 'AGENTS.md'), '# Mutated mid-run\n');
    assert.equal(agentsSnap?.bytes?.toString('utf8'), '# Updated instructions\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('discoverMcpServers parses JSONC comments and trailing commas safely', async () => {
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'token-lab-mcp-'));
  const copilotHome = path.join(fakeHome, '.copilot');
  mkdirSync(copilotHome, { recursive: true });
  try {
    writeFileSync(
      path.join(copilotHome, 'mcp-config.json'),
      `{
        // comment
        "mcpServers": {
          "docs": { "url": "https://example.com/mcp", "headers": { "X-Key": "secret" }, },
        },
      }`
    );
    const list = await discoverMcpServers(null, { copilotHome, homeDir: fakeHome });
    assert.deepEqual(list, [
      { name: 'docs', source: 'user', type: 'http' },
      { name: 'github-mcp-server', source: 'builtin', type: 'builtin' }
    ]);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
