import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthProvider, credentialPath, withCloud, withAuthLock } from '../src/cloud.mjs';
import { readJson, writeJson, mergePreferences } from '../src/storage.mjs';
import { withOperationBudget } from '../src/operation-budget.mjs';
import { runHook } from '../src/hooks.mjs';
import { refreshCloud } from './helpers/refresh-cloud.mjs';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const server = 'http://127.0.0.1:1/mcp';
const tokens = n => ({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: 'Bearer' });
function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-auth-concurrency-'));
  const previous = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; rmSync(dir, { recursive: true, force: true }); });
  writeJson(credentialPath(server), { client: { client_id: 'fixture' }, redirectUrl: 'http://127.0.0.1:1234/callback', tokens: tokens(0), ...extra });
  return () => readJson(credentialPath(server));
}

test('a delayed refresh adopts the newer committed credentials instead of rolling them back', async t => {
  const read = fixture(t), early = new AuthProvider(server), late = new AuthProvider(server);
  await early.saveTokens(tokens(1));
  const newest = new AuthProvider(server); await newest.saveTokens(tokens(2));
  await late.saveTokens(tokens(1));
  assert.deepEqual(read().tokens, tokens(2));
  assert.deepEqual(late.tokens(), tokens(2));
});

test('a stale invalid_grant cannot delete a successful refresh', async t => {
  const read = fixture(t), stale = new AuthProvider(server), winner = new AuthProvider(server);
  await winner.saveTokens(tokens(1));
  await stale.invalidateCredentials('tokens');
  assert.deepEqual(read().tokens, tokens(1));
  assert.deepEqual(stale.tokens(), tokens(1));
});

test('a delayed refresh cannot recreate removed credentials or overwrite a new login', async t => {
  fixture(t); const stale = new AuthProvider(server);
  rmSync(credentialPath(server));
  await assert.rejects(stale.saveTokens(tokens(1)), { code: 'AUTH_SESSION_CHANGED' });
  assert.equal(existsSync(credentialPath(server)), false);
  writeJson(credentialPath(server), { sessionId: 'new-session', client: { client_id: 'new-client' }, tokens: tokens(4) });
  await assert.rejects(stale.saveTokens(tokens(2)), { code: 'AUTH_SESSION_CHANGED' });
  assert.deepEqual(readJson(credentialPath(server)).tokens, tokens(4));
});

test('issuer metadata updates preserve concurrently refreshed tokens and unknown credential fields', async t => {
  const read = fixture(t, { custom: 'preserved' }), stale = new AuthProvider(server), winner = new AuthProvider(server);
  await winner.saveTokens(tokens(1));
  await stale.saveClientInformation({ client_id: 'fixture', issuer: 'http://127.0.0.1:1' });
  assert.deepEqual(read().tokens, tokens(1));
  assert.equal(read().custom, 'preserved');
  assert.equal(read().client.issuer, 'http://127.0.0.1:1');
  await stale.saveTokens(tokens(0));
  assert.deepEqual(read().tokens, tokens(1), 'issuer stamping must not advance the token comparison baseline');
});

test('legacy requests cannot join a newly published login with the same client and callback', async t => {
  const read = fixture(t), stale = new AuthProvider(server);
  writeJson(credentialPath(server), { ...read(), sessionId: 'new-login' });
  await assert.rejects(stale.saveTokens(tokens(1)), { code: 'AUTH_SESSION_CHANGED' });
  assert.deepEqual(read().tokens, tokens(0));
});

test('legacy refresh and issuer stamping before migration keep the same login identity', async t => {
  const read = fixture(t), connected = new AuthProvider(server);
  writeJson(credentialPath(server), { ...read(), client: { ...read().client, issuer: 'http://127.0.0.1:1' }, tokens: tokens(1) });
  await new AuthProvider(server).saveTokens(tokens(2));
  await connected.withSnapshot(() => { assert.deepEqual(connected.tokens(), tokens(2)); });
});

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function cloudFixture(t, options = {}, initial = tokens(0)) {
  fixture(t); const cloud = await refreshCloud(options); t.after(() => cloud.close());
  writeJson(credentialPath(cloud.serverUrl), { client: { client_id: 'fixture', issuer: cloud.origin },
    redirectUrl: 'http://127.0.0.1:1234/callback', tokens: { ...initial, issuer: cloud.origin } });
  return cloud;
}

test('a slow Cloud RPC does not block another real hook or own an auth lock', { timeout: 10000 }, async t => {
  const entered = deferred(), resume = deferred();
  const cloud = await cloudFixture(t, { onCall: async ({ name }) => { if (name === 'slow') { entered.resolve(); await resume.promise; } } }, tokens(1));
  const root = join(process.env.MINDMUX_HOME, 'project'); mkdirSync(root);
  mergePreferences(root, { cloudBrain: { enabled: true, brainId: 'fixture' }, mindmuxCli: { server: cloud.serverUrl } });
  const slow = withCloud(cloud.serverUrl, call => call('slow')); await entered.promise;
  try {
    assert.equal(existsSync(credentialPath(cloud.serverUrl) + '.lock'), false);
    const hook = await runHook(root, 'codex', 'session-start', { session_id: 'fixture', cwd: root });
    assert.ok(hook.hookSpecificOutput?.additionalContext);
    assert.equal(readJson(join(root, '.mindmux/cli/last-codex-session-start.json')).status, 'emitted');
  } finally { resume.resolve(); await slow; }
});

test('valid-token RPCs do not wait for a live legacy authentication lock', async t => {
  const cloud = await cloudFixture(t, {}, tokens(1));
  await withAuthLock(cloud.serverUrl, () => withOperationBudget(500, () => withCloud(cloud.serverUrl, call => call('read'))));
  assert.deepEqual(cloud.calls, ['read']);
});

test('independent CLI processes can concurrently refresh the same credential through the SDK', { timeout: 10000 }, async t => {
  const both = deferred();
  const cloud = await cloudFixture(t, { onRefresh: async (_, count) => { if (count === 2) both.resolve(); await both.promise; } });
  const module = new URL('../src/cloud.mjs', import.meta.url).href;
  const run = () => new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e',
    `import { withCloud } from ${JSON.stringify(module)}; await withCloud(${JSON.stringify(cloud.serverUrl)}, call => call('read'));`],
  { env: process.env, timeout: 8000 }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout)));
  await Promise.all([run(), run()]);
  assert.deepEqual(cloud.refreshes, ['refresh-0', 'refresh-0']);
  assert.equal(readJson(credentialPath(cloud.serverUrl)).tokens.access_token, 'access-1');
  assert.equal(cloud.calls.length, 2);
});

test('same-provider concurrent sends keep independent credential snapshots', async t => {
  const read = fixture(t), provider = new AuthProvider(server), late = deferred(), captured = deferred();
  const delayed = provider.withSnapshot(async () => { captured.resolve(); await late.promise; await provider.saveTokens(tokens(1)); });
  await captured.promise;
  await provider.withSnapshot(() => provider.saveTokens(tokens(1)));
  await provider.withSnapshot(() => provider.saveTokens(tokens(2)));
  late.resolve(); await delayed;
  assert.deepEqual(read().tokens, tokens(2));
});

test('transient OAuth failure preserves credentials and never reports a required login', async t => {
  const cloud = await cloudFixture(t, { onRefresh: () => ({ status: 503, body: { error: 'temporarily_unavailable' } }) });
  const before = readJson(credentialPath(cloud.serverUrl));
  await assert.rejects(withCloud(cloud.serverUrl, call => call('write')), { code: 'AUTH_REFRESH_FAILED' });
  assert.deepEqual(readJson(credentialPath(cloud.serverUrl)), before);
  assert.equal(cloud.calls.length, 0);
});

for (const [status, body] of [[503, { error: 'invalid_grant' }], [429, { error: 'invalid_client' }], [200, { invalid: 'token response' }]]) {
  test(`HTTP ${status} invalid refresh response never clears saved credentials`, async t => {
    const cloud = await cloudFixture(t, { onRefresh: () => ({ status, body }) });
    const before = readJson(credentialPath(cloud.serverUrl));
    await assert.rejects(withCloud(cloud.serverUrl, call => call('write')), { code: 'AUTH_REFRESH_FAILED' });
    assert.deepEqual(readJson(credentialPath(cloud.serverUrl)), before);
    assert.equal(cloud.calls.length, 0);
  });
}

test('the real SDK issuer-stamping sequence cannot roll back a newer refresh', async t => {
  const entered = deferred(), resume = deferred();
  const cloud = await cloudFixture(t, { validAccess: 'access-2', onRefresh: async () => { entered.resolve(); await resume.promise; } });
  const path = credentialPath(cloud.serverUrl), before = readJson(path);
  delete before.client.issuer; writeJson(path, before);
  const delayed = withCloud(cloud.serverUrl, call => call('read'));
  await entered.promise;
  await new AuthProvider(cloud.serverUrl).saveTokens({ ...tokens(2), issuer: cloud.origin });
  resume.resolve(); await delayed;
  assert.equal(readJson(path).tokens.access_token, 'access-2');
});

test('a delayed SDK invalid_grant keeps the winner and retries with its current refresh token', async t => {
  const entered = deferred(), resume = deferred();
  const cloud = await cloudFixture(t, { validAccess: 'access-2', onRefresh: async form => {
    if (form.get('refresh_token') === 'refresh-0') {
      entered.resolve(); await resume.promise; return { status: 400, body: { error: 'invalid_grant' } };
    }
    return { body: tokens(2) };
  } });
  const late = withCloud(cloud.serverUrl, call => call('read'));
  await entered.promise;
  await new AuthProvider(cloud.serverUrl).saveTokens({ ...tokens(1), issuer: cloud.origin });
  resume.resolve(); await late;
  assert.deepEqual(cloud.refreshes, ['refresh-0', 'refresh-1']);
  assert.equal(readJson(credentialPath(cloud.serverUrl)).tokens.access_token, 'access-2');
});

test('SDK refresh cannot resurrect credentials deleted while the token request is in flight', async t => {
  const entered = deferred(), resume = deferred();
  const cloud = await cloudFixture(t, { onRefresh: async () => { entered.resolve(); await resume.promise; } });
  const result = withCloud(cloud.serverUrl, call => call('write'));
  const rejected = assert.rejects(result, { code: 'AUTH_SESSION_CHANGED' });
  await entered.promise; rmSync(credentialPath(cloud.serverUrl)); resume.resolve(); await rejected;
  assert.equal(existsSync(credentialPath(cloud.serverUrl)), false);
  assert.equal(cloud.calls.length, 0);
});
