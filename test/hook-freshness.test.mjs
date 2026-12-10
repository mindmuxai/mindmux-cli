import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, existsSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { CLI_BIN } from '../src/integrations.mjs';
import { credentialPath } from '../src/cloud.mjs';
import { mergePreferences, writeJson } from '../src/storage.mjs';
import { agentCloud } from './helpers/agent-cloud.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-hook-freshness-'))), root = join(dir, 'project'); mkdirSync(root);
  const home = join(dir, 'home');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (args, input = '', selectedHome = home) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLI_BIN, '--project', root, ...args], { env: { ...process.env, MINDMUX_HOME: selectedHome }, timeout: 15000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr || error.message));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(args[0] === 'hook' ? JSON.stringify({ cwd: root, session_id: 'fixture-session', turn_id: 'one', prompt: 'hello', ...input }) : input);
  });
  return { root, home, cli, hook: (event, extra = {}) => cli(['hook', '--agent', 'codex', event], extra) };
}

async function controlledCloud(t, f, { fail = false } = {}) {
  const cloud = await agentCloud();
  let enter, unblock, held = false;
  const ready = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { unblock = resolve; });
  const proxy = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const rpc = body ? JSON.parse(body) : {};
      if (!held && rpc.method === 'tools/call' && rpc.params?.name === 'resolve_brain') {
        held = true; enter(); await wait;
        if (fail) { if (!res.destroyed) { res.writeHead(500); res.end('{}'); } return; }
      }
      if (res.destroyed) return;
      const reply = await fetch(cloud.serverUrl, { method: req.method, headers: { accept: req.headers.accept || 'application/json', 'content-type': 'application/json', authorization: req.headers.authorization || '' }, ...(body ? { body } : {}) });
      if (res.destroyed) return;
      res.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') || 'application/json' }); res.end(Buffer.from(await reply.arrayBuffer()));
    } catch { if (!res.destroyed) { if (!res.headersSent) res.writeHead(500); res.end('{}'); } }
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => { unblock(); proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); await cloud.close(); });
  const server = 'http://127.0.0.1:' + proxy.address().port + '/mcp';
  mergePreferences(f.root, { cloudBrain: { enabled: true, brainId: 'fixture-old' }, mindmuxCli: { server } });
  const prior = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = f.home;
  try { writeJson(credentialPath(server), { tokens: { access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 3600 } }); }
  finally { if (prior === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = prior; }
  return { ready, release: unblock, server };
}

for (const fail of [false, true]) {
  test(`a late ${fail ? 'failed' : 'successful'} recall cannot replace a newer turn's context or receipt`, { timeout: 12000 }, async t => {
    const f = fixture(t), cloud = await controlledCloud(t, f, { fail });
    const first = f.hook('prompt'); await cloud.ready;
    const second = await f.hook('prompt', { turn_id: 'two' });
    assert.match(second.hookSpecificOutput.additionalContext, /--review-token/);
    const receipt = readFileSync(join(f.root, '.mindmux/cli/last-codex-prompt.json'), 'utf8');
    assert.equal(JSON.parse(receipt).status, 'emitted', 'the newer recall must succeed while the first request is pending');
    const sessions = join(f.root, '.mindmux/cli/sessions');
    const contexts = () => readdirSync(sessions).sort().map(name => [name, readFileSync(join(sessions, name), 'utf8')]);
    const currentContext = contexts();
    cloud.release(); assert.deepEqual(await first, {});
    assert.equal(readFileSync(join(f.root, '.mindmux/cli/last-codex-prompt.json'), 'utf8'), receipt);
    assert.deepEqual(contexts(), currentContext, 'the old request must not replace the newer successful recall cache');
    assert.deepEqual(await f.hook('stop', { turn_id: 'two' }), {});
  });
}

for (const agent of ['codex', 'claude-code', 'cursor']) {
  test(`${agent} drops obsolete Brain context after binding A to B while recall is pending`, { timeout: 12000 }, async t => {
    const f = fixture(t), cloud = await controlledCloud(t, f);
    const first = f.cli(['hook', '--agent', agent, 'prompt'], {}); await cloud.ready;
    mergePreferences(f.root, { cloudBrain: { enabled: true, brainId: 'fixture-new' }, mindmuxCli: { server: cloud.server } });
    cloud.release(); assert.deepEqual(await first, {});
    assert.equal(existsSync(join(f.root, `.mindmux/cli/last-${agent}-prompt.json`)), false);
    if (agent === 'codex') assert.equal(existsSync(join(f.root, '.mindmux/cli/sessions')), false);
    else {
      // The initial invalidation marker must not acquire obsolete context.
      const sessions = await import('node:fs').then(fs => fs.readdirSync(join(f.root, '.mindmux/cli/sessions')));
      for (const name of sessions) assert.equal(JSON.parse(readFileSync(join(f.root, '.mindmux/cli/sessions', name))).context, undefined);
    }
  });
}

for (const agent of ['codex', 'claude-code', 'cursor']) {
  test(`${agent} suppresses context when binding configuration becomes unreadable during recall`, { timeout: 12000 }, async t => {
    const f = fixture(t), cloud = await controlledCloud(t, f);
    const first = f.cli(['hook', '--agent', agent, 'prompt'], {}); await cloud.ready;
    writeFileSync(join(f.root, '.mindmux/preferences.json'), '{invalid');
    cloud.release(); assert.deepEqual(await first, {});
    assert.equal(existsSync(join(f.root, `.mindmux/cli/last-${agent}-prompt.json`)), false);
  });
}

test('interruption while recall is pending suppresses its closed review token', { timeout: 12000 }, async t => {
  const f = fixture(t), cloud = await controlledCloud(t, f);
  const first = f.hook('prompt'); await cloud.ready;
  await f.hook('interrupt'); cloud.release(); assert.deepEqual(await first, {});
  assert.equal(existsSync(join(f.root, '.mindmux/cli/last-codex-prompt.json')), false);
});

test('timeout fallback from an obsolete turn cannot replace the newer successful receipt', { timeout: 12000 }, async t => {
  const f = fixture(t), cloud = await controlledCloud(t, f);
  const first = f.hook('prompt'); await cloud.ready;
  await f.hook('prompt', { turn_id: 'two' });
  const receipt = readFileSync(join(f.root, '.mindmux/cli/last-codex-prompt.json'), 'utf8');
  assert.equal(JSON.parse(receipt).status, 'emitted');
  assert.deepEqual(await first, {});
  assert.equal(readFileSync(join(f.root, '.mindmux/cli/last-codex-prompt.json'), 'utf8'), receipt);
  cloud.release();
});

test('extreme installation paths degrade explicitly without truncating the review token', async t => {
  const f = fixture(t); await f.cli(['init', '--local']);
  // Local Brain hooks do not access this synthetic CLI home. It stresses the
  // instruction budget without creating an overlong filesystem path.
  const home = '/' + 'x'.repeat(12000);
  const result = await f.cli(['hook', '--agent', 'codex', 'prompt'], {}, home);
  const context = result.hookSpecificOutput.additionalContext;
  assert.ok(Buffer.byteLength(context) <= 9500);
  assert.match(context, /guidance.*omitted|guidance.*shortened/i);
  assert.match(context, /reviewToken=[a-f0-9]{64}/);
  assert.match(context, /mindmux_brain/);
  assert.doesNotMatch(context, /x{1000}/);
});
