import './isolated-home.mjs';
import { runtimeEntry } from '../src/runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkUpdate, detectInstallation, notifyUpdate, update, formatUpdate, runCommand } from '../src/update.mjs';
import { runMenu } from '../src/menu.mjs';
import { refreshIntegrations, setup } from '../src/setup.mjs';
import { connect, inspectHookOwnership } from '../src/integrations.mjs';
import { writeJson, readJson } from '../src/storage.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "mmx update 'quoted' "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'); mkdirSync(root);
  return { dir, root, home: join(dir, 'home') };
}
const release = { current: '0.1.1', latest: '0.1.2', node: '>=22', available: true };
const fetcher = value => async () => ({ ok: true, json: async () => ({ name: '@mindmux/cli', version: '0.1.2', engines: { node: '>=22' }, ...value }) });

test('release check uses semver, daily cache, forced refresh and rejects bad metadata', async t => {
  const f = fixture(t), cachePath = join(f.dir, 'cache.json');
  let requests = 0;
  const request = async (...args) => { requests++; assert.match(args[0], /^https:\/\/registry.npmjs.org\//); return fetcher()(...args); };
  assert.equal((await checkUpdate({ current: '0.1.1', cachePath, fetcher: request, now: 100 })).available, true);
  assert.equal((await checkUpdate({ current: '0.1.3', cachePath, fetcher: request, now: 101 })).available, false);
  assert.equal(requests, 1);
  await checkUpdate({ current: '0.1.1', cachePath, fetcher: request, force: true, now: 102 });
  assert.equal(requests, 2);
  await checkUpdate({ current: '0.1.1', cachePath, fetcher: request, now: 86400103 });
  assert.equal(requests, 3);
  for (const data of [{ name: 'wrong' }, { version: '0.2.0-beta.1' }, { version: 'garbage' }, { engines: { node: 'invalid range' } }]) {
    await assert.rejects(checkUpdate({ cachePath, force: true, fetcher: fetcher(data) }), /Registry returned/);
  }
  assert.equal((await checkUpdate({ current: '0.1.2-dev.1', cachePath, force: true, fetcher: fetcher() })).available, true);
});

test('explicit npm checks allow 15 seconds while passive notifications stay short', async t => {
  const cachePath = join(fixture(t).dir, 'cache');
  const timeout = t.mock.method(AbortSignal, 'timeout');
  await checkUpdate({ force: true, cachePath, fetcher: fetcher() });
  await notifyUpdate({ argv: ['status'], stdin: { isTTY: true }, stderr: { isTTY: true }, env: {},
    check: options => checkUpdate({ ...options, force: true, cachePath, fetcher: fetcher() }) });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [15_000, 800]);
});

test('Agent can safely retry a timed out registry check before installation', async t => {
  const cachePath = join(fixture(t).dir, 'cache');
  const slow = async () => { throw new DOMException('deadline', 'TimeoutError'); };
  await assert.rejects(checkUpdate({ cachePath, timeout: 50, fetcher: slow }), {
    code: 'UPDATE_CHECK_TIMEOUT', retryable: true, outcome: 'not-started', message: /50 ms/,
  });
  assert.equal((await checkUpdate({ force: true, cachePath, fetcher: fetcher() })).latest, '0.1.2');
});

test('failed passive checks are cached and corrupt/unwritable caches do not block checks', async t => {
  const f = fixture(t), cachePath = join(f.dir, 'cache.json');
  let calls = 0;
  const offline = async () => { calls++; throw new Error('offline'); };
  await assert.rejects(checkUpdate({ cachePath, fetcher: offline, now: 100 }), /offline/);
  assert.equal((await checkUpdate({ cachePath, fetcher: offline, now: 101 })).available, false);
  assert.equal(calls, 1);
  await assert.rejects(checkUpdate({ cachePath, fetcher: offline, now: 102, force: true }), /offline/);
  writeFileSync(cachePath, '{broken');
  assert.equal((await checkUpdate({ cachePath, fetcher: fetcher() })).latest, '0.1.2');
  const unwritable = join(f.dir, 'file'); writeFileSync(unwritable, 'not a directory');
  assert.equal((await checkUpdate({ cachePath: join(unwritable, 'cache'), fetcher: fetcher() })).latest, '0.1.2');
});

test('notifications are TTY-only and exclude MCP, hooks, JSON, CI and opt-outs', async () => {
  let checks = 0, text = '';
  const input = { isTTY: true }, output = { isTTY: true, write: value => { text += value; } };
  const options = { stdin: input, stderr: output, env: {}, check: async () => { checks++; return release; } };
  for (const argv of [[], ['setup'], ['status'], ['doctor'], ['--project', '/tmp/project', 'status']]) await notifyUpdate({ ...options, argv });
  assert.equal(checks, 5); assert.match(text, /Run mmx update/);
  for (const argv of [['hook', 'prompt'], ['--project', '/tmp/project', 'mcp', 'serve'], ['mcp', 'serve'], ['brain', 'read', 'a'], ['status', '--json'], ['--version'], ['status', '--help'], ['setup', '--yes'], ['setup', '--non-interactive'], ['setup', '-agent']]) await notifyUpdate({ ...options, argv });
  for (const env of [{ CI: '1' }, { NO_UPDATE_NOTIFIER: '1' }, { MINDMUX_NO_UPDATE_CHECK: '1' }]) await notifyUpdate({ ...options, env, argv: ['status'] });
  await notifyUpdate({ ...options, stdin: {}, argv: ['status'] });
  assert.equal(checks, 5);
  await notifyUpdate({ ...options, argv: ['status'], check: async () => { throw new Error('timeout'); } });
});

test('installation ownership uses canonical global roots, not package-manager environment hints', async t => {
  const f = fixture(t), npmRoot = join(f.dir, 'npm/lib/node_modules'), pnpmRoot = join(f.dir, 'pnpm/node_modules');
  const packageRoot = join(npmRoot, '@mindmux/cli'); mkdirSync(packageRoot, { recursive: true }); mkdirSync(pnpmRoot, { recursive: true });
  const run = async name => name === 'npm' ? npmRoot : pnpmRoot;
  assert.equal((await detectInstallation({ packageRoot, run })).manager, 'npm');
  mkdirSync(join(pnpmRoot, '@mindmux')); symlinkSync(packageRoot, join(pnpmRoot, '@mindmux/cli'));
  assert.equal((await detectInstallation({ packageRoot, run })).kind, 'unknown');
  assert.equal((await detectInstallation({ packageRoot, run, manager: 'pnpm' })).manager, 'pnpm');
  await assert.rejects(detectInstallation({ packageRoot, run, manager: 'yarn' }), /--manager/);
  writeFileSync(join(packageRoot, '.git'), 'gitdir: worktree');
  assert.equal((await detectInstallation({ packageRoot, run })).kind, 'source');
  const local = join(f.root, 'node_modules/@mindmux/cli'); mkdirSync(local, { recursive: true });
  assert.equal((await detectInstallation({ packageRoot: local, run })).kind, 'local');
});

function updateDependencies(f, manager = 'npm') {
  const calls = [], globalRoot = join(f.dir, 'global/node_modules');
  const installation = { kind: 'global', manager, globalRoot, path: join(globalRoot, '@mindmux/cli') };
  const deps = {
    home: f.home, check: async () => release, detect: async () => installation, current: '0.1.1', write: () => {},
    run: async (command, args) => {
      calls.push({ command, args });
      if (args[0] === 'root') return globalRoot;
      if (args.includes('--refresh-integrations')) return JSON.stringify({ refreshed: true, agents: ['codex'] });
      if (args.includes('--version')) return '0.1.2';
      return '';
    },
  };
  return { deps, calls, installation };
}

test('npm/pnpm updates pin the checked version, re-resolve paths and refresh through the new CLI', async t => {
  for (const manager of ['npm', 'pnpm']) {
    const f = fixture(t), { deps, calls } = updateDependencies(f, manager);
    const result = await update(f.root, { yes: true }, deps);
    assert.equal(result.status, 'updated'); assert.equal(result.warnings.length, 0);
    assert.deepEqual(calls[0], { command: manager, args: [manager === 'npm' ? 'install' : 'add', '-g', '@mindmux/cli@0.1.2', '--registry=https://registry.npmjs.org'] });
    assert.ok(calls.find(c => c.args.includes('--refresh-integrations')).args.includes(f.root));
    assert.equal(existsSync(join(f.home, 'update.lock')), false);
  }
});

test('check-only, current, manual and cancellation never invoke installation', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  assert.equal((await update(f.root, { check: true }, deps)).status, 'available');
  assert.equal((await update(f.root, {}, { ...deps, check: async () => ({ ...release, available: false }) })).status, 'current');
  assert.equal((await update(f.root, { yes: true }, { ...deps, detect: async () => ({ kind: 'source', path: f.root }) })).status, 'manual');
  assert.equal((await update(f.root, {}, { ...deps, prompts: { confirm: async () => false } })).status, 'cancelled');
  assert.deepEqual(calls, []);
  await assert.rejects(update(f.root, { yes: true }, { ...deps, check: async () => ({ ...release, node: '>=999' }) }), /Upgrade Node/);
});

test('installation changes, locks, failed installs and version mismatches stop without refreshing', async t => {
  const f = fixture(t), { deps, calls, installation } = updateDependencies(f);
  let count = 0;
  await assert.rejects(update(f.root, { yes: true }, { ...deps, detect: async () => count++ ? { ...installation, path: 'changed' } : installation }), /changed/);
  assert.deepEqual(calls, []);
  mkdirSync(join(f.home, 'update.lock'));
  await assert.rejects(update(f.root, { yes: true }, deps), /Another update/);
  rmSync(join(f.home, 'update.lock'), { recursive: true });
  await assert.rejects(update(f.root, { yes: true }, { ...deps, run: async () => { throw new Error('EACCES'); } }), /installation failed/);
  assert.equal(existsSync(join(f.home, 'update.lock')), false);
  await assert.rejects(update(f.root, { yes: true }, { ...deps, run: async (command, args) => args.includes('--version') ? '0.1.1' : deps.run(command, args) }), /version verification failed/);
  assert.ok(!calls.some(c => c.args.includes('--refresh-integrations')));
});

test('refresh failure and PATH shadowing are reported as partial completion', async t => {
  const f = fixture(t), { deps } = updateDependencies(f);
  const report = await update(f.root, { yes: true }, { ...deps, run: async (command, args) => {
    if (args.includes('--refresh-integrations')) throw new Error('foreign config');
    if (command === 'mmx') return '0.0.1';
    return deps.run(command, args);
  } });
  assert.equal(report.status, 'updated'); assert.equal(report.warnings.length, 2);
  assert.match(formatUpdate(report), /could not be refreshed/);
  assert.doesNotMatch(formatUpdate(report), /✓ Refreshed/);
});

test('offline refresh preserves Brain, credentials and foreign configuration without any Cloud access', async t => {
  const f = fixture(t), oldHome = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = f.home;
  t.after(() => { if (oldHome === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = oldHome; });
  const foreign = join(f.root, '.mcp.json'); writeJson(foreign, { mcpServers: { other: { command: 'foreign' } } });
  await setup(f.root, { local: true, yes: true, json: true, agent: 'claude-code' }, { probe: async () => ({ recall: true }) });
  // Cloud binding with no credentials: a refresh must not try logging in or reading Cloud.
  writeJson(join(f.root, '.mindmux/preferences.json'), { cloudBrain: { enabled: true, brainId: 'unchanged-brain' }, keep: true });
  writeJson(join(f.home, 'auth/credentials.json'), { keep: 'secret fixture' });
  const prefs = readFileSync(join(f.root, '.mindmux/preferences.json'), 'utf8');
  const auth = readFileSync(join(f.home, 'auth/credentials.json'), 'utf8');
  const original = readFileSync(join(f.root, 'brain/index.md'), 'utf8');
  connect(f.root, 'cursor');
  const result = await refreshIntegrations(f.root);
  assert.deepEqual(result.agents, ['claude-code', 'cursor']);
  assert.equal(readFileSync(join(f.root, '.mindmux/preferences.json'), 'utf8'), prefs);
  assert.equal(readFileSync(join(f.home, 'auth/credentials.json'), 'utf8'), auth);
  assert.equal(readFileSync(join(f.root, 'brain/index.md'), 'utf8'), original);
  assert.equal(readJson(foreign).mcpServers.other.command, 'foreign');
  assert.equal(readJson(foreign).mcpServers.mindmux.command, runtimeEntry());
  assert.deepEqual(readJson(foreign).mcpServers.mindmux.args, ['--project', f.root, 'mcp', 'serve']);
  const run = promisify(execFile);
  const child = await run(process.execPath, [new URL('../bin/mmx.mjs', import.meta.url).pathname, '--project', f.root, 'update', '--refresh-integrations', '--json'], { env: { ...process.env, MINDMUX_HOME: f.home } });
  assert.equal(JSON.parse(child.stdout).refreshed, true);
});

test('refresh rolls back all managed files on invalid configuration and respects setup locks', async t => {
  const f = fixture(t), oldHome = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = f.home;
  t.after(() => { if (oldHome === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = oldHome; });
  connect(f.root, 'claude-code'); connect(f.root, 'codex');
  const rules = join(f.root, 'CLAUDE.md'); writeFileSync(rules, 'Keep user guidance.\n'); const before = readFileSync(rules, 'utf8');
  writeFileSync(join(f.root, '.codex/hooks.json'), '{broken');
  await assert.rejects(refreshIntegrations(f.root), /Invalid JSON/);
  assert.equal(readFileSync(rules, 'utf8'), before);
  assert.equal(readFileSync(join(f.root, '.codex/hooks.json'), 'utf8'), '{broken');
  mkdirSync(join(f.root, '.mindmux/cli/setup.lock'));
  await assert.rejects(refreshIntegrations(f.root), /Another setup/);
});

test('interactive menu exits after an update instead of reusing the old process', async t => {
  const f = fixture(t); let calls = 0;
  await runMenu(f.root, { write: () => {}, prompts: { choose: async (_message, options) => {
    calls++; assert.equal(calls, 1); return options.find(option => option.name === 'Check for CLI updates').value;
  } }, run: async args => { assert.deepEqual(args, ['update']); return { status: 'updated' }; } });
  assert.equal(calls, 1);
});

test('Codex Interrupt respects the three-second limit on install and refresh of older hooks', async t => {
  const f = fixture(t);
  const oldHome = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = f.home;
  t.after(() => { if (oldHome === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = oldHome; });
  connect(f.root, 'codex');
  connect(f.root, 'claude-code');
  const path = join(f.root, '.codex/hooks.json');
  const hooks = readJson(path).hooks;
  assert.equal(hooks.Interrupt[0].hooks[0].timeout, 3);
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    assert.equal(hooks[event][0].hooks[0].timeout, 10);
    assert.equal(readJson(join(f.root, '.claude/settings.local.json')).hooks[event][0].hooks[0].timeout, 10);
  }
  // Model a v0.1.4 configuration, plus another tool's unrelated handler.
  hooks.Interrupt[0].hooks[0].timeout = 10;
  const foreign = { hooks: [{ type: 'command', command: 'echo foreign-interrupt', timeout: 2 }] };
  hooks.Interrupt.push(foreign);
  writeJson(path, { hooks });
  await refreshIntegrations(f.root);
  await refreshIntegrations(f.root);
  const refreshed = readJson(path).hooks.Interrupt;
  assert.equal(refreshed.length, 2);
  assert.deepEqual(refreshed.find(group => group.hooks[0].command === 'echo foreign-interrupt'), foreign);
  assert.equal(refreshed.find(group => group.hooks[0].command !== 'echo foreign-interrupt').hooks[0].timeout, 3);
});


test('updates request all-project refresh by default from the newly installed CLI', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  const result = await update(f.root, { yes: true }, deps);
  assert.equal(result.status, 'updated');
  const refresh = calls.find(call => call.args.includes('--refresh-integrations'));
  assert.ok(refresh.args.includes('--all-projects'));
});

test('upgrade confirmation bounds the project list and cancellation never installs', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  const projects = Array.from({ length: 40 }, (_, i) => join(f.dir, `project-${i}`));
  const result = await update(f.root, {}, { ...deps, projects: () => ({ projects, warnings: [] }), prompts: { confirm: async message => {
    assert.match(message, /Check 40 project directories/);
    assert.match(message, /and 35 more/);
    assert.ok(message.includes(projects[0]));
    assert.ok(!message.includes(projects[39]));
    return false;
  } } });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(calls, []);
});

test('support diagnostics never check the registry or write notifier output in a real TTY', async () => {
  let checks = 0, output = '';
  for (const argv of [['doctor', '--support'], ['--project', '/tmp/fixture', 'doctor', '--support'], ['doctor', '--support=false']]) {
    await notifyUpdate({ argv, stdin: { isTTY: true }, stderr: { isTTY: true, write: value => { output += value; } }, env: {},
      check: async () => { checks++; return release; } });
  }
  assert.equal(checks, 0);
  assert.equal(output, '');
});

test('an interrupted updater owner is recovered without deleting a live or unowned lock', async t => {
  const f = fixture(t), lock = join(f.home, 'update.lock'); mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, '2147483647-00000000-0000-0000-0000-000000000000.owner'), '');
  const result = await update(f.root, { json: true }, { home: f.home, check: async () => ({ current: '0.1.11', latest: '0.1.11', available: false }), refresh: async () => ({ refreshed: false, warnings: [] }) });
  assert.equal(result.status, 'current'); assert.equal(existsSync(lock), false);
  mkdirSync(lock); writeFileSync(join(lock, `${process.pid}-00000000-0000-0000-0000-000000000000.owner`), '');
  await assert.rejects(update(f.root, { json: true }, { home: f.home, check: async () => ({ available: false }) }), /Another update/);
});


test('nonzero refresh preserves one-success/one-failure JSON and execution status', async t => {
  const f = fixture(t), { deps } = updateDependencies(f);
  const partial = { refreshed: true, projects: [
    { project: join(f.dir, 'good'), refreshed: true, status: 'refreshed' },
    { project: join(f.dir, 'conflict'), refreshed: false, status: 'failed', error: 'foreign edit' },
  ], skipped: [], warnings: ['conflict needs repair'] };
  const child = join(f.dir, 'refresh-child.mjs');
  writeFileSync(child, `console.log(${JSON.stringify(JSON.stringify(partial))});process.exit(1);`);
  const report = await update(f.root, { yes: true, json: true }, { ...deps, run: (name, args, options) => args.includes('--refresh-integrations') ? runCommand(process.execPath, [child], options) : deps.run(name, args) });
  assert.equal(report.status, 'updated');
  assert.deepEqual(report.refresh.projects, partial.projects);
  assert.equal(report.refresh.execution.succeeded, false); assert.equal(report.refresh.execution.exitCode, 1);
  assert.ok(report.warnings.includes('conflict needs repair'));
  assert.match(formatUpdate(report), /good/); assert.match(formatUpdate(report), /could not be refreshed/);
});

test('empty, truncated and wrong-shaped failure output never masquerade as refresh results', async t => {
  for (const stdout of ['', '{"refreshed":true', '{"refreshed":true,"projects":"invalid"}', 'null']) {
    const f = fixture(t), { deps } = updateDependencies(f);
    const report = await update(f.root, { yes: true, json: true }, { ...deps, run: async (name, args) => {
      if (args.includes('--refresh-integrations')) throw Object.assign(new Error('refresh failed'), { stdout, code: 1 });
      return deps.run(name, args);
    } });
    assert.equal(report.refresh, undefined); assert.ok(report.warnings.length > 0);
  }
});

test('valid output from an interrupted refresh remains explicitly incomplete', async t => {
  const f = fixture(t), { deps } = updateDependencies(f);
  const partial = { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] };
  const report = await update(f.root, { yes: true, json: true }, { ...deps, run: async (name, args) => {
    if (args.includes('--refresh-integrations')) throw Object.assign(new Error('timed out'), { stdout: JSON.stringify(partial), killed: true, signal: 'SIGTERM' });
    return deps.run(name, args);
  } });
  assert.deepEqual(report.refresh.projects, partial.projects);
  assert.equal(report.refresh.execution.interrupted, true); assert.equal(report.refresh.execution.succeeded, false);
  assert.equal(report.refresh.execution.signal, 'SIGTERM'); assert.ok(report.refresh.warnings.length > 0);
});

test('source and unsupported installations refresh integrations under the update lock', async t => {
  for (const kind of ['source', 'local', 'unknown']) {
    const f = fixture(t), { deps, calls } = updateDependencies(f);
    let refreshed = 0;
    const result = await update(f.root, { yes: true }, { ...deps,
      detect: async () => ({ kind, path: f.root, reason: 'Use original installer.' }),
      refresh: async (root, options) => {
        refreshed++; assert.equal(root, f.root); assert.equal(options.allProjects, true);
        assert.equal(existsSync(join(f.home, 'update.lock')), true);
        return { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: ['Inspect project trust.'] };
      },
    });
    assert.equal(refreshed, 1); assert.equal(result.status, 'manual'); assert.deepEqual(calls, []);
    assert.match(formatUpdate(result), /Refreshed integrations/); assert.match(formatUpdate(result), /Inspect project trust/);
    assert.equal(existsSync(join(f.home, 'update.lock')), false);
  }
});

test('manual source check is read-only and never refreshes or creates locks', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  const result = await update(f.root, { check: true }, { ...deps,
    detect: async () => ({ kind: 'source', path: f.root }),
    refresh: async () => { throw new Error('must not refresh'); },
  });
  assert.equal(result.status, 'available'); assert.deepEqual(calls, []); assert.equal(existsSync(f.home), false);
});

function miseDependencies(f) {
  const { deps, calls } = updateDependencies(f);
  const installation = { kind: 'mise', manager: 'mise', path: join(f.dir, 'mise/0.1.1/node_modules/@mindmux/cli'), command: '/verified/bin/mise', manual: false, version: '0.1.1' };
  return { calls, installation, deps: { ...deps,
    detectMise: async () => installation, detect: async () => { throw new Error('mise must not probe npm/pnpm'); },
    check: async () => { throw new Error('mise must not consult npm latest'); },
    miseInfo: async () => ({ ...release, manager: 'mise', requested: '0.1', policyLimited: true }),
    miseUpgrade: async (value, options) => {
      assert.equal(value, installation); assert.equal(options.latest, '0.1.2');
      assert.equal(existsSync(join(f.home, 'update.lock')), true);
      return { installedVersion: '0.1.2', exec: { command: installation.command, argsPrefix: ['exec', 'npm:@mindmux/cli@0.1.2', '--', 'mmx'] } };
    },
  } };
}

test('mise update refreshes through the verified explicit-version execution wrapper', async t => {
  const f = fixture(t), { deps, calls } = miseDependencies(f);
  const result = await update(f.root, { yes: true, manager: 'mise' }, deps);
  assert.equal(result.status, 'updated'); assert.equal(result.manager, 'mise');
  assert.deepEqual(calls[0], { command: '/verified/bin/mise', args: ['exec', 'npm:@mindmux/cli@0.1.2', '--', 'mmx', '--project', f.root, 'update', '--refresh-integrations', '--json', '--all-projects'] });
  assert.ok(calls.every(call => !['npm', 'pnpm', process.execPath].includes(call.command)));
});

test('mise policy-limited current result still refreshes locally without changing its request', async t => {
  const f = fixture(t), { deps, calls } = miseDependencies(f);
  let refreshes = 0;
  const result = await update(f.root, { yes: true }, { ...deps,
    miseInfo: async () => ({ current: '0.1.1', latest: '0.1.1', manager: 'mise', available: false, requested: '0.1.1', policyLimited: true }),
    miseUpgrade: async () => { throw new Error('must not upgrade pinned version'); },
    refresh: async () => { refreshes++; return { refreshed: false, warnings: [] }; },
  });
  assert.equal(result.status, 'current'); assert.equal(refreshes, 1); assert.deepEqual(calls, []);
  assert.match(formatUpdate(result), /eligible under mise/); assert.doesNotMatch(formatUpdate(result), /latest stable/);
});

test('mise check-only does not run upgrades, refreshes or lock writes', async t => {
  const f = fixture(t), { deps, calls } = miseDependencies(f);
  const result = await update(f.root, { check: true }, { ...deps,
    miseUpgrade: async () => { throw new Error('must not upgrade'); }, refresh: async () => { throw new Error('must not refresh'); },
  });
  assert.equal(result.status, 'available'); assert.deepEqual(calls, []); assert.equal(existsSync(f.home), false);
});

test('mise manual ownership result refreshes locally and explains the required installer action', async t => {
  const f = fixture(t), { deps, installation, calls } = miseDependencies(f);
  const reason = 'Project request is fixed. Use mise then refresh.';
  const options = { ...deps,
    detectMise: async () => ({ ...installation, manual: true, reason }),
    miseInfo: async () => ({ current: '0.1.1', latest: '0.1.1', available: false, manager: 'mise', manual: true }),
    refresh: async () => ({ refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] }),
  };
  const checked = await update(f.root, { check: true }, options);
  assert.equal(checked.status, 'manual'); assert.equal(checked.refresh, undefined); assert.match(formatUpdate(checked), /Project request is fixed/);
  const result = await update(f.root, { yes: true }, options);
  assert.equal(result.status, 'manual'); assert.match(formatUpdate(result), /Refreshed integrations/); assert.deepEqual(calls, []);
});

test('mise mismatch or installer policy failure never invokes project refresh', async t => {
  for (const action of [async () => { throw new Error('blocked by policy'); }, async () => ({ installedVersion: '0.1.0', exec: { command: '/mise', argsPrefix: [] } })]) {
    const f = fixture(t), { deps, calls } = miseDependencies(f);
    await assert.rejects(update(f.root, { yes: true }, { ...deps, miseUpgrade: action }), /policy|verification failed/);
    assert.deepEqual(calls, []); assert.equal(existsSync(join(f.home, 'update.lock')), false);
  }
});

test('runCommand closes stdin so a noninteractive installer can observe EOF', async () => {
  const result = await runCommand(process.execPath, ['-e', "process.stdin.resume();process.stdin.on('end',()=>console.log('closed'))"], { timeout: 2000 });
  assert.equal(result, 'closed');
});

test('legacy connections migrate under lock before the installer can delete their package', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  writeJson(join(f.root, '.mindmux/cli/setup.json'), { agents: { codex: { installed: { command: '/old/node', args: ['/old/mmx.mjs'] } } } });
  writeJson(join(f.root, '.mindmux/cli/integrations.json'), { codex: { bin: '/old/mmx.mjs' } });
  let migrated = false;
  const result = await update(f.root, { yes: true }, { ...deps,
    projects: () => ({ projects: [f.root], warnings: [], skipped: [] }),
    refresh: async (_root, options) => {
      assert.equal(existsSync(join(f.home, 'update.lock')), true);
      assert.deepEqual(calls, []); assert.deepEqual(options.plan.projects, [f.root]); assert.equal(options.skipSkills, true); migrated = true;
      return { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] };
    },
    run: async (...args) => { assert.equal(migrated, true); return deps.run(...args); },
  });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration.refreshed, true);
});

test('legacy migration failure or warning aborts installer and keeps per-project results', async t => {
  for (const failed of [false, true]) {
    const f = fixture(t), { deps, calls } = updateDependencies(f);
    writeJson(join(f.root, '.mindmux/cli/integrations.json'), { codex: { bin: '/old/mmx.mjs', runtime: false } });
    const premigration = { refreshed: false, projects: [{ project: f.root, refreshed: false, ...(failed ? { error: 'foreign edit', status: 'failed' } : {}) }], warnings: failed ? [] : ['Review malformed legacy configuration.'] };
    const result = await update(f.root, { yes: true }, { ...deps, refresh: async () => premigration });
    assert.equal(result.status, 'manual'); assert.deepEqual(result.premigration, premigration); assert.deepEqual(calls, []);
    assert.match(formatUpdate(result), /Update was not installed/); assert.equal(existsSync(join(f.home, 'update.lock')), false);
  }
});

test('legacy preparation never runs during cancellation or check-only commands', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f);
  writeJson(join(f.root, '.mindmux/cli/integrations.json'), { codex: { bin: '/old/mmx.mjs' } });
  const options = { ...deps, refresh: async () => { throw new Error('must not migrate'); }, prompts: { confirm: async () => false } };
  assert.equal((await update(f.root, { check: true }, options)).status, 'available');
  assert.equal((await update(f.root, {}, options)).status, 'cancelled');
  assert.deepEqual(calls, []); assert.equal(existsSync(f.home), false);
});

test('already stable connection records do not add a pre-install refresh', async t => {
  const f = fixture(t), { deps } = updateDependencies(f);
  const entry = join(f.home, 'runtime/mmx');
  writeJson(join(f.root, '.mindmux/cli/setup.json'), { agents: { codex: { installed: { command: entry } } } });
  writeJson(join(f.root, '.mindmux/cli/integrations.json'), { codex: { bin: entry, runtime: true } });
  mkdirSync(join(f.root, '.codex')); writeFileSync(join(f.root, '.codex/config.toml'), `[mcp_servers.mindmux_cli]\ncommand = ${JSON.stringify(entry)}\n`);
  const result = await update(f.root, { yes: true }, { ...deps, refresh: async () => { throw new Error('stable record must not migrate'); } });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration, undefined);
});

test('stable hook receipts with actual relocated legacy commands migrate before installation', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f), previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = f.home;
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; });
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`, root = realpathSync(f.root), entry = join(f.home, 'runtime/mmx');
  const stable = `MINDMUX_HOME=${quote(f.home)} ${quote(entry)} --project ${quote(root)} hook --agent codex prompt`;
  const moved = `env ${quote('MINDMUX_HOME=' + f.home)} ${quote(process.execPath)} '/missing/node_modules/@mindmux/cli/bin/mmx.mjs' --project ${quote(root)} hook --agent codex prompt`;
  writeJson(join(f.root, '.mindmux/cli/integrations.json'), { codex: { bin: entry, runtime: true, commands: [stable] } });
  writeJson(join(f.root, '.codex/hooks.json'), { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: moved }] }] } });
  assert.equal(inspectHookOwnership(f.root, 'codex').relocated.length, 1);
  let migrated = false;
  const result = await update(f.root, { yes: true }, { ...deps,
    refresh: async () => { assert.deepEqual(calls, []); migrated = true; return { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] }; },
    run: async (...args) => { assert.equal(migrated, true); return deps.run(...args); },
  });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration.refreshed, true);
});

test('stable MCP receipt with actual legacy launcher triggers migration before package replacement', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f), entry = join(f.home, 'runtime/mmx');
  writeJson(join(f.root, '.mindmux/cli/setup.json'), { agents: { 'claude-code': { installed: { command: entry } } } });
  writeJson(join(f.root, '.mcp.json'), { mcpServers: { mindmux: { command: '/missing/bin/node', args: ['/missing/node_modules/@mindmux/cli/bin/mmx.mjs', '--project', f.root, 'mcp', 'serve'] } } });
  let migrated = false;
  const result = await update(f.root, { yes: true }, { ...deps,
    refresh: async () => { assert.deepEqual(calls, []); migrated = true; return { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] }; },
    run: async (...args) => { assert.equal(migrated, true); return deps.run(...args); },
  });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration.refreshed, true);
});

test('unrecorded actual launchers are never treated as CLI-owned migration evidence', async t => {
  const f = fixture(t), { deps } = updateDependencies(f);
  writeJson(join(f.root, '.mcp.json'), { mcpServers: { mindmux: { command: '/someone/else/node' } } });
  const result = await update(f.root, { yes: true }, { ...deps, refresh: async () => { throw new Error('unrecorded config must not trigger migration'); } });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration, undefined);
});

test('surviving stable setup receipt detects relocated hooks without an integration receipt', async t => {
  const f = fixture(t), { deps, calls } = updateDependencies(f), previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = f.home;
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; });
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`, root = realpathSync(f.root), entry = join(f.home, 'runtime/mmx');
  const moved = `env ${quote('MINDMUX_HOME=' + f.home)} ${quote(process.execPath)} '/missing/node_modules/@mindmux/cli/bin/mmx.mjs' --project ${quote(root)} hook --agent codex prompt`;
  writeJson(join(f.root, '.mindmux/cli/setup.json'), { agents: { codex: { installed: { command: entry, args: ['--project', root, 'mcp', 'serve'], env: { MINDMUX_HOME: f.home } } } } });
  writeJson(join(f.root, '.codex/hooks.json'), { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: moved }] }] } });
  writeFileSync(join(f.root, '.codex/config.toml'), `[mcp_servers.mindmux_cli]\ncommand = ${JSON.stringify(entry)}\n`);
  assert.equal(inspectHookOwnership(f.root, 'codex').relocated.length, 1);
  const result = await update(f.root, { yes: true }, { ...deps,
    refresh: async () => { assert.deepEqual(calls, []); return { refreshed: true, projects: [{ project: f.root, refreshed: true }], warnings: [] }; },
  });
  assert.equal(result.status, 'updated'); assert.equal(result.premigration.refreshed, true);
});

test('Agent update never opens a prompt and Skill-only refresh requests a restart', async t => {
  const { root, home } = fixture(t);
  const report = await update(root, { 'non-interactive': true }, {
    home, check: async () => release, detect: async () => ({ kind: 'global', manager: 'npm' }),
    prompts: { confirm: () => assert.fail('unexpected prompt') },
  });
  assert.equal(report.step, 'confirm_update');
  const current = await update(root, { 'no-skill': true }, { home,
    check: async () => ({ ...release, available: false }),
    refresh: async (_, options) => {
      assert.equal(options.noSkill, true);
      return { projects: [], warnings: [], skills: [{}] };
    } });
  assert.match(current.next, /Restart/);
  assert.doesNotMatch(formatUpdate(current), /No agent restart/);
});
