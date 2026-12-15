import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, symlinkSync, readFileSync, writeFileSync, realpathSync, rmSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { ensureRuntime, inspectRuntime, runtimeEntry } from '../src/runtime.mjs';
import { acquireProjectLock } from '../src/project-lock.mjs';

const exec = promisify(execFile), repo = fileURLToPath(new URL('..', import.meta.url)), bin = join(repo, 'bin/mmx.mjs');
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-recovery-'))), home = join(dir, 'home');
  const previous = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; rmSync(dir, { recursive: true, force: true }); });
  return { dir, home, env: { ...process.env, MINDMUX_HOME: home, MINDMUX_NO_UPDATE_CHECK: '1' } };
}
function candidate(f) {
  const dest = join(f.dir, 'candidate'); mkdirSync(dest);
  for (const name of ['src', 'bin', 'skills', 'docs', 'package.json']) cpSync(join(repo, name), join(dest, name), { recursive: true });
  symlinkSync(join(repo, 'node_modules'), join(dest, 'node_modules')); return dest;
}
const cli = (f, root, args, entry = bin) => exec(process.execPath, [entry, '--project', root, ...args], { env: f.env, timeout: 60000 });
async function setup(f, root) { mkdirSync(root, { recursive: true }); await cli(f, root, ['setup', '--local', '--agent', 'claude-code', '--yes', '--json']); }
async function waitFor(path, child) {
  const until = Date.now() + 30000;
  while (!existsSync(path) || (path.endsWith('setup.lock') && !readdirSync(path).some(name => name.endsWith('.owner')))) {
    if (child.exitCode !== null || child.signalCode || Date.now() > until) throw new Error('Child did not reach fault-injection point.');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('candidate with broken actual MCP startup cannot activate or damage an existing project', async t => {
  const f = fixture(t), a = join(f.dir, 'a'), b = join(f.dir, 'b'); await setup(f, a); await setup(f, b);
  const before = realpathSync(join(f.home, 'runtime/current')), source = candidate(f), file = join(source, 'src/mcp-server.mjs');
  const original = readFileSync(file, 'utf8');
  const broken = original.replace(/(export async function serveMcp\([^)]*\) \{)/, "$1 throw new Error('Injected MCP startup failure');");
  assert.notEqual(broken, original, 'Fault injection must modify the actual MCP entry point.');
  writeFileSync(file, broken);
  await assert.rejects(cli(f, a, ['setup', '--local', '--agent', 'claude-code', '--yes', '--json'], join(source, 'bin/mmx.mjs')));
  assert.equal(realpathSync(join(f.home, 'runtime/current')), before);
  for (const root of [a, b]) {
    const result = JSON.parse((await cli(f, root, ['doctor', '--online', '--json'])).stdout);
    assert.equal(result.mcpProbe.recall, true);
  }
});

test('missing Brain asset and escaped dependency links are detected and rebuilt', async t => {
  const f = fixture(t); ensureRuntime();
  const release = () => realpathSync(join(f.home, 'runtime/current'));
  let before = release();
  rmSync(join(before, 'package/node_modules/@mindmux/brain-md/skills/brain-page/bin/brain.mjs'));
  assert.equal(inspectRuntime().ready, false); assert.equal(ensureRuntime().ready, true); assert.notEqual(release(), before);
  before = release();
  const link = join(before, 'package/node_modules/semver'); rmSync(link); symlinkSync(join(repo, 'node_modules/semver'), link);
  assert.equal(inspectRuntime().ready, false); assert.equal(ensureRuntime().ready, true); assert.notEqual(release(), before);
  before = release(); chmodSync(join(before, 'node'), 0o600);
  assert.equal(inspectRuntime().ready, false); assert.equal(ensureRuntime().ready, true); assert.notEqual(release(), before);
  const root = join(f.dir, 'local'); mkdirSync(root);
  await exec(runtimeEntry(), ['--project', root, 'init', '--local'], { env: { ...f.env, PATH: '' } });
});

test('missing setup receipt blocks re-adoption without changing the MCP or binding', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const mcp = readFileSync(join(root, '.mcp.json'), 'utf8'), prefs = readFileSync(join(root, '.mindmux/preferences.json'), 'utf8');
  rmSync(join(root, '.mindmux/cli/setup.json'));
  await assert.rejects(cli(f, root, ['setup', '--local', '--agent', 'claude-code', '--yes', '--json']), error => /ownership record is missing/.test(error.stdout));
  assert.equal(readFileSync(join(root, '.mcp.json'), 'utf8'), mcp); assert.equal(readFileSync(join(root, '.mindmux/preferences.json'), 'utf8'), prefs);
  assert.equal(existsSync(join(root, '.mindmux/cli/setup.json')), false);
});

for (const signal of ['SIGTERM', 'SIGKILL']) test(`${signal} after configuration writes is recoverable without deleting locks or losing foreign content`, async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const mcpPath = join(root, '.mcp.json'), mcp = JSON.parse(readFileSync(mcpPath)); mcp.mcpServers.foreign = { command: 'keep-foreign' }; writeFileSync(mcpPath, JSON.stringify(mcp));
  const paths = ['.mcp.json', '.mindmux/preferences.json', '.mindmux/cli/setup.json', '.mindmux/cli/integrations.json', '.claude/settings.local.json', '.gitignore'];
  const before = paths.map(path => readFileSync(join(root, path), 'utf8'));
  const marker = join(f.dir, 'probe-entered');
  const program = `import {setup} from ${JSON.stringify(pathToFileURL(join(repo, 'src/setup.mjs')).href)}; import {writeFileSync} from 'node:fs'; await setup(${JSON.stringify(root)}, {local:true,yes:true,json:true,agent:'claude-code'}, {repair:true, probe:async()=>{writeFileSync(${JSON.stringify(marker)},''); await new Promise(resolve=>setTimeout(resolve,60000));}});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: f.env, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await waitFor(marker, child);
  const pointer = readFileSync(join(root, '.mindmux/cli/transaction.json'), 'utf8');
  assert.ok(!pointer.includes('keep-foreign')); assert.equal(JSON.parse(pointer).files, undefined);
  const exited = once(child, 'exit'); child.kill(signal); await exited;
  const release = acquireProjectLock(root); release();
  assert.deepEqual(paths.map(path => readFileSync(join(root, path), 'utf8')), before);
  assert.equal(existsSync(join(root, '.mindmux/cli/setup.lock')), false); assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), false);
  const result = JSON.parse((await cli(f, root, ['update', '--refresh-integrations', '--json'])).stdout); assert.deepEqual(result.warnings, []);
});

test('SIGKILL while preparing runtime releases the project lock on retry', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const source = candidate(f), file = join(source, 'src/runtime.mjs');
  writeFileSync(file, readFileSync(file, 'utf8').replace('export function ensureRuntime() {', 'export function ensureRuntime() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);'));
  const program = `import {refreshIntegrations} from ${JSON.stringify(pathToFileURL(join(source, 'src/setup.mjs')).href)}; await refreshIntegrations(${JSON.stringify(root)});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: f.env, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await waitFor(join(root, '.mindmux/cli/setup.lock'), child); const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  const result = JSON.parse((await cli(f, root, ['update', '--refresh-integrations', '--json'])).stdout); assert.deepEqual(result.warnings, []);
});

test('the real 30-second updater timeout rolls back and permits retry', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const marker = join(f.dir, 'timeout-probe-entered'), before = readFileSync(join(root, '.mindmux/cli/setup.json'), 'utf8');
  const program = `import {setup} from ${JSON.stringify(pathToFileURL(join(repo, 'src/setup.mjs')).href)}; import {writeFileSync} from 'node:fs'; await setup(${JSON.stringify(root)}, {local:true,yes:true,json:true,agent:'claude-code'}, {repair:true, probe:async()=>{writeFileSync(${JSON.stringify(marker)},''); await new Promise(resolve=>setTimeout(resolve,60000));}});`;
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', program], { env: f.env, timeout: 30000 }), error => error.killed === true);
  assert.equal(existsSync(marker), true);
  assert.equal(readFileSync(join(root, '.mindmux/cli/setup.json'), 'utf8'), before);
  const result = JSON.parse((await cli(f, root, ['update', '--refresh-integrations', '--json'])).stdout); assert.deepEqual(result.warnings, []);
});

test('crash recovery preserves unrecorded external edits instead of overwriting them', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const marker = join(f.dir, 'foreign-probe-entered'), mcpPath = join(root, '.mcp.json');
  const program = `import {setup} from ${JSON.stringify(pathToFileURL(join(repo, 'src/setup.mjs')).href)}; import {writeFileSync} from 'node:fs'; await setup(${JSON.stringify(root)}, {local:true,yes:true,json:true,agent:'claude-code'}, {repair:true, probe:async()=>{writeFileSync(${JSON.stringify(marker)},''); await new Promise(resolve=>setTimeout(resolve,60000));}});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: f.env, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await waitFor(marker, child); const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  const ownedState = readFileSync(mcpPath, 'utf8'), edited = JSON.parse(ownedState); edited.foreignEdit = 'keep this edit';
  writeFileSync(mcpPath, JSON.stringify(edited));
  assert.throws(() => acquireProjectLock(root), /Configuration changed after interrupted transaction/);
  assert.equal(JSON.parse(readFileSync(mcpPath)).foreignEdit, 'keep this edit');
  assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), true);
  writeFileSync(mcpPath, ownedState);
  const release = acquireProjectLock(root); release();
  assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), false);
});

for (const agent of ['claude-code', 'codex']) test(`real brain.md ${agent} migration is journaled and rolls back settings and scripts`, async t => {
  const f = fixture(t), root = join(f.dir, "legacy 'quoted' 中文"); mkdirSync(root);
  const { localCommand } = await import('../src/brain.mjs');
  const { setup: install } = await import('../src/setup.mjs');
  localCommand(root, ['init', '--no-wire']); localCommand(root, ['install-hooks', '--agent', agent]);
  const folder = agent === 'codex' ? '.codex' : '.claude';
  const settings = join(root, folder, agent === 'codex' ? 'hooks.json' : 'settings.json'), script = join(root, folder, 'hooks/brain-session-start');
  const data = JSON.parse(readFileSync(settings)); data.hooks.SessionStart[0].hooks.push({ type: 'command', command: 'echo keep-foreign' }); writeFileSync(settings, JSON.stringify(data));
  const before = [readFileSync(settings, 'utf8'), readFileSync(script, 'utf8')];
  await assert.rejects(install(root, { local: true, yes: true, json: true, migrate: true, agent }, { probe: async () => { throw new Error('Injected final MCP failure'); } }), /Project configuration restored/);
  assert.deepEqual([readFileSync(settings, 'utf8'), readFileSync(script, 'utf8')], before);
  assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), false);
  const done = await cli(f, root, ['setup', '--local', '--agent', agent, '--migrate', '--yes', '--json']); assert.equal(JSON.parse(done.stdout).mcp.recall, true);
  assert.equal(existsSync(script), false); assert.match(readFileSync(settings, 'utf8'), /keep-foreign/);
});

for (const command of ['clean', 'uninstall', 'remove']) test(`${command} recovers an interrupted removal before ownership preflight`, async t => {
  const f = fixture(t), root = join(f.dir, 'project'); await setup(f, root);
  const mcp = join(root, '.mcp.json'), receipt = join(root, '.mindmux/cli/setup.json'), marker = join(f.dir, 'partial-removal');
  const program = `import {acquireProjectLock} from ${JSON.stringify(pathToFileURL(join(repo, 'src/project-lock.mjs')).href)}; import {beginFileTransaction} from ${JSON.stringify(pathToFileURL(join(repo, 'src/file-transaction.mjs')).href)}; import {writeAtomic} from ${JSON.stringify(pathToFileURL(join(repo, 'src/storage.mjs')).href)}; import {readFileSync,statSync,writeFileSync} from 'node:fs'; acquireProjectLock(${JSON.stringify(root)}); const files=${JSON.stringify([mcp, receipt])}.map(path=>({path,content:readFileSync(path,'utf8'),mode:statSync(path).mode&0o777})); const tx=beginFileTransaction(${JSON.stringify(root)},files,'isolated test backup'); tx.run(()=>{writeAtomic(${JSON.stringify(mcp)},'{}');writeAtomic(${JSON.stringify(receipt)},'{"agents":{}}');writeFileSync(${JSON.stringify(marker)},'');setInterval(()=>{},60000);});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: f.env, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await waitFor(marker, child); const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  if (command === 'uninstall') {
    await assert.rejects(cli(f, root, ['uninstall', '--keep-cli', '--dry-run', '--json']), error => JSON.parse(error.stdout).status === 'blocked');
    assert.equal(readFileSync(mcp, 'utf8'), '{}'); assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), true);
  }
  const args = command === 'clean' ? ['clean', '--keep-login', '--yes', '--json'] : command === 'uninstall' ? ['uninstall', '--keep-cli', '--yes', '--json'] : ['remove', '--json'];
  const result = JSON.parse((await cli(f, root, args)).stdout);
  if (command === 'remove') assert.deepEqual(result.removed, ['claude-code']);
  assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), false);
  assert.equal(existsSync(join(root, '.mindmux/cli/setup.lock')), false);
  assert.ok(!existsSync(mcp) || !JSON.parse(readFileSync(mcp)).mcpServers?.mindmux);
});

test('committed configuration never rolls back when private-journal cleanup fails and the process dies', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); mkdirSync(root);
  const a = join(root, '.mcp.json'), b = join(root, '.mindmux/preferences.json'), marker = join(f.dir, 'commit-complete');
  mkdirSync(join(root, '.mindmux'), { recursive: true }); writeFileSync(a, 'old-a'); writeFileSync(b, 'old-b');
  const program = `import {acquireProjectLock} from ${JSON.stringify(pathToFileURL(join(repo, 'src/project-lock.mjs')).href)}; import {beginFileTransaction} from ${JSON.stringify(pathToFileURL(join(repo, 'src/file-transaction.mjs')).href)}; import {writeAtomic} from ${JSON.stringify(pathToFileURL(join(repo, 'src/storage.mjs')).href)}; import {readFileSync,writeFileSync,chmodSync} from 'node:fs'; acquireProjectLock(${JSON.stringify(root)}); const files=${JSON.stringify([a, b])}.map(path=>({path,content:readFileSync(path,'utf8'),mode:0o600})); const tx=beginFileTransaction(${JSON.stringify(root)},files,'isolated backup');tx.run(()=>{writeAtomic(${JSON.stringify(a)},'new-a');writeAtomic(${JSON.stringify(b)},'new-b');});const fs=await import('node:fs');const oldRm=fs.default.rmSync;fs.default.rmSync=(path,options)=>{if(String(path).startsWith(${JSON.stringify(join(f.home, 'transactions') + '/')}))throw Object.assign(Error('Injected cleanup failure'),{code:'EACCES'});return oldRm(path,options);};(await import('node:module')).syncBuiltinESMExports();const completion=tx.commit();if(!completion.cleanupPending)throw Error('fault injection did not block cleanup');tx.rollback();writeFileSync(${JSON.stringify(marker)},'');setInterval(()=>{},60000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: f.env, stdio: 'ignore' });
  t.after(() => { if (existsSync(join(f.home, 'transactions'))) chmodSync(join(f.home, 'transactions'), 0o700); if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await waitFor(marker, child); const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  assert.deepEqual([readFileSync(a, 'utf8'), readFileSync(b, 'utf8')], ['new-a', 'new-b']);
  // An untrusted project marker cannot undo a private completed state.
  writeFileSync(join(root, '.mindmux/cli/transaction.json'), JSON.stringify({ schema: 2, committed: false }));
  chmodSync(join(f.home, 'transactions'), 0o700); const release = acquireProjectLock(root); release();
  assert.deepEqual([readFileSync(a, 'utf8'), readFileSync(b, 'utf8')], ['new-a', 'new-b']);
  assert.equal(existsSync(join(root, '.mindmux/cli/transaction.json')), false);
});

test('configuration edited while runtime is preparing is preserved before transaction writes', async t => {
  const f = fixture(t), root = join(f.dir, 'project'); mkdirSync(root);
  const source = candidate(f), path = join(source, 'src/runtime.mjs'), mcp = join(root, '.mcp.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('export function ensureRuntime() {', `export function ensureRuntime() { writeJson(${JSON.stringify(mcp)}, {foreignEdit:'preserve-during-runtime-preparation'});`));
  await assert.rejects(cli(f, root, ['setup', '--local', '--agent', 'claude-code', '--yes', '--json'], join(source, 'bin/mmx.mjs')), error => /Configuration changed during preparation/.test(error.stdout));
  assert.deepEqual(JSON.parse(readFileSync(mcp)), { foreignEdit: 'preserve-during-runtime-preparation' });
  assert.equal(existsSync(join(root, '.mindmux/cli/setup.json')), false);
});
