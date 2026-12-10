import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { credentialPath, withCloud, login } from '../src/cloud.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { agentCloud } from './helpers/agent-cloud.mjs';

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function wireFixture(t, { beforeAuth, onRefresh, onCall } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mmx-auth-review-')), previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = home;
  let origin, access = 'access-0';
  const refreshes = [], calls = [];
  const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, { resource: origin + '/mcp', authorization_servers: [origin] });
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) return json(res, {
        issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'],
      });
      let raw = ''; for await (const part of req) raw += part;
      if (url.pathname === '/token') {
        const form = new URLSearchParams(raw); refreshes.push(form.get('refresh_token'));
        const result = await onRefresh?.(refreshes.length);
        return json(res, result?.body || { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 604800 }, result?.status || 200);
      }
      if (url.pathname !== '/mcp') return json(res, {}, 404);
      const rpc = raw ? JSON.parse(raw) : undefined;
      await beforeAuth?.({ req, rpc });
      if (req.headers.authorization !== `Bearer ${access}`) {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }); return res.end();
      }
      if (req.method === 'GET') { res.writeHead(405); return res.end(); }
      if (!('id' in rpc)) { res.writeHead(202); return res.end(); }
      let result;
      if (rpc.method === 'initialize') result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'auth-review', version: '1' } };
      else if (rpc.method === 'tools/call') {
        calls.push(rpc.params.name);
        await onCall?.({ req, res, name: rpc.params.name });
        if (res.destroyed) return;
        result = { content: [{ type: 'text', text: '{"ok":true}' }] };
      } else result = { tools: [] };
      return json(res, { jsonrpc: '2.0', id: rpc.id, result });
    } catch (error) { if (!res.headersSent && !res.destroyed) json(res, { error: error.message }, 500); else res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin + '/mcp';
  writeJson(credentialPath(url), { client: { client_id: 'fixture', issuer: origin }, redirectUrl: 'http://127.0.0.1:1234/callback',
    tokens: { access_token: 'access-0', refresh_token: 'refresh-0', token_type: 'Bearer', issuer: origin } });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  return { url, calls, refreshes, setAccess: value => { access = value; } };
}

test('a business RPC can refresh after the initial connection without replaying an authorized mutation', { timeout: 10000 }, async t => {
  const cloud = await wireFixture(t);
  await withCloud(cloud.url, async call => {
    cloud.setAccess('access-1');
    assert.deepEqual(await call('write'), { ok: true });
  });
  assert.deepEqual(cloud.calls, ['write']);
  assert.ok(cloud.refreshes.length >= 1);
  assert.equal(readJson(credentialPath(cloud.url)).tokens.access_token, 'access-1');
});

test('a mutation with a lost response is never replayed by authentication recovery', { timeout: 10000 }, async t => {
  const cloud = await wireFixture(t, { onCall: ({ req }) => req.socket.destroy() });
  await assert.rejects(withCloud(cloud.url, call => call('write')));
  assert.deepEqual(cloud.calls, ['write']);
  assert.equal(cloud.refreshes.length, 0);
});

test('parallel business RPCs tolerate a late 401 while the other authenticated retry is still pending', { timeout: 10000 }, async t => {
  const retried = deferred(), release = deferred();
  const cloud = await wireFixture(t, {
    beforeAuth: async ({ req, rpc }) => {
      if (rpc?.params?.name === 'second' && req.headers.authorization === 'Bearer access-0') await retried.promise;
    },
    onCall: async ({ name }) => { if (name === 'first') { retried.resolve(); await release.promise; } },
  });
  await withCloud(cloud.url, async call => {
    cloud.setAccess('access-1');
    const first = call('first');
    const second = await call('second').then(value => ({ value }), error => ({ error }));
    release.resolve(); await first;
    assert.equal(second.error, undefined, second.error?.message);
    assert.deepEqual(second.value, { ok: true });
  });
  assert.deepEqual([...cloud.calls].sort(), ['first', 'second']);
});

test('a delayed SSE invalid_grant cannot erase credentials refreshed by a business POST', { timeout: 10000 }, async t => {
  const sseRefresh = deferred(), postDone = deferred(), sseDone = deferred();
  let rotate = true;
  const cloud = await wireFixture(t, {
    beforeAuth: ({ req }) => {
      if (rotate && req.method === 'GET') { rotate = false; cloud.setAccess('access-1'); }
      if (req.method === 'GET' && req.headers.authorization === 'Bearer access-1') sseDone.resolve();
    },
    onRefresh: async count => {
      if (count === 1) { sseRefresh.resolve(); await postDone.promise; return { status: 400, body: { error: 'invalid_grant' } }; }
    },
  });
  await withCloud(cloud.url, async call => {
    await sseRefresh.promise;
    assert.deepEqual(await call('read'), { ok: true });
    postDone.resolve(); await sseDone.promise;
    assert.deepEqual(await call('read-again'), { ok: true });
  });
  assert.equal(readJson(credentialPath(cloud.url)).tokens.access_token, 'access-1');
  assert.deepEqual(cloud.calls, ['read', 'read-again']);
});

test('explicit browser login replaces existing credentials with the newly authorized tokens', { timeout: 10000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mmx-review-relogin-')), previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = home;
  const cloud = await agentCloud();
  t.after(async () => {
    await cloud.close();
    if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  writeJson(credentialPath(cloud.serverUrl), { sessionId: 'old-login', client: { client_id: 'old-client' },
    redirectUrl: 'http://127.0.0.1:1234/callback', tokens: { access_token: 'old-access', refresh_token: 'old-refresh', token_type: 'Bearer' } });
  let authorization;
  await login(cloud.serverUrl, { open: false, output: () => {}, onAuthorization: url => { authorization = fetch(url); } });
  await authorization;
  const saved = readJson(credentialPath(cloud.serverUrl));
  assert.equal(saved.tokens?.access_token, 'fixture-access-token');
  assert.notEqual(saved.sessionId, 'old-login');
  await withCloud(cloud.serverUrl, call => call('list_workspaces'));
});

test('a refresh in flight cannot overwrite a new explicit session with the same client and callback', { timeout: 10000 }, async t => {
  const entered = deferred(), resume = deferred();
  const cloud = await wireFixture(t, { onRefresh: async () => { entered.resolve(); await resume.promise; } });
  cloud.setAccess('access-1');
  const path = credentialPath(cloud.url);
  const pending = withCloud(cloud.url, call => call('write'));
  const rejected = assert.rejects(pending, { code: 'AUTH_SESSION_CHANGED' });
  await entered.promise;
  const replacement = { ...readJson(path), sessionId: 'new-explicit-login', tokens: {
    ...readJson(path).tokens, access_token: 'access-new-login', refresh_token: 'refresh-new-login',
  } };
  writeJson(path, replacement); resume.resolve(); await rejected;
  assert.deepEqual(readJson(path), replacement);
  assert.deepEqual(cloud.calls, []);
});

test('declining explicit browser login preserves the previous authorized session', { timeout: 10000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mmx-review-declined-login-')), previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = home;
  const cloud = await agentCloud();
  t.after(async () => {
    await cloud.close();
    if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const original = { sessionId: 'previous-login', client: { client_id: 'previous-client' },
    tokens: { access_token: 'previous-access', refresh_token: 'previous-refresh', token_type: 'Bearer' } };
  writeJson(credentialPath(cloud.serverUrl), original);
  let authorization;
  await assert.rejects(login(cloud.serverUrl, { open: false, output: () => {}, onAuthorization: url => {
    const denied = new URL(url); denied.searchParams.set('deny', '1'); authorization = fetch(denied);
  } }), /Authorization declined/);
  await authorization;
  assert.deepEqual(readJson(credentialPath(cloud.serverUrl)), original);
});
