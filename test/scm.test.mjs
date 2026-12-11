import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  detectRepoScripts,
  detectScm,
  inspectTarget,
  isTestFile,
  listLocalBranches,
  listPullRequests,
  parsePnpmWorkspacePackages,
  parseRemoteUrl
} from '../scm.mjs';

const execFileAsync = promisify(execFile);

async function writeStub(dir, name, jsBody) {
  const file = path.join(dir, name);
  await writeFile(file, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8');
  await chmod(file, 0o755);
  return file;
}

async function initFeatureRepo(baseDir, remoteUrl) {
  const repo = path.join(baseDir, 'portal');
  await execFileAsync('git', ['init', '-b', 'main', repo]);
  await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'dev@example.com']);
  await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Dev']);
  if (remoteUrl) {
    await execFileAsync('git', ['-C', repo, 'remote', 'add', 'origin', remoteUrl]);
  }
  await writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'portal',
      scripts: {
        build: 'next build',
        test: 'vitest run',
        'pw:wm': 'playwright test --project=wm'
      }
    }),
    'utf8'
  );
  await writeFile(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src/calc.js'), 'export const sum = (a, b) => a + b;\n', 'utf8');
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial commit']);

  await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/multiply']);
  await writeFile(
    path.join(repo, 'src/calc.js'),
    'export const sum = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
    'utf8'
  );
  await mkdir(path.join(repo, 'e2e'), { recursive: true });
  await writeFile(path.join(repo, 'e2e/calc.spec.ts'), 'test("mul", () => {});\n', 'utf8');
  await execFileAsync('git', ['-C', repo, 'add', '.']);
  await execFileAsync('git', ['-C', repo, 'commit', '-m', 'Add multiply helper and e2e spec']);
  await execFileAsync('git', ['-C', repo, 'checkout', 'main']);

  return repo;
}

test('parseRemoteUrl detects Azure DevOps, GitHub, and fallback git remotes', () => {
  const azHttps = parseRemoteUrl('https://carnegie@dev.azure.com/myorg/My%20Project/_git/portal');
  assert.equal(azHttps.provider, 'azdo');
  assert.equal(azHttps.org, 'myorg');
  assert.equal(azHttps.project, 'My Project');
  assert.equal(azHttps.repo, 'portal');

  const azSsh = parseRemoteUrl('git@ssh.dev.azure.com:v3/myorg/PortalProj/portal');
  assert.equal(azSsh.provider, 'azdo');
  assert.equal(azSsh.orgUrl, 'https://dev.azure.com/myorg');
  assert.equal(azSsh.project, 'PortalProj');

  const vsts = parseRemoteUrl('https://myorg.visualstudio.com/DefaultCollection/Portal/_git/web');
  assert.equal(vsts.provider, 'azdo');
  assert.equal(vsts.org, 'myorg');
  assert.equal(vsts.repo, 'web');

  const gh = parseRemoteUrl('git@github.com:joacim-boive/token-lab.git');
  assert.equal(gh.provider, 'github');
  assert.equal(gh.owner, 'joacim-boive');
  assert.equal(gh.repo, 'token-lab');

  assert.equal(parseRemoteUrl('').provider, 'git');
});

test('isTestFile identifies test and Playwright specs accurately', () => {
  assert.equal(isTestFile('e2e/login.spec.ts'), true);
  assert.equal(isTestFile('tests/wm/portfolio.ts'), true);
  assert.equal(isTestFile('src/utils/calc.test.mjs'), true);
  assert.equal(isTestFile('src/components/Button.tsx'), false);
  assert.equal(isTestFile('package.json'), false);
});

test('detectRepoScripts detects pnpm and puts Playwright/test scripts first', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-scripts-'));
  try {
    const repo = await initFeatureRepo(tmp, '');
    const info = await detectRepoScripts(repo);
    assert.equal(info.packageManager, 'pnpm');
    assert.equal(info.scripts[0].name, 'pw:wm');
    assert.equal(info.scripts[0].runCmd, 'pnpm pw:wm');
    assert.equal(info.scripts[0].isPlaywright, true);
    assert.equal(info.scripts[1].name, 'test');
    assert.equal(info.scripts[1].isTest, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Azure DevOps PR listing, branch listing, and target inspection work end-to-end', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-azdo-'));
  try {
    const repo = await initFeatureRepo(tmp, 'https://dev.azure.com/carnegie/Portal/_git/portal');
    const fakeAz = await writeStub(
      tmp,
      'fake-az',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('azure-cli 2.60.0'); process.exit(0); }
      const pr = {
        pullRequestId: 421,
        title: 'Add multiply support',
        description: 'Expose mul(a, b) in calc and cover in WM e2e.',
        status: 'active',
        createdBy: { displayName: 'Joacim' },
        sourceRefName: 'refs/heads/feat/multiply',
        targetRefName: 'refs/heads/main',
        creationDate: '2026-12-09T10:00:00Z',
        isDraft: false
      };
      if (args.includes('list')) { console.log(JSON.stringify([pr])); process.exit(0); }
      if (args.includes('show')) { console.log(JSON.stringify(pr)); process.exit(0); }
      process.exit(1);
      `
    );

    const scm = await detectScm(repo, { az: fakeAz });
    assert.equal(scm.provider, 'azdo');
    assert.equal(scm.defaultBranch, 'main');
    assert.equal(scm.cliAvailable, true);

    const { branches } = await listLocalBranches(repo, { bins: { az: fakeAz } });
    const feat = branches.find((b) => b.name === 'feat/multiply');
    assert.ok(feat);
    assert.equal(feat.aheadCount, 1);

    const { prs } = await listPullRequests(repo, { bins: { az: fakeAz } });
    assert.equal(prs.length, 1);
    assert.equal(prs[0].id, '421');
    assert.equal(prs[0].sourceBranch, 'feat/multiply');
    assert.match(prs[0].url, /dev\.azure\.com\/carnegie\/Portal\/_git\/portal\/pullrequest\/421/);

    const inspected = await inspectTarget(repo, {
      kind: 'pr',
      prId: '421',
      bins: { az: fakeAz }
    });
    assert.equal(inspected.diffFiles, 2);
    assert.deepEqual(inspected.testFiles, ['e2e/calc.spec.ts']);
    assert.deepEqual(inspected.sourceFiles, ['src/calc.js']);
    assert.match(inspected.diffPatch, /export const mul/);
    assert.match(inspected.suggestedPrompt, /Add multiply support/);
    assert.notEqual(inspected.baseSha, inspected.targetSha);

    const branchInspected = await inspectTarget(repo, {
      kind: 'branch',
      branch: 'feat/multiply',
      bins: { az: fakeAz }
    });
    assert.match(branchInspected.suggestedPrompt, /Add multiply/);
    assert.doesNotMatch(branchInspected.suggestedPrompt, /feat\/multiply/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('listPullRequests degrades gracefully when CLI is missing', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-missing-'));
  try {
    const repo = await initFeatureRepo(tmp, 'https://github.com/acme/demo.git');
    const res = await listPullRequests(repo, {
      bins: { gh: path.join(tmp, 'nonexistent-gh') }
    });
    assert.equal(res.provider, 'github');
    assert.equal(res.cliAvailable, false);
    assert.deepEqual(res.prs, []);
    assert.match(res.error, /GitHub CLI/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('detectScm probes CLI via executable lookup without spawning --version', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-probe-'));
  const origPath = process.env.PATH;
  try {
    const repo = await initFeatureRepo(tmp, 'https://dev.azure.com/carnegie/Portal/_git/portal');
    // Stub exits non-zero if --version is ever invoked; lookup must not execute it.
    const slowAz = await writeStub(tmp, 'az-probe-test', 'process.exit(1);');
    const nonExec = path.join(tmp, 'az-nonexec');
    await writeFile(nonExec, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(nonExec, 0o644);

    assert.equal((await detectScm(repo, { az: slowAz })).cliAvailable, true);
    assert.equal((await detectScm(repo, { az: nonExec })).cliAvailable, false);

    process.env.PATH = `${tmp}${path.delimiter}${origPath ?? ''}`;
    assert.equal((await detectScm(repo, { az: 'az-probe-test' })).cliAvailable, true);
    assert.equal((await detectScm(repo, { az: 'az-nonexec' })).cliAvailable, false);
  } finally {
    process.env.PATH = origPath;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspectTarget excludes deleted test files and avoids {old => new} rename syntax', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-del-ren-'));
  try {
    const repo = path.join(tmp, 'repo');
    await execFileAsync('git', ['init', '-b', 'main', repo]);
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'dev@example.com']);
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Dev']);
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(path.join(repo, 'app.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'tests/deleted.test.mjs'), 'console.log("old");\n', 'utf8');
    await writeFile(path.join(repo, 'tests/old-name.test.mjs'), 'console.log("same");\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'base']);

    await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feat/cleanup']);
    await writeFile(path.join(repo, 'app.js'), 'export const a = 2;\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'rm', 'tests/deleted.test.mjs']);
    await execFileAsync('git', [
      '-C',
      repo,
      'mv',
      'tests/old-name.test.mjs',
      'tests/new-name.test.mjs'
    ]);
    await writeFile(path.join(repo, 'tests/added.test.mjs'), 'console.log("new");\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'cleanup tests']);
    await execFileAsync('git', ['-C', repo, 'checkout', 'main']);

    const inspected = await inspectTarget(repo, { kind: 'branch', branch: 'feat/cleanup' });
    assert.deepEqual(inspected.testFiles.toSorted(), [
      'tests/added.test.mjs',
      'tests/new-name.test.mjs'
    ]);
    assert.deepEqual(inspected.deletedTestFiles.toSorted(), [
      'tests/deleted.test.mjs',
      'tests/old-name.test.mjs'
    ]);
    assert.ok(inspected.changedFiles.every((f) => !f.includes(' => ')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('parsePnpmWorkspacePackages reads only packages entries and ignores other keys', () => {
  assert.deepEqual(
    parsePnpmWorkspacePackages(`
# Workspace config
packages:
  - 'apps/*' # frontend apps
  - "packages/*"
  - '!**/excluded/**'

onlyBuiltDependencies:
  - esbuild
`),
    ['apps/*', 'packages/*', '!**/excluded/**']
  );

  // Flow array syntax
  assert.deepEqual(parsePnpmWorkspacePackages(`packages: ['apps/*', "libs/*"]`), [
    'apps/*',
    'libs/*'
  ]);

  // Portal-style pnpm-workspace.yaml without packages: key
  assert.deepEqual(
    parsePnpmWorkspacePackages(`
overrides:
  axios: ^1.13.5
onlyBuiltDependencies:
  - esbuild
`),
    []
  );
});

test('detectRepoScripts discovers pnpm monorepo workspaces and generates filter commands', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-monorepo-'));
  try {
    await writeFile(
      path.join(tmp, 'pnpm-workspace.yaml'),
      `packages:\n  - 'apps/*'\n  - 'packages/*'\n  - '!apps/ignored'\n\nonlyBuiltDependencies:\n  - esbuild\n`,
      'utf8'
    );
    await writeFile(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'portal-mono',
        packageManager: 'pnpm@11.8.0',
        scripts: {
          'dev:all': 'concurrently "pnpm dev" "pnpm mcp-playwright"',
          'mcp-playwright': 'npx playwright run-server',
          'pw:ci': 'playwright test',
          'unit-tests': 'vitest run'
        }
      }),
      'utf8'
    );
    await mkdir(path.join(tmp, 'apps/web'), { recursive: true });
    await writeFile(
      path.join(tmp, 'apps/web/package.json'),
      JSON.stringify({
        name: '@portal/web',
        scripts: { 'unit-tests': 'vitest run', 'pw:wm': 'playwright test --project=wm' }
      }),
      'utf8'
    );
    await mkdir(path.join(tmp, 'apps/admin'), { recursive: true });
    await writeFile(
      path.join(tmp, 'apps/admin/package.json'),
      JSON.stringify({
        scripts: { test: 'vitest run' }
      }),
      'utf8'
    );
    await mkdir(path.join(tmp, 'apps/ignored'), { recursive: true });
    await writeFile(
      path.join(tmp, 'apps/ignored/package.json'),
      JSON.stringify({ name: '@portal/ignored', scripts: { test: 'vitest run' } }),
      'utf8'
    );

    const info = await detectRepoScripts(tmp);
    assert.equal(info.packageManager, 'pnpm');
    assert.deepEqual(
      info.workspaces.map((w) => w.path),
      ['', 'apps/admin', 'apps/web']
    );

    const byCmd = new Map(info.scripts.map((s) => [s.runCmd, s]));
    assert.equal(byCmd.get('pnpm pw:ci')?.isPlaywright, true);
    assert.equal(byCmd.get('pnpm dev:all')?.isPlaywright, false);
    assert.equal(byCmd.get('pnpm mcp-playwright')?.isPlaywright, false);
    assert.equal(byCmd.get('pnpm unit-tests')?.isTest, true);

    const webUnit = byCmd.get('pnpm --filter @portal/web run unit-tests');
    assert.ok(webUnit);
    assert.equal(webUnit.workspacePath, 'apps/web');
    assert.equal(webUnit.packageName, '@portal/web');

    // Nameless workspace falls back to ./relative-path filter
    const adminTest = byCmd.get('pnpm --filter ./apps/admin run test');
    assert.ok(adminTest);
    assert.equal(adminTest.workspacePath, 'apps/admin');

    // Negated workspace is excluded
    assert.equal(
      info.scripts.some((s) => s.workspacePath === 'apps/ignored'),
      false
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('detectRepoScripts supports package.json workspaces and nested standalone packages', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-nested-'));
  try {
    // 1. Polyglot repo with no root package.json (like ClientPortal)
    const poly = path.join(tmp, 'poly');
    await mkdir(path.join(poly, 'src/ClientPortal.FrontEnd'), { recursive: true });
    await writeFile(path.join(poly, 'src/ClientPortal.FrontEnd/pnpm-lock.yaml'), '', 'utf8');
    await writeFile(
      path.join(poly, 'src/ClientPortal.FrontEnd/package.json'),
      JSON.stringify({
        name: 'client-portal-front-end',
        scripts: { test: 'vitest run', 'test:e2e': 'playwright test' }
      }),
      'utf8'
    );
    const polyInfo = await detectRepoScripts(poly);
    assert.equal(polyInfo.packageManager, 'pnpm');
    assert.equal(polyInfo.scripts[0].runCmd, 'pnpm --dir src/ClientPortal.FrontEnd run test:e2e');
    assert.equal(polyInfo.scripts[0].isPlaywright, true);
    assert.equal(polyInfo.scripts[1].runCmd, 'pnpm --dir src/ClientPortal.FrontEnd run test');

    // 2. npm workspaces in root package.json
    const npmMono = path.join(tmp, 'npm-mono');
    await mkdir(path.join(npmMono, 'packages/core'), { recursive: true });
    await writeFile(
      path.join(npmMono, 'package.json'),
      JSON.stringify({
        name: 'root',
        workspaces: ['packages/*'],
        scripts: { test: 'npm test --workspaces' }
      }),
      'utf8'
    );
    await writeFile(
      path.join(npmMono, 'packages/core/package.json'),
      JSON.stringify({ name: '@demo/core', scripts: { test: 'node --test' } }),
      'utf8'
    );
    const npmInfo = await detectRepoScripts(npmMono);
    assert.equal(npmInfo.packageManager, 'npm');
    assert.ok(npmInfo.scripts.some((s) => s.runCmd === 'npm test'));
    assert.ok(npmInfo.scripts.some((s) => s.runCmd === 'npm --workspace @demo/core run test'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspectTarget prefers fresher origin/<base> over stale local base branch', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-stale-base-'));
  const repo = path.join(tmp, 'repo');
  try {
    await execFileAsync('git', ['init', '-b', 'master', repo]);
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'Test']);

    await writeFile(path.join(repo, 'app.js'), 'export const a = 1;\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'initial']);
    const staleMasterSha = (
      await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])
    ).stdout.trim();

    // Advance commits on an unrelated branch and point refs/remotes/origin/master there
    await writeFile(path.join(repo, 'unrelated.test.js'), 'export const u = 1;\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-m', 'unrelated master PR']);
    const freshOriginMasterSha = (
      await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])
    ).stdout.trim();
    await execFileAsync('git', [
      '-C',
      repo,
      'update-ref',
      'refs/remotes/origin/master',
      freshOriginMasterSha
    ]);

    // Branch feature off the fresh origin/master commit with subject + body
    await execFileAsync('git', ['-C', repo, 'checkout', '-b', 'feature/dp-label']);
    await writeFile(path.join(repo, 'dp.js'), 'export const DP = "Direktpension";\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', [
      '-C',
      repo,
      'commit',
      '-m',
      'Add DP label',
      '-m',
      '- Added DP to AccountType\n- Updated en/sv translations'
    ]);

    // Reset local master back to the stale commit
    await execFileAsync('git', ['-C', repo, 'branch', '-f', 'master', staleMasterSha]);

    const { branches } = await listLocalBranches(repo);
    const feat = branches.find((b) => b.name === 'feature/dp-label');
    assert.equal(feat?.aheadCount, 1);

    const inspected = await inspectTarget(repo, { kind: 'branch', branch: 'feature/dp-label' });
    assert.equal(inspected.baseSha, freshOriginMasterSha);
    assert.deepEqual(inspected.changedFiles, ['dp.js']);
    assert.deepEqual(inspected.testFiles, []);
    assert.equal(inspected.commitCount, 1);
    assert.equal(inspected.commits.length, 1);
    assert.equal(inspected.commits[0].subject, 'Add DP label');
    assert.match(inspected.commits[0].body, /Added DP to AccountType/);
    assert.match(inspected.suggestedPrompt, /Add DP label/);
    assert.match(inspected.suggestedPrompt, /Added DP to AccountType/);
    assert.match(inspected.suggestedPrompt, /Updated en\/sv translations/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspectTarget pulls PR commits from GitHub and fetches remote base/head regardless of stale local main', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-gh-pr-'));
  const remoteRepo = path.join(tmp, 'remote.git');
  const workRepo = path.join(tmp, 'work');
  const staleRepo = path.join(tmp, 'stale');
  try {
    await execFileAsync('git', ['init', '--bare', remoteRepo]);
    await execFileAsync('git', ['init', '-b', 'main', workRepo]);
    await execFileAsync('git', ['-C', workRepo, 'config', 'user.email', 'dev@example.com']);
    await execFileAsync('git', ['-C', workRepo, 'config', 'user.name', 'Dev']);
    await execFileAsync('git', ['-C', workRepo, 'remote', 'add', 'origin', remoteRepo]);

    await writeFile(path.join(workRepo, 'app.js'), 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['-C', workRepo, 'add', '.']);
    await execFileAsync('git', ['-C', workRepo, 'commit', '-m', 'initial']);
    await execFileAsync('git', ['-C', workRepo, 'push', '-u', 'origin', 'main']);

    // Clone a stale local checkout before newer main & PR commits exist on remote
    await execFileAsync('git', ['clone', remoteRepo, staleRepo]);
    await execFileAsync('git', [
      '-C',
      staleRepo,
      'remote',
      'set-url',
      'origin',
      'https://github.com/acme/portal.git'
    ]);
    await execFileAsync('git', [
      '-C',
      staleRepo,
      'config',
      'remote.origin.fetch',
      '+refs/heads/*:refs/remotes/origin/*'
    ]);

    // Advance remote main so staleRepo's local main & origin/main are behind
    await writeFile(path.join(workRepo, 'other.js'), 'export const other = true;\n', 'utf8');
    await execFileAsync('git', ['-C', workRepo, 'add', '.']);
    await execFileAsync('git', ['-C', workRepo, 'commit', '-m', 'Advance remote main']);
    await execFileAsync('git', ['-C', workRepo, 'push', 'origin', 'main']);
    const baseOid = (
      await execFileAsync('git', ['-C', workRepo, 'rev-parse', 'HEAD'])
    ).stdout.trim();

    // Create 2 feature commits on PR branch and push to remote
    await execFileAsync('git', ['-C', workRepo, 'checkout', '-b', 'feat/dp']);
    await writeFile(path.join(workRepo, 'dp.js'), 'export const DP = "DP";\n', 'utf8');
    await execFileAsync('git', ['-C', workRepo, 'add', '.']);
    await execFileAsync('git', [
      '-C',
      workRepo,
      'commit',
      '-m',
      'Add DP account type',
      '-m',
      'Register DP in enum and validators.'
    ]);
    const c1 = (await execFileAsync('git', ['-C', workRepo, 'rev-parse', 'HEAD'])).stdout.trim();

    await writeFile(path.join(workRepo, 'dp.js'), 'export const DP = "Direktpension";\n', 'utf8');
    await execFileAsync('git', ['-C', workRepo, 'add', '.']);
    await execFileAsync('git', [
      '-C',
      workRepo,
      'commit',
      '-m',
      'Add Swedish translation for DP',
      '-m',
      'Show Direktpension in UI labels.'
    ]);
    const headOid = (
      await execFileAsync('git', ['-C', workRepo, 'rev-parse', 'HEAD'])
    ).stdout.trim();
    await execFileAsync('git', ['-C', workRepo, 'push', 'origin', 'feat/dp']);

    // Delegate git fetch to local bare remote while keeping GitHub origin URL for detectScm
    const fakeGit = await writeStub(
      tmp,
      'fake-git',
      `
      const { execFileSync } = require('node:child_process');
      const args = process.argv.slice(2);
      const fetchIdx = args.indexOf('fetch');
      if (fetchIdx !== -1) {
        const originIdx = args.indexOf('origin', fetchIdx);
        if (originIdx !== -1) args[originIdx] = ${JSON.stringify(remoteRepo)};
      }
      try {
        const out = execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        process.stdout.write(out);
      } catch (e) {
        if (e.stderr) process.stderr.write(e.stderr);
        process.exit(e.status || 1);
      }
      `
    );

    const fakeGh = await writeStub(
      tmp,
      'fake-gh',
      `
      console.log(JSON.stringify({
        number: 77,
        title: 'Direct pension label',
        body: 'Support DP account type.',
        state: 'OPEN',
        author: { login: 'joacim' },
        headRefName: 'feat/dp',
        baseRefName: 'main',
        headRefOid: ${JSON.stringify(headOid)},
        baseRefOid: ${JSON.stringify(baseOid)},
        createdAt: '2026-12-11T09:00:00Z',
        isDraft: false,
        url: 'https://github.com/acme/portal/pull/77',
        commits: [
          { oid: ${JSON.stringify(c1)}, messageHeadline: 'Add DP account type', messageBody: 'Register DP in enum and validators.' },
          { oid: 'deadbeef0000', messageHeadline: "Merge branch 'main' into feat/dp", messageBody: '' },
          { oid: ${JSON.stringify(headOid)}, messageHeadline: 'Add Swedish translation for DP', messageBody: 'Show Direktpension in UI labels.' }
        ]
      }));
      `
    );

    const inspected = await inspectTarget(staleRepo, {
      kind: 'pr',
      prId: '77',
      bins: { git: fakeGit, gh: fakeGh }
    });
    assert.equal(inspected.baseSha, baseOid);
    assert.equal(inspected.targetSha, headOid);
    assert.deepEqual(inspected.changedFiles, ['dp.js']);
    assert.equal(inspected.commitCount, 2);
    assert.deepEqual(
      inspected.commits.map((c) => c.subject),
      ['Add DP account type', 'Add Swedish translation for DP']
    );
    assert.match(inspected.suggestedPrompt, /Register DP in enum and validators\./);
    assert.match(inspected.suggestedPrompt, /Show Direktpension in UI labels\./);
    assert.doesNotMatch(inspected.suggestedPrompt, /Merge branch 'main'/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspectTarget pulls Azure DevOps PR commits in chronological order and enriches truncated comments', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'token-lab-scm-azdo-commits-'));
  try {
    const repo = await initFeatureRepo(tmp, 'https://dev.azure.com/carnegie/Portal/_git/portal');
    await execFileAsync('git', ['-C', repo, 'checkout', 'feat/multiply']);
    await writeFile(path.join(repo, 'src/div.js'), 'export const div = (a, b) => a / b;\n', 'utf8');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', [
      '-C',
      repo,
      'commit',
      '-m',
      'Add divide helper',
      '-m',
      'Full body stored in git for divide edge cases.'
    ]);
    const headSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim();
    const firstSha = (
      await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD~1'])
    ).stdout.trim();
    const baseSha = (await execFileAsync('git', ['-C', repo, 'rev-parse', 'main'])).stdout.trim();
    await execFileAsync('git', ['-C', repo, 'checkout', 'main']);

    const fakeAz = await writeStub(
      tmp,
      'fake-az-commits',
      `
      const args = process.argv.slice(2);
      if (args.includes('show')) {
        console.log(JSON.stringify({
          pullRequestId: 501,
          title: 'Math helpers',
          description: '',
          status: 'active',
          createdBy: { displayName: 'Joacim' },
          sourceRefName: 'refs/heads/feat/multiply',
          targetRefName: 'refs/heads/main',
          lastMergeSourceCommit: { commitId: ${JSON.stringify(headSha)} },
          lastMergeTargetCommit: { commitId: ${JSON.stringify(baseSha)} },
          repository: { id: 'repo-guid-1', project: { name: 'Portal' } },
          creationDate: '2026-12-11T10:00:00Z',
          isDraft: false
        }));
        process.exit(0);
      }
      if (args.includes('invoke') && args.includes('pullRequestCommits')) {
        // AzDO returns commits newest-first
        console.log(JSON.stringify({
          value: [
            { commitId: ${JSON.stringify(headSha)}, comment: 'Add divide helper', commentTruncated: true },
            { commitId: '0000000000', comment: "Merge branch 'main' into feat/multiply", commentTruncated: false },
            { commitId: ${JSON.stringify(firstSha)}, comment: 'Add multiply helper and e2e spec\\n\\nCovers WM flow.', commentTruncated: false }
          ]
        }));
        process.exit(0);
      }
      process.exit(1);
      `
    );

    const inspected = await inspectTarget(repo, {
      kind: 'pr',
      prId: '501',
      bins: { az: fakeAz }
    });
    assert.equal(inspected.commitCount, 2);
    assert.deepEqual(
      inspected.commits.map((c) => c.subject),
      ['Add multiply helper and e2e spec', 'Add divide helper']
    );
    assert.match(inspected.commits[0].body, /Covers WM flow\./);
    assert.match(inspected.commits[1].body, /Full body stored in git for divide edge cases\./);
    assert.match(inspected.suggestedPrompt, /Commits:/);
    assert.match(inspected.suggestedPrompt, /Covers WM flow\./);
    assert.match(inspected.suggestedPrompt, /Full body stored in git for divide edge cases\./);
    assert.doesNotMatch(inspected.suggestedPrompt, /Merge branch 'main'/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
