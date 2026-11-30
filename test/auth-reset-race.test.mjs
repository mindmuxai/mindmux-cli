import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { withAuthLock, credentialPath, login } from '../src/cloud.mjs';
import { clean } from '../src/clean.mjs';
import { writeJson } from '../src/storage.mjs';
import { agentCloud } from './helpers/agent-cloud.mjs';
import { startLoginSession } from '../src/login-session.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const cleanUrl = new URL('../src/clean.mjs', import.meta.url).href;
const server = 'http://127.0.0.1:1/mcp';
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-auth-reset-'))), root = join(dir, 'project'); mkdirSync(root);
  const previous = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = join(dir, 'home');
  execFileSync(process.execPath, [bin, '--project', root, 'init', '--local'], { env: process.env, stdio: 'ignore' });
  mkdirSync(join(process.env.MINDMUX_HOME, 'auth'), { recursive: true });
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; rmSync(dir, { recursive: true, force: true }); });
  return { dir, root };
}
async function pausedCleaner(t, fixture) {
  const resume = join(fixture.dir, 'continue-clean');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const auth = join(process.env.MINDMUX_HOME, 'auth'), original = fs.rmSync;
    fs.rmSync = function(path, ...options) {
      if (String(path) === auth) {
        fs.writeSync(1, 'ready-to-delete-auth\\n');
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(${JSON.stringify(resume)})) {
          if (Date.now() >= deadline) throw new Error('Fixture was not resumed');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return original(path, ...options);
    };
    syncBuiltinESMExports();
    const { clean } = await import(${JSON.stringify(cleanUrl)});
    await clean(${JSON.stringify(fixture.root)}, { yes: true });
  `], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const done = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  await Promise.race([once(child.stdout, 'data'), done.then(() => { throw new Error(errors || 'Cleaner exited before the deletion seam'); })]);
  return { resume: () => writeFileSync(resume, 'continue'), done, errors: () => errors };
}

test('clean excludes auth that starts after its preflight and prevents credential resurrection', { timeout: 15000 }, async t => {
  const f = fixture(t), cleaner = await pausedCleaner(t, f);
  let entered = false, unlock, ready;
  const pending = new Promise(resolve => { unlock = resolve; }), started = new Promise(resolve => { ready = resolve; });
  let authError;
  const operation = withAuthLock(server, async () => {
    entered = true; writeJson(credentialPath(server), { tokens: { access_token: 'fixture-initial' } }); ready();
    await pending;
    writeJson(credentialPath(server), { tokens: { access_token: 'fixture-rotated' } });
  }, { waitMs: 100 }).catch(error => { authError = error; });
  try {
    await Promise.race([started, operation]);
    cleaner.resume(); const [code] = await cleaner.done;
    assert.equal(code, 0, cleaner.errors());
  } finally { unlock(); await operation; }
  assert.equal(entered, false, 'a new auth operation must not enter while clean owns the reset gate');
  assert.equal(authError?.code, 'AUTH_BUSY');
  assert.equal(existsSync(credentialPath(server)), false, 'cleaned credentials must not be recreated by a racing operation');
});

test('clean preserves a live auth operation and its credentials', async t => {
  const f = fixture(t);
  let unlock, entered; const pending = new Promise(resolve => { unlock = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const operation = withAuthLock(server, async () => { writeJson(credentialPath(server), { tokens: { access_token: 'fixture-live' } }); entered(); await pending; });
  await ready;
  try {
    const before = readFileSync(credentialPath(server), 'utf8');
    await assert.rejects(clean(f.root, { yes: true }), /authentication is busy/i);
    assert.equal(readFileSync(credentialPath(server), 'utf8'), before);
    assert.equal(existsSync(credentialPath(server) + '.lock'), true);
    assert.equal(existsSync(join(f.root, 'brain/index.md')), true, 'failed cleanup must preserve project data');
  } finally { unlock(); await operation; }
  assert.equal(existsSync(credentialPath(server) + '.lock'), false);
});

test('pending-login launch cannot start while clean owns the reset gate', { timeout: 15000 }, async t => {
  const f = fixture(t), cleaner = await pausedCleaner(t, f);
  let result, error;
  try { result = await startLoginSession(server, { open: false }); } catch (failure) { error = failure; }
  finally { cleaner.resume(); await cleaner.done; }
  // A failed fixture worker is harmless, but it must not be launched across reset.
  assert.equal(result, undefined);
  assert.equal(error?.code, 'AUTH_BUSY');
  assert.equal(existsSync(join(process.env.MINDMUX_HOME, 'auth')), false);
});

async function budgetedLogout(root) {
  const budgetUrl = new URL('../src/operation-budget.mjs', import.meta.url).href;
  const cliUrl = new URL('../src/cli.mjs', import.meta.url).href;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', `
      import { withOperationBudget } from ${JSON.stringify(budgetUrl)};
      import { main } from ${JSON.stringify(cliUrl)};
      try { await withOperationBudget(400, () => main(['--project', ${JSON.stringify(root)}, 'logout', '--server', ${JSON.stringify(server)}, '--json'])); }
      catch (error) { console.log(JSON.stringify({ code: error.code })); process.exitCode = 1; }
    `], { env: process.env, timeout: 5000 }, (error, stdout, stderr) => {
      try { resolve({ exitCode: error?.code || 0, result: JSON.parse(stdout) }); }
      catch { reject(new Error(stderr || stdout || error?.message)); }
    });
  });
}

test('logout honors the reset gate and cannot delete credentials during clean', { timeout: 15000 }, async t => {
  const f = fixture(t); writeJson(credentialPath(server), { tokens: { access_token: 'fixture-before-reset' } });
  const cleaner = await pausedCleaner(t, f);
  let logout;
  try {
    logout = await budgetedLogout(f.root);
    assert.equal(existsSync(credentialPath(server)), true, 'logout must not mutate auth while reset is in progress');
  } finally { cleaner.resume(); await cleaner.done; }
  assert.equal(logout.exitCode, 1); assert.equal(logout.result.code, 'AUTH_BUSY');
  assert.equal(existsSync(credentialPath(server)), false);
});

test('logout preserves live auth and works normally after the operation ends', async t => {
  const f = fixture(t); let release, entered;
  const pending = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const operation = withAuthLock(server, async () => { writeJson(credentialPath(server), { tokens: { access_token: 'fixture-live' } }); entered(); await pending; });
  await ready;
  try {
    const logout = await budgetedLogout(f.root);
    assert.equal(logout.exitCode, 1); assert.equal(logout.result.code, 'AUTH_BUSY');
    assert.equal(existsSync(credentialPath(server)), true);
  } finally { release(); await operation; }
  const result = JSON.parse(execFileSync(process.execPath, [bin, '--project', f.root, 'logout', '--server', server, '--json'], { env: process.env, encoding: 'utf8' }));
  assert.equal(result.signedOut, true); assert.equal(existsSync(credentialPath(server)), false);
});

test('post-authorization login configuration remains protected from clean', { timeout: 10000 }, async t => {
  const f = fixture(t), cloud = await agentCloud(); t.after(() => cloud.close());
  let release, entered, authorization;
  const pending = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const signingIn = login(cloud.serverUrl, { open: false, output: () => {},
    onAuthorization: url => { authorization = fetch(url); },
    onAuthorized: async () => { entered(); await pending; writeJson(join(process.env.MINDMUX_HOME, 'config.json'), { server: cloud.serverUrl }); },
  });
  try {
    await ready;
    await assert.rejects(clean(f.root, { yes: true }), /authentication is busy/i);
    assert.equal(existsSync(credentialPath(cloud.serverUrl)), true);
    assert.equal(existsSync(join(f.root, 'brain/index.md')), true);
  } finally { release(); await signingIn; await authorization; }
  assert.equal(existsSync(join(process.env.MINDMUX_HOME, 'config.json')), true);
});

test('clean revalidates its plan after waiting for the reset gate', async t => {
  const f = fixture(t);
  const { tryAuthResetGate } = await import('../src/auth-reset-gate.mjs');
  const { mergePreferences, readJson } = await import('../src/storage.mjs');
  const release = tryAuthResetGate(); assert.equal(typeof release, 'function');
  const cleaning = clean(f.root, { yes: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  mergePreferences(f.root, { editorPreference: 'fixture-new-setting' });
  release();
  await assert.rejects(cleaning, /Configuration changed/);
  assert.equal(readJson(join(f.root, '.mindmux/preferences.json'), {}).editorPreference, 'fixture-new-setting');
  assert.equal(existsSync(join(f.root, 'brain/index.md')), true);
});
