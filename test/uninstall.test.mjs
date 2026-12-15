import { VERSION } from '../src/version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, symlinkSync, cpSync, realpathSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { uninstall, formatUninstall } from '../src/uninstall.mjs';

const exec = promisify(execFile), repo = fileURLToPath(new URL('..', import.meta.url)), bin = join(repo, 'bin/mmx.mjs');
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mmx uninstall 'quoted' ")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'); mkdirSync(root);
  const home = join(dir, 'home');
  return { dir, root, home, env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), MINDMUX_HOME: home, CODEX_HOME: join(dir, 'codex'), MINDMUX_NO_UPDATE_CHECK: '1' } };
}
const cli = async (f, root, ...args) => JSON.parse((await exec(process.execPath, [bin, '--project', root, ...args, '--json'], { env: f.env })).stdout);
const setup = (f, root = f.root) => cli(f, root, 'setup', '--local', '--agent', 'claude-code,codex', '--yes');
const put = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); };
const tree = root => existsSync(root) ? Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(x => x.isFile()).map(x => { const path = join(x.parentPath, x.name); return [path, readFileSync(path, 'utf8')]; })) : {};
function simulated(t, manager = 'npm') {
  const f = fixture(t), globalRoot = join(f.dir, 'global/node_modules'), path = join(globalRoot, '@mindmux/cli');
  mkdirSync(path, { recursive: true });
  const installation = { kind: 'global', manager, globalRoot, path };
  const calls = []; let present = true;
  return { ...f, installation, calls, markRemoved: () => { present = false; }, dependencies: {
    home: f.home, write: () => {},
    projects: () => ({ projects: [f.root], warnings: [], skipped: [] }),
    inspect: project => ({ project, agents: present ? ['codex'] : [], fingerprint: 'same' }),
    remove: async () => { present = false; return { removed: ['codex'], status: 'removed' }; },
    detect: async () => installation,
    run: async (name, args) => { calls.push([name, args]); if (args[0] === 'root') return globalRoot; rmSync(path, { recursive: true }); return ''; },
  } };
}

test('dry-run is read-only; cleanup covers setup, connect-only Cursor and recorded worktrees, preserves data/login and unrelated hooks', async t => {
  const f = fixture(t), second = join(f.dir, 'worktree'); mkdirSync(second);
  await setup(f); await setup(f, second);
  await cli(f, f.root, 'connect', '--agent', 'cursor');
  put(join(f.home, 'auth/test.json'), { token: 'keep' });
  const hooksPath = join(f.root, '.codex/hooks.json'), hooks = JSON.parse(readFileSync(hooksPath));
  hooks.hooks.Stop[0].hooks.push({ type: 'command', command: 'echo keep-foreign' }); put(hooksPath, hooks);
  const before = { ...tree(f.root), ...tree(f.home), ...tree(second) };
  const preview = await cli(f, f.root, 'uninstall', '--dry-run', '--keep-cli');
  assert.equal(preview.status, 'preview'); assert.equal(preview.projects.length, 2);
  assert.deepEqual({ ...tree(f.root), ...tree(f.home), ...tree(second) }, before);
  const result = await cli(f, f.root, 'uninstall', '--keep-cli', '--yes');
  assert.equal(result.status, 'integrations-removed'); assert.equal(result.packageRemoved, false);
  for (const root of [f.root, second]) {
    assert.ok(existsSync(join(root, 'brain/index.md')));
    assert.ok(existsSync(join(root, '.mindmux/preferences.json')));
    assert.equal(JSON.parse(readFileSync(join(root, '.mcp.json'))).mcpServers?.mindmux, undefined);
    const own = JSON.parse(readFileSync(join(root, '.codex/hooks.json')));
    assert.ok(!JSON.stringify(own).includes('/runtime/mmx'));
  }
  assert.match(readFileSync(hooksPath, 'utf8'), /keep-foreign/);
  assert.ok(existsSync(join(f.home, 'auth/test.json')));
  assert.ok(existsSync(join(f.home, 'backups')));
  assert.equal(existsSync(join(f.root, '.cursor/rules/mindmux.mdc')), false);
  assert.equal((await cli(f, f.root, 'uninstall', '--keep-cli', '--yes')).status, 'integrations-removed');
});

test('connect-only installs without setup records are removable and historical CLI blocks preserve user content', async t => {
  const f = fixture(t);
  await cli(f, f.root, 'init', '--local');
  await cli(f, f.root, 'connect', '--agent', 'codex');
  put(join(f.root, 'AGENTS.md'), 'Keep instructions\n<!-- BEGIN mindmux-cli -->\nlegacy\n<!-- END mindmux-cli -->\n');
  const result = await cli(f, f.root, 'uninstall', '--keep-cli', '--yes');
  assert.equal(result.status, 'integrations-removed');
  assert.equal(readFileSync(join(f.root, 'AGENTS.md'), 'utf8').trim(), 'Keep instructions');
});

test('modified MCP ownership blocks all project cleanup and never calls package removal', async t => {
  const f = fixture(t), second = join(f.dir, 'worktree'); mkdirSync(second);
  await setup(f); await setup(f, second);
  const path = join(second, '.mcp.json'), value = JSON.parse(readFileSync(path)); value.mcpServers.mindmux.command = 'foreign'; put(path, value);
  const before = tree(f.root);
  let failed;
  try { await cli(f, f.root, 'uninstall', '--keep-cli', '--yes'); } catch (error) { failed = JSON.parse(error.stdout); }
  assert.equal(failed.status, 'blocked'); assert.ok(failed.projects.some(project => project.error));
  assert.deepEqual(tree(f.root), before);
});

test('missing MCP ownership and unknown historical hooks block uninstall', async t => {
  for (const scenario of ['missing', 'unknown']) {
    const f = fixture(t); await setup(f);
    if (scenario === 'missing') rmSync(join(f.root, '.mindmux/cli/setup.json'));
    else {
      const path = join(f.root, '.codex/hooks.json'), data = JSON.parse(readFileSync(path));
      data.hooks.Stop.push({ hooks: [{ type: 'command', command: "node /old/node_modules/@mindmux/cli/bin/mmx.mjs --project /elsewhere hook --agent codex stop" }] }); put(path, data);
    }
    let failed; try { await cli(f, f.root, 'uninstall', '--keep-cli', '--yes'); } catch (error) { failed = JSON.parse(error.stdout); }
    assert.equal(failed.status, 'blocked', scenario);
    assert.ok(existsSync(join(f.root, 'brain/index.md')));
  }
});

test('requires confirmation without TTY; rejects unsupported flags and accepts offline help/schema', async t => {
  const f = fixture(t);
  await assert.rejects(cli(f, f.root, 'uninstall', '--keep-cli'), /Command failed/);
  for (const args of [['--keep-login'], ['--agent', 'codex'], ['extra'], ['--manager', 'bad'], ['--keep-cli', '--manager', 'npm']]) {
    try { await cli(f, f.root, 'uninstall', '--yes', ...args); assert.fail('must reject'); }
    catch (error) { assert.equal(JSON.parse(error.stdout).code, 'INVALID_ARGUMENT'); }
  }
  const schema = await cli(f, f.root, 'schema', 'uninstall');
  assert.ok(JSON.stringify(schema).includes('keep-cli'));
  assert.match((await exec(process.execPath, [bin, 'uninstall', '--help'])).stdout, /Brain data/);
});

test('npm and pnpm uninstall only after cleanup, retaining credentials and returning verified package status', async t => {
  for (const manager of ['npm', 'pnpm']) {
    const f = simulated(t, manager);
    let cleaned = false;
    f.dependencies.remove = async () => { cleaned = true; f.markRemoved(); return { status: 'removed', removed: ['codex'] }; };
    const run = f.dependencies.run;
    f.dependencies.run = async (...args) => { assert.ok(cleaned); return run(...args); };
    const result = await uninstall(f.root, { yes: true }, f.dependencies);
    assert.equal(result.status, 'uninstalled'); assert.equal(result.packageRemoved, true);
    assert.deepEqual(f.calls[0], [manager, [manager === 'npm' ? 'uninstall' : 'remove', '-g', '@mindmux/cli']]);
    assert.equal(existsSync(join(f.home, 'update.lock')), false);
    assert.equal(existsSync(join(f.root, '.mindmux/cli/setup.lock')), false);
  }
});

test('failed project, discovery warning or changed installer prevents package removal', async t => {
  for (const scenario of ['remove', 'discovery', 'installer']) {
    const f = simulated(t);
    if (scenario === 'remove') f.dependencies.remove = async () => { throw new Error('cannot clean'); };
    if (scenario === 'discovery') f.dependencies.projects = () => ({ projects: [f.root], warnings: ['Cannot inspect another project'], skipped: [] });
    if (scenario === 'installer') { let n = 0; f.dependencies.detect = async () => ++n === 1 ? f.installation : { ...f.installation, globalRoot: '/different' }; }
    try { assert.equal((await uninstall(f.root, { yes: true }, f.dependencies)).status, 'blocked'); }
    catch (error) { assert.equal(scenario, 'installer'); assert.match(error.message, /Installation changed/); }
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(join(f.home, 'update.lock')), false);
  }
});

test('active write/setup/update locks and confirmation-time changes prevent cleanup', async t => {
  for (const scenario of ['write', 'setup', 'update', 'changed']) {
    const f = simulated(t); let removed = false;
    f.dependencies.remove = async () => { removed = true; };
    if (scenario === 'changed') {
      let fingerprint = 'same';
      f.dependencies.inspect = project => ({ project, agents: ['codex'], fingerprint });
      f.dependencies.prompts = { confirm: async () => { fingerprint = 'changed'; return true; } };
    } else mkdirSync(scenario === 'update' ? join(f.home, 'update.lock') : join(f.root, `.mindmux/cli/${scenario}.lock`), { recursive: true });
    await assert.rejects(uninstall(f.root, scenario === 'changed' ? {} : { yes: true }, f.dependencies), /active|changed/);
    assert.equal(removed, false); assert.equal(f.calls.length, 0);
  }
});

test('cancellation makes no changes; manual/source installs clean integrations but never invoke a package manager', async t => {
  const f = simulated(t), before = tree(f.root);
  f.dependencies.prompts = { confirm: async () => false };
  assert.equal((await uninstall(f.root, {}, f.dependencies)).status, 'cancelled');
  assert.deepEqual(tree(f.root), before);
  for (const kind of ['source', 'local', 'unknown']) {
    f.dependencies.detect = async () => ({ kind, path: '/not-owned' });
    assert.equal((await uninstall(f.root, { yes: true }, f.dependencies)).status, 'manual');
  }
  assert.equal(f.calls.length, 0);
});

test('package-manager failures, changed global roots and packages left installed never claim success', async t => {
  for (const scenario of ['failure', 'root', 'remaining', 'dangling']) {
    const f = simulated(t);
    if (scenario === 'dangling') { rmSync(f.installation.path, { recursive: true }); symlinkSync(join(f.dir, 'gone'), f.installation.path); }
    f.dependencies.run = async (_, args) => { if (scenario === 'failure') throw new Error('permission denied'); return args[0] === 'root' ? scenario === 'root' ? '/different' : f.installation.globalRoot : ''; };
    const result = await uninstall(f.root, { yes: true }, f.dependencies);
    assert.equal(result.status, 'package-failed'); assert.equal(result.packageRemoved, false);
    assert.match(result.warnings[0], /Integrations removed/);
  }
});

test('human output summarizes missing history and large project lists', () => {
  const result = { status: 'preview', projects: Array.from({ length: 20 }, (_, i) => ({ project: `/project/${i}`, agents: ['codex'] })), skipped: [{ project: '/old', reason: 'missing' }], warnings: [], preserved: 'keep', scope: 'scope', next: 'next' };
  const text = formatUninstall(result);
  assert.match(text, /and 15 more/); assert.match(text, /Skipped 1 historical/); assert.ok(!text.includes('/project/19'));
});

test('real npm self-uninstall in an isolated global prefix removes the executable package after cleaning hooks', async t => {
  const f = fixture(t), prefix = join(f.dir, 'isolated-npm'), packageRoot = join(prefix, 'lib/node_modules/@mindmux/cli');
  mkdirSync(packageRoot, { recursive: true });
  for (const folder of ['src', 'bin', 'skills', 'docs']) cpSync(join(repo, folder), join(packageRoot, folder), { recursive: true });
  rmSync(join(packageRoot, 'node_modules'), { recursive: true, force: true });
  symlinkSync(join(repo, 'node_modules'), join(packageRoot, 'node_modules'));
  put(join(packageRoot, 'package.json'), JSON.parse(readFileSync(join(repo, 'package.json'))));
  const env = { ...f.env, npm_config_prefix: prefix };
  await exec(process.execPath, [join(packageRoot, 'bin/mmx.mjs'), '--project', f.root, 'setup', '--local', '--agent', 'claude-code,codex', '--yes', '--json'], { env });
  const { stdout } = await exec(process.execPath, [join(packageRoot, 'bin/mmx.mjs'), '--project', f.root, 'uninstall', '--manager', 'npm', '--yes', '--json'], { env, timeout: 30000 }).catch(error => { throw new Error(error.stdout || error.message); });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'uninstalled'); assert.equal(result.packageRemoved, true);
  assert.equal(existsSync(packageRoot), false);
  assert.equal(result.skills.length, 2);
  for (const skill of result.skills) {
    assert.equal(skill.state, 'removed');
    assert.equal(existsSync(skill.path), false);
  }
  assert.ok(existsSync(join(f.root, 'brain/index.md')));
  assert.ok(!readFileSync(join(f.root, '.codex/hooks.json'), 'utf8').includes('/runtime/mmx'));
  assert.equal(existsSync(join(f.home, 'update.lock')), false);
});


test('real pnpm self-uninstall handles versioned global paths in an isolated installation', async t => {
  let pnpm;
  try { pnpm = (await exec('which', ['pnpm'])).stdout.trim(); }
  catch { t.skip('pnpm is not installed'); return; }
  const f = fixture(t), globalDir = join(f.dir, 'pnpm-global'), binDir = join(f.dir, 'pnpm-bin'), stub = join(f.dir, 'stub');
  mkdirSync(stub); mkdirSync(binDir);
  put(join(stub, 'package.json'), { name: '@mindmux/cli', version: VERSION, type: 'module', bin: { mmx: 'bin/mmx.mjs' } });
  put(join(stub, 'bin/mmx.mjs'), '#!/usr/bin/env node\n');
  await exec('npm', ['pack', '--pack-destination', f.dir], { cwd: stub });
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const wrapper = join(binDir, 'pnpm');
  put(wrapper, `#!/bin/sh\nexec ${quote(pnpm)} --config.global-dir=${quote(globalDir)} --config.global-bin-dir=${quote(binDir)} --config.store-dir=${quote(join(f.dir, 'store'))} "$@"\n`); chmodSync(wrapper, 0o755);
  const env = { ...f.env, PATH: binDir + ':' + process.env.PATH, npm_config_prefix: join(f.dir, 'isolated-npm'), PNPM_HOME: binDir, CI: 'true' };
  await exec(wrapper, ['add', '-g', join(f.dir, 'mindmux-cli-' + VERSION + '.tgz'), '--store-dir', join(f.dir, 'store')], { env, timeout: 30000 });
  const globalRoot = (await exec(wrapper, ['root', '-g'], { env })).stdout.trim();
  const packageRoot = realpathSync(join(globalRoot, '@mindmux/cli'));
  for (const folder of ['src', 'bin', 'skills', 'docs']) cpSync(join(repo, folder), join(packageRoot, folder), { recursive: true });
  rmSync(join(packageRoot, 'node_modules'), { recursive: true, force: true });
  symlinkSync(join(repo, 'node_modules'), join(packageRoot, 'node_modules'));
  put(join(packageRoot, 'package.json'), JSON.parse(readFileSync(join(repo, 'package.json'))));
  await exec(process.execPath, [join(packageRoot, 'bin/mmx.mjs'), '--project', f.root, 'setup', '--local', '--agent', 'claude-code,codex', '--yes', '--json'], { env });
  const { stdout } = await exec(process.execPath, [join(packageRoot, 'bin/mmx.mjs'), '--project', f.root, 'uninstall', '--manager', 'pnpm', '--yes', '--json'], { env, timeout: 30000 }).catch(error => { throw new Error(error.stdout || error.message); });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'uninstalled'); assert.equal(result.packageRemoved, true);
  assert.equal(existsSync(join(globalRoot, '@mindmux/cli')), false);
  assert.equal(result.skills.length, 2);
  for (const skill of result.skills) {
    assert.equal(skill.state, 'removed');
    assert.equal(existsSync(skill.path), false);
  }
  assert.ok(existsSync(join(f.root, 'brain/index.md')));
  assert.ok(!readFileSync(join(f.root, '.codex/hooks.json'), 'utf8').includes('/runtime/mmx'));
});


test('uninstall inspects recorded projects whose lost manifests would otherwise hide orphan hooks', async t => {
  const f = fixture(t), other = join(f.dir, 'other'); mkdirSync(other);
  await setup(f); await setup(f, other);
  rmSync(join(other, '.mindmux/cli/setup.json')); rmSync(join(other, '.mindmux/cli/integrations.json'));
  let result; try { await cli(f, f.root, 'uninstall', '--keep-cli', '--yes'); } catch (error) { result = JSON.parse(error.stdout); }
  assert.equal(result.status, 'blocked'); assert.ok(result.projects.some(project => project.project === realpathSync(other) && project.error));
  assert.ok(readFileSync(join(f.root, '.codex/hooks.json'), 'utf8').includes('/runtime/mmx'));
});

test('uninstall restores a migrated independent MCP instead of deleting it', async t => {
  const f = fixture(t), original = { url: 'https://example.com/mcp' };
  put(join(f.root, '.mcp.json'), { mcpServers: { mindmux: original } });
  await cli(f, f.root, 'setup', '--local', '--agent', 'claude-code', '--yes', '--migrate');
  const preview = await cli(f, f.root, 'uninstall', '--keep-cli', '--dry-run');
  assert.deepEqual(preview.projects[0].restoredMcp, ['claude-code']);
  await cli(f, f.root, 'uninstall', '--keep-cli', '--yes');
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, '.mcp.json'))).mcpServers.mindmux, original);
});

test('project cleanup rolls back earlier edits when a connect-only rule conflicts during removal', async t => {
  const f = fixture(t); await setup(f);
  await cli(f, f.root, 'connect', '--agent', 'cursor');
  put(join(f.root, '.cursor/rules/mindmux.mdc'), 'A user-owned rule without ownership markers.');
  const before = tree(f.root);
  let result; try { await cli(f, f.root, 'uninstall', '--keep-cli', '--yes'); } catch (error) { result = JSON.parse(error.stdout); }
  assert.equal(result.status, 'blocked'); assert.match(result.projects[0].error, /configuration restored/);
  assert.deepEqual(tree(f.root), before);
});


test('uninstall-only flags cannot accidentally trigger a destructive clean or setup', async t => {
  const f = fixture(t); await setup(f); const before = tree(f.root);
  for (const command of ['clean', 'setup', 'update']) {
    try { await cli(f, f.root, command, '--dry-run', '--yes'); assert.fail('must reject'); }
    catch (error) { assert.equal(JSON.parse(error.stdout).code, 'INVALID_ARGUMENT'); }
  }
  assert.deepEqual(tree(f.root), before);
});

test('damaged Cursor rule ownership cannot silently leave installed memory instructions', async t => {
  const f = fixture(t); await setup(f);
  put(join(f.root, '.cursor/rules/mindmux.mdc'), '<!-- mindmux-cli managed rule file -->\nOld guidance calls a missing CLI path.');
  let result; try { await cli(f, f.root, 'uninstall', '--keep-cli', '--yes'); } catch (error) { result = JSON.parse(error.stdout); }
  assert.equal(result.status, 'blocked'); assert.match(result.projects[0].error, /lost its managed block/);
});


test('uninstall locks prevent reconnect and setup during the final installer check, including initially empty projects', async t => {
  for (const scenario of ['connect', 'empty-setup']) {
    const f = fixture(t);
    if (scenario === 'connect') await setup(f);
    // The parent must resolve the same host destinations as its setup child.
    const keys = ['HOME', 'CLAUDE_CONFIG_DIR', 'MINDMUX_HOME'];
    const saved = new Map(keys.map(key => [key, process.env[key]]));
    for (const key of keys) process.env[key] = f.env[key];
    try {
      const fakePackage = join(f.dir, 'fake/node_modules/@mindmux/cli'); mkdirSync(fakePackage, { recursive: true });
      const installation = { kind: 'global', manager: 'npm', globalRoot: join(f.dir, 'fake/node_modules'), path: fakePackage };
      let calls = 0, rejected = false;
      const result = await uninstall(f.root, { yes: true, json: true }, {
        detect: async () => {
          if (++calls === 3) {
            const args = scenario === 'connect' ? ['connect', '--agent', 'codex'] : ['setup', '--local', '--agent', 'codex', '--yes'];
            await assert.rejects(cli(f, f.root, ...args), error => { rejected = true; assert.match(JSON.parse(error.stdout).error, /active/); return true; });
          }
          return installation;
        },
        run: async (_, args) => { if (args[0] === 'root') return installation.globalRoot; rmSync(fakePackage, { recursive: true }); return ''; },
      });
      assert.equal(rejected, true); assert.equal(result.status, 'uninstalled');
      const hooks = join(f.root, '.codex/hooks.json');
      assert.ok(!existsSync(hooks) || !readFileSync(hooks, 'utf8').includes('/runtime/mmx'));
      if (scenario === 'empty-setup') assert.equal(existsSync(join(f.root, '.mindmux')), false);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
});

test('edits by clients that ignore the project lock block package deletion after final installer detection', async t => {
  const f = simulated(t); let detects = 0;
  const inspect = f.dependencies.inspect;
  f.dependencies.detect = async () => {
    if (++detects === 3) f.dependencies.changed = true;
    return f.installation;
  };
  f.dependencies.inspect = project => ({ ...inspect(project), fingerprint: f.dependencies.changed ? 'edited' : 'same' });
  const result = await uninstall(f.root, { yes: true, json: true }, f.dependencies);
  assert.equal(result.status, 'blocked'); assert.equal(result.packageRemoved, false); assert.equal(f.calls.length, 0);
});
