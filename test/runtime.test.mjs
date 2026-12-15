import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, copyFileSync, chmodSync, renameSync, readlinkSync, readFileSync, writeFileSync, symlinkSync, rmSync, realpathSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ensureRuntime, inspectRuntime, runtimeEntry } from '../src/runtime.mjs';
import { acquireProcessLock } from '../src/process-lock.mjs';

const exec = promisify(execFile), repo = fileURLToPath(new URL('..', import.meta.url));
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mmx-runtime 'quoted' "))), home = join(dir, 'home');
  const old = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = old; rmSync(dir, { recursive: true, force: true }); });
  return { dir, home, env: { ...process.env, MINDMUX_HOME: home, CODEX_HOME: join(dir, 'codex'), MINDMUX_NO_UPDATE_CHECK: '1' } };
}
function packageCopy(dir) {
  const dest = join(dir, 'source'); mkdirSync(dest);
  for (const name of ['src', 'bin', 'skills', 'docs', 'package.json']) cpSync(join(repo, name), join(dest, name), { recursive: true });
  symlinkSync(join(repo, 'node_modules'), join(dest, 'node_modules'));
  return dest;
}
const provisionCopy = (source, env) => exec(process.execPath, ['--input-type=module', '-e', `import {ensureRuntime} from ${JSON.stringify(pathToFileURL(join(source, 'src/runtime.mjs')).href)}; console.log(JSON.stringify(ensureRuntime()));`], { env });

test('real hooks, local writes and MCP survive removal of original CLI and Node with an empty PATH', async t => {
  const f = fixture(t), source = packageCopy(f.dir), node = join(f.dir, 'original-node'), root = join(f.dir, 'project'); mkdirSync(root);
  copyFileSync(process.execPath, node); chmodSync(node, 0o700);
  await exec(node, [join(source, 'bin/mmx.mjs'), '--project', root, 'setup', '--local', '--agent', 'claude-code', '--yes', '--json'], { env: f.env });
  const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'))).mcpServers.mindmux;
  assert.equal(mcp.command, runtimeEntry()); assert.deepEqual(mcp.args, ['--project', root, 'mcp', 'serve']);
  const hook = JSON.parse(readFileSync(join(root, '.claude/settings.local.json'))).hooks.SessionStart[0].hooks[0].command;
  assert.ok(!hook.includes(source)); assert.ok(!hook.includes(node));
  rmSync(source, { recursive: true }); rmSync(node);
  const minimal = { ...f.env, PATH: '' };
  const start = await exec('/bin/sh', ['-c', `${hook} <<'PAYLOAD'\n{"session_id":"runtime-proof","cwd":${JSON.stringify(root)}}\nPAYLOAD`], { env: minimal });
  assert.ok(start.stdout.includes('hookSpecificOutput'));
  await new Promise((resolve, reject) => {
    const child = execFile(runtimeEntry(), ['--project', root, 'brain', 'create', '--id', 'runtime-proof', '--title', 'Runtime proof', '--category', 'decision', '--source', 'isolated runtime regression'], { env: minimal }, error => error ? reject(error) : resolve());
    child.stdin.end('Runtime writes remain available.');
  });
  const read = JSON.parse((await exec(runtimeEntry(), ['--project', root, 'brain', 'read', 'runtime-proof'], { env: minimal })).stdout);
  assert.match(read.compiledTruth, /Runtime writes remain available/);
  const client = new Client({ name: 'runtime-regression', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ ...mcp, env: minimal, stderr: 'pipe' }));
    const result = await client.callTool({ name: 'mindmux_brain', arguments: { operation: 'read', id: 'runtime-proof' } });
    assert.equal(result.isError, undefined); assert.match(result.content[0].text, /Runtime writes remain available/);
  } finally { await client.close(); }
});

test('failed candidate leaves selected runtime and launcher intact; same-version edits produce another release', async t => {
  const f = fixture(t); ensureRuntime();
  const current = () => realpathSync(join(f.home, 'runtime/current'));
  const before = current(), source = packageCopy(f.dir), cli = join(source, 'src/cli.mjs');
  writeFileSync(cli, readFileSync(cli, 'utf8') + '\nthis is invalid syntax!\n');
  await assert.rejects(provisionCopy(source, f.env), /Runtime verification failed/);
  assert.equal(current(), before); assert.equal(inspectRuntime().ready, true);
  assert.ok(!readdirSync(join(f.home, 'runtime/releases')).some(name => name.startsWith('.staging')));
  writeFileSync(cli, readFileSync(join(repo, 'src/cli.mjs'), 'utf8') + '\n// same-version implementation change\n');
  await provisionCopy(source, f.env);
  assert.notEqual(current(), before); assert.ok(existsSync(before));
});

test('runtime locks reject a live owner and recover a dead owner; unknown files and links are preserved', t => {
  const f = fixture(t); ensureRuntime();
  const lock = join(f.home, 'runtime/install.lock'), release = acquireProcessLock(lock);
  assert.throws(() => ensureRuntime(), /installation is active/); release();
  mkdirSync(lock); writeFileSync(join(lock, '2147483647-00000000-0000-0000-0000-000000000000.owner'), '');
  assert.equal(ensureRuntime().ready, true);
  const current = join(f.home, 'runtime/current'), before = realpathSync(current);
  rmSync(current); symlinkSync(f.dir, current);
  assert.throws(() => ensureRuntime(), /Unknown runtime current/); assert.equal(realpathSync(current), f.dir);
  rmSync(current); symlinkSync(before, current);
  writeFileSync(runtimeEntry(), '# foreign launcher');
  assert.throws(() => ensureRuntime(), /Unknown runtime launcher/); assert.equal(readFileSync(runtimeEntry(), 'utf8'), '# foreign launcher');
});

test('older management CLI preserves a healthy newer runtime and read-only entrypoints do not provision', async t => {
  const f = fixture(t), source = packageCopy(f.dir), bin = join(source, 'bin/mmx.mjs');
  for (const args of [['--version'], ['--skill'], ['schema'], ['update', '--help']]) await exec(process.execPath, [bin, ...args], { env: f.env });
  assert.equal(existsSync(join(f.home, 'runtime')), false);
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'))); pkg.version = '99.0.0'; writeFileSync(join(source, 'package.json'), JSON.stringify(pkg));
  await provisionCopy(source, f.env);
  const before = realpathSync(join(f.home, 'runtime/current'));
  writeFileSync(runtimeEntry(), readFileSync(new URL('./fixtures/runtime-launcher-v1.sh', import.meta.url)));
  assert.equal(ensureRuntime().version, '99.0.0');
  assert.match(readFileSync(runtimeEntry(), 'utf8'), /runtime v2/); assert.equal(realpathSync(join(f.home, 'runtime/current')), before);
});

test('damaged runtime is rebuilt in a new generation; missing source dependencies preserve the current generation', async t => {
  const f = fixture(t); ensureRuntime();
  const old = realpathSync(join(f.home, 'runtime/current'));
  writeFileSync(join(old, 'package/src/cli.mjs'), 'this is invalid syntax!');
  assert.equal(ensureRuntime().ready, true);
  const repaired = realpathSync(join(f.home, 'runtime/current'));
  assert.notEqual(repaired, old); assert.ok(existsSync(old));
  const source = packageCopy(f.dir), meta = join(source, 'package.json'), pkg = JSON.parse(readFileSync(meta));
  pkg.dependencies['missing-mmx-runtime-fixture'] = '1.0.0'; writeFileSync(meta, JSON.stringify(pkg));
  await assert.rejects(provisionCopy(source, f.env), /missing dependency missing-mmx-runtime-fixture/);
  assert.equal(realpathSync(join(f.home, 'runtime/current')), repaired);
});

test('concurrent provisioning selects a complete release and preserves a running old generation', async t => {
  const f = fixture(t), source = packageCopy(f.dir);
  ensureRuntime(); const old = realpathSync(join(f.home, 'runtime/current'));
  writeFileSync(join(source, 'src/cli.mjs'), readFileSync(join(source, 'src/cli.mjs'), 'utf8') + '\n// concurrent generation\n');
  const results = await Promise.allSettled([provisionCopy(source, f.env), provisionCopy(source, f.env)]);
  assert.ok(results.some(result => result.status === 'fulfilled'));
  for (const result of results) if (result.status === 'rejected') assert.match(result.reason.message, /installation is active/);
  assert.equal(inspectRuntime().ready, true); assert.notEqual(realpathSync(join(f.home, 'runtime/current')), old);
  const retained = await exec(join(old, 'node'), [join(old, 'package/bin/mmx.mjs'), '--version'], { env: { ...f.env, PATH: '' } });
  assert.equal(retained.stdout.trim(), inspectRuntime().version);
  assert.equal(existsSync(join(f.home, 'runtime/install.lock')), false);
});

test('project clean and remove retain the shared runtime for other projects', async t => {
  const f = fixture(t), bin = join(repo, 'bin/mmx.mjs'), projects = ['one', 'two'].map(name => join(f.dir, name));
  for (const root of projects) { mkdirSync(root); await exec(process.execPath, [bin, '--project', root, 'setup', '--local', '--agent', 'claude-code', '--yes', '--json'], { env: f.env }); }
  await exec(process.execPath, [bin, '--project', projects[0], 'clean', '--keep-login', '--yes', '--json'], { env: f.env });
  assert.equal(inspectRuntime().ready, true);
  const read = await exec(runtimeEntry(), ['--project', projects[1], 'brain', 'index'], { env: { ...f.env, PATH: '' } });
  assert.ok(JSON.parse(read.stdout).body.includes('Brain Index'));
  await exec(process.execPath, [bin, '--project', projects[1], 'remove', '--json'], { env: f.env });
  assert.equal(inspectRuntime().ready, true);
});

test('offline refresh synchronizes an existing runtime even from an unconfigured directory', async t => {
  const f = fixture(t), source = packageCopy(f.dir), pkgPath = join(source, 'package.json'), pkg = JSON.parse(readFileSync(pkgPath));
  pkg.version = '0.1.0'; writeFileSync(pkgPath, JSON.stringify(pkg)); await provisionCopy(source, f.env);
  const root = join(f.dir, 'unconfigured'); mkdirSync(root);
  const { refreshUpdateProjects } = await import('../src/update-projects.mjs');
  const { formatRefresh } = await import('../src/update.mjs');
  const result = await refreshUpdateProjects(root);
  assert.equal(result.refreshed, false); assert.equal(result.runtimeRefreshed, true);
  assert.equal(result.runtimeVersion, inspectRuntime().managementVersion);
  assert.match(formatRefresh({ refresh: result }), /Refreshed integration runtime.*Restart/);
});


test('known v1 launcher upgrades atomically without replacing its unchanged generation', t => {
  const f = fixture(t); ensureRuntime();
  const before = realpathSync(join(f.home, 'runtime/current'));
  writeFileSync(runtimeEntry(), readFileSync(new URL('./fixtures/runtime-launcher-v1.sh', import.meta.url)));
  assert.equal(inspectRuntime().ready, true);
  assert.equal(ensureRuntime().ready, true);
  assert.equal(realpathSync(join(f.home, 'runtime/current')), before);
  assert.match(readFileSync(runtimeEntry(), 'utf8'), /runtime v2/);
});

test('missing current, Node and entrypoint emit actionable recovery with empty PATH', async t => {
  const f = fixture(t); ensureRuntime();
  const current = join(f.home, 'runtime/current'), target = realpathSync(current), link = readlinkSync(current);
  const check = async () => {
    await assert.rejects(exec(runtimeEntry(), ['--version'], { env: { ...f.env, PATH: '' } }), error => {
      assert.match(error.stderr, /mmx update --refresh-integrations/);
      assert.ok(!error.stderr.includes('MODULE_NOT_FOUND')); assert.ok(!error.stderr.includes('cd:'));
      return error.code === 1;
    });
  };
  rmSync(current); await check(); symlinkSync(link, current);
  for (const path of [join(target, 'node'), join(target, 'package/bin/mmx.mjs')]) {
    renameSync(path, path + '.fault'); await check(); renameSync(path + '.fault', path);
  }
  chmodSync(join(target, 'node'), 0o600); await check(); chmodSync(join(target, 'node'), 0o700);
});
