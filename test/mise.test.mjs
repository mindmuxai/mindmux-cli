import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectMiseInstallation, miseUpdateInfo, upgradeMise } from '../src/mise.mjs';

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-mise-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, 'bin'); mkdirSync(bin);
  const command = join(bin, 'mise'); writeFileSync(command, '#!/bin/sh\n', { mode: 0o700 });
  const tools = join(base, 'installs/npm-mindmux-cli'); mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, '.mise.backend.toml'), 'short = "npm:@mindmux/cli"\n');
  const make = version => {
    const installRoot = join(tools, version), path = join(installRoot, 'node_modules/@mindmux/cli');
    mkdirSync(join(path, 'bin'), { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name: '@mindmux/cli', version, bin: { mmx: 'bin/mmx.mjs' } }));
    writeFileSync(join(path, 'bin/mmx.mjs'), '');
    const wrapper = join(installRoot, 'node_modules/.bin/mmx'); mkdirSync(join(installRoot, 'node_modules/.bin'));
    writeFileSync(wrapper, '#!/bin/sh\nexec node mmx.mjs "$@"\n', { mode: 0o700 });
    return { path, installRoot, wrapper, row: { version, install_path: installRoot, installed: true, requested_version: '0.1', source: { type: 'mise.toml', path: join(base, 'global.toml') } } };
  };
  const old = make('0.1.10'), next = make('0.1.15');
  let upgraded = false;
  const calls = [];
  const run = async (cmd, args, opts) => {
    assert.equal(cmd, command); calls.push({ cmd, args, opts });
    if (args[0] === 'ls') return JSON.stringify([(upgraded ? next : old).row]);
    if (args[0] === 'outdated') return JSON.stringify({ 'npm:@mindmux/cli': { name: 'npm:@mindmux/cli', requested: '0.1', current: '0.1.10', latest: '0.1.15' } });
    if (args[0] === 'upgrade') { upgraded = true; return ''; }
    if (args[0] === 'which') return next.wrapper;
    if (args[0] === 'exec') return '0.1.15';
    throw new Error(`Unexpected command: ${args}`);
  };
  return { base, command, env: { PATH: bin }, old, next, run, calls };
}

test('mise ownership requires metadata plus authoritative JSON and global ownership', async t => {
  const f = fixture(t);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, run: f.run, env: f.env });
  assert.equal(result.manager, 'mise'); assert.equal(result.manual, false); assert.equal(result.version, '0.1.10');
  assert.equal(result.command, f.command); assert.equal(result.installRoot, f.old.installRoot);
});

test('MISE environment alone never implies ownership', async t => {
  const f = fixture(t); rmSync(join(f.base, 'installs/npm-mindmux-cli/.mise.backend.toml'));
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: { ...f.env, MISE_DATA_DIR: f.base }, run: () => { throw new Error('must not execute'); } });
  assert.equal(result, undefined);
});

test('mise metadata without executable produces manual recovery without npm fallback', async t => {
  const f = fixture(t);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: { PATH: '' }, run: f.run });
  assert.equal(result.manual, true); assert.match(result.reason, /executable is unavailable/); assert.equal(f.calls.length, 0);
});

test('forged metadata does not authorize an unrelated package', async t => {
  const f = fixture(t);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: async () => JSON.stringify([f.next.row]) });
  assert.equal(result.manual, true); assert.match(result.reason, /could not be confirmed/);
});

test('project-only requests are manual; global pin is not rewritten', async t => {
  const f = fixture(t);
  const run = (cmd, args) => args.includes('--global') ? Promise.resolve('[]') : f.run(cmd, args);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run });
  assert.equal(result.manual, true); assert.match(result.reason, /Project version requests are never changed/);
});

test('eligibility follows mise policy instead of registry latest', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const result = await miseUpdateInfo(installation, { run: async () => '{}' });
  assert.equal(result.available, false); assert.equal(result.latest, '0.1.10'); assert.equal(result.policyLimited, true);
  const available = await miseUpdateInfo(installation, { run: f.run });
  assert.equal(available.latest, '0.1.15'); assert.equal(available.requested, '0.1');
});

test('upgrade respects manager policy and verifies explicit shell wrapper execution', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const result = await upgradeMise(installation, { run: f.run, env: f.env, root: f.base, latest: '0.1.15' });
  assert.equal(result.installedVersion, '0.1.15');
  assert.deepEqual(result.exec, { command: f.command, argsPrefix: ['exec', 'npm:@mindmux/cli@0.1.15', '--', 'mmx'] });
  assert.deepEqual(f.calls.find(call => call.args[0] === 'upgrade').args, ['upgrade', '--global', 'npm:@mindmux/cli']);
  assert.ok(f.calls.every(call => !call.args.includes('--bump') && !call.args.includes('--prune')));
});

test('changed manager eligibility aborts before installation', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  await assert.rejects(upgradeMise(installation, { run: f.run, env: f.env, latest: '0.1.16' }), /eligibility changed/);
  assert.equal(f.calls.some(call => call.args[0] === 'upgrade'), false);
});

test('missing or changed installed package identity prevents refresh execution', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  writeFileSync(join(f.next.path, 'package.json'), JSON.stringify({ name: 'another-package', version: '0.1.15' }));
  await assert.rejects(upgradeMise(installation, { run: f.run, env: f.env }), /package identity/);
  assert.equal(f.calls.some(call => call.args[0] === 'exec'), false);
});

test('mise command resolution outside confirmed installation prevents execution', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const run = (cmd, args, opts) => args[0] === 'which' ? Promise.resolve(f.command) : f.run(cmd, args, opts);
  await assert.rejects(upgradeMise(installation, { run, env: f.env }), /outside its verified installation/);
});

test('mise upgrade policy errors propagate without npm fallback', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const run = (cmd, args, opts) => args[0] === 'upgrade' ? Promise.reject(new Error('blocked by minimum_release_age')) : f.run(cmd, args, opts);
  await assert.rejects(upgradeMise(installation, { run, env: f.env }), /minimum_release_age/);
});

test('multiple global versions require manual selection', async t => {
  const f = fixture(t);
  const run = (cmd, args) => args.includes('--global') ? Promise.resolve(JSON.stringify([f.old.row, f.next.row])) : f.run(cmd, args);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run });
  assert.equal(result.manual, true);
});

test('malformed authoritative JSON cannot authorize installer operations', async t => {
  const f = fixture(t);
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: async () => '{broken' });
  assert.equal(result.manual, true); assert.match(result.reason, /verification failed/);
});

test('mise JSON cannot nominate a different package identity', async t => {
  const f = fixture(t);
  writeFileSync(join(f.old.path, 'package.json'), JSON.stringify({ name: '@someone/cli', version: '0.1.10', bin: { mmx: 'bin/mmx.mjs' } }));
  const result = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  assert.equal(result.manual, true);
});

test('outdated records must identify the expected tool and current version', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  await assert.rejects(miseUpdateInfo(installation, { run: async () => JSON.stringify({ 'npm:@mindmux/cli': { name: 'npm:other', requested: '0.1', current: '0.1.10', latest: '0.1.15' } }) }), /does not match/);
});

test('fixed manager requests do not upgrade or bump when policy reports no candidate', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const run = (cmd, args, opts) => args[0] === 'outdated' ? Promise.resolve('{}') : f.run(cmd, args, opts);
  await assert.rejects(upgradeMise(installation, { run, env: f.env }), /eligibility changed/);
  assert.equal(f.calls.some(call => call.args[0] === 'upgrade'), false);
});

test('changed executable selection during confirmation aborts upgrade', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  await assert.rejects(upgradeMise(installation, { run: f.run, env: { PATH: '' } }), /changed during confirmation/);
  assert.equal(f.calls.some(call => call.args[0] === 'upgrade'), false);
});

test('mise exec version mismatch prevents returning refresh command', async t => {
  const f = fixture(t), installation = await detectMiseInstallation({ packageRoot: f.old.path, env: f.env, run: f.run });
  const run = (cmd, args, opts) => args[0] === 'exec' ? Promise.resolve('0.1.10') : f.run(cmd, args, opts);
  await assert.rejects(upgradeMise(installation, { run, env: f.env }), /different CLI version/);
});
