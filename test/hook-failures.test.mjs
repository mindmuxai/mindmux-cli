import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { mergePreferences, writeJson, readJson } from '../src/storage.mjs';
import { credentialPath, withAuthLock } from '../src/cloud.mjs';
import { agentCloud } from './helpers/agent-cloud.mjs';
const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const input = { session_id: 'fixture-session', turn_id: 'fixture-turn', prompt: 'hello' };
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-hook-failures-'))), root = join(dir, 'project'); mkdirSync(root);
  const old = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = join(dir, 'home');
  t.after(() => { if (old === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = old; rmSync(dir, { recursive: true, force: true }); });
  const cli = async (args, data = '') => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, '--project', root, ...args], { env: process.env, timeout: 20000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr || error.message));
      try { resolve(JSON.parse(stdout)); } catch(e) { reject(e); }
    });
    child.stdin.end(args[0] === 'hook' ? JSON.stringify({ cwd: root, ...input, ...data }) : data);
  });
  return { root, dir, cli, hook: (event, extra = {}) => cli(['hook', '--agent', 'codex', event], extra) };
}
function bind(root, server) {
  mergePreferences(root, { cloudBrain: { enabled: true, brainId: 'test-brain' }, mindmuxCli: { server } });
  writeJson(credentialPath(server), { tokens: { access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 3600 } });
}

test('missing review and explicit deferral never force another assistant turn', async t => {
  const { root, cli, hook } = fixture(t); await cli(['init', '--local']);
  let prompt = await hook('prompt');
  assert.deepEqual(await hook('stop'), {});
  assert.equal(readJson(join(root, '.mindmux/cli/last-codex-stop.json')).status, 'review-missed');
  prompt = await hook('prompt', { turn_id: 'deferred-turn' });
  const token = prompt.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  const result = await cli(['brain', 'review', '--review-token', token, '--outcome', 'deferred', '--reason', 'Brain unavailable']);
  assert.equal(result.reviewed, false);
  assert.equal(result.deferred, true);
  assert.deepEqual(await hook('stop', { turn_id: 'deferred-turn' }), {});
  assert.equal(readJson(join(root, '.mindmux/cli/last-codex-stop.json')).status, 'review-deferred');
});

test('deferred work can be retried before Stop without claiming an unverified save', async t => {
  const { cli, hook, root } = fixture(t); await cli(['init', '--local']);
  const prompt = await hook('prompt');
  const token = prompt.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  await cli(['brain', 'review', '--review-token', token, '--outcome', 'deferred', '--reason', 'Temporary failure']);
  await cli(['brain', 'create', '--id', 'fixture-rule', '--title', 'Fixture rule', '--category', 'decision', '--review-token', token], 'A confirmed fixture rule.');
  assert.equal((await cli(['brain', 'review', '--review-token', token, '--outcome', 'saved', '--reason', 'Retry verified'])).reviewed, true);
  assert.deepEqual(await hook('stop'), {});
  assert.equal(readJson(join(root, '.mindmux/cli/last-codex-stop.json')).status, 'review-completed');
});

test('slow successful RPCs preserve the review contract on budget exhaustion and never block Stop', { timeout: 20000 }, async t => {
  const { root, hook } = fixture(t), cloud = await agentCloud();
  const pending = new Set();
  const proxy = createServer(async (req, res) => {
    try {
      let body = ''; for await (const part of req) body += part;
      if (body && !JSON.parse(body).method.startsWith('notifications/')) await new Promise(resolve => {
        const timer = setTimeout(() => { pending.delete(timer); resolve(); }, 2100); pending.add(timer);
      });
      if (res.destroyed) return;
      const reply = await fetch(cloud.serverUrl, { method: req.method, headers: { accept: req.headers.accept || 'application/json', 'content-type': 'application/json', authorization: req.headers.authorization || '' }, ...(body ? { body } : {}) });
      if (res.destroyed) return;
      res.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch { if (!res.destroyed) { if (!res.headersSent) res.writeHead(500); res.end('{}'); } }
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const timer of pending) clearTimeout(timer); proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); await cloud.close(); });
  const server = 'http://127.0.0.1:' + proxy.address().port + '/mcp'; bind(root, server);
  const started = Date.now(), prompt = await hook('prompt');
  assert.ok(Date.now() - started < 9000);
  assert.match(prompt.hookSpecificOutput.additionalContext, /--review-token/);
  assert.match(prompt.hookSpecificOutput.additionalContext, /recall failed/);
  assert.equal(existsSync(credentialPath(server) + '.lock'), false);
  assert.deepEqual(await hook('stop'), {});
});

test('a valid-token hook succeeds while legacy authentication owns the credential lock', { timeout: 15000 }, async t => {
  const { root, hook } = fixture(t), cloud = await agentCloud(); t.after(() => cloud.close()); bind(root, cloud.serverUrl);
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const holder = withAuthLock(cloud.serverUrl, async () => { entered(); await wait; });
  await ready;
  try {
    const started = Date.now(), prompt = await hook('prompt');
    assert.ok(Date.now() - started < 3000, 'background recall should yield promptly to active Cloud work');
    assert.match(prompt.hookSpecificOutput.additionalContext, /--review-token/);
    assert.equal(readJson(join(root, '.mindmux/cli/last-codex-prompt.json')).status, 'emitted');
    assert.doesNotMatch(prompt.hookSpecificOutput.additionalContext, /MindMux recall failed/);
    assert.deepEqual(await hook('stop'), {});
  } finally { release(); await holder; }
});

test('SIGKILL auth owners are recovered without touching live or unowned legacy locks', { timeout: 10000 }, async t => {
  fixture(t);
  const server = 'http://127.0.0.1:1/mcp', moduleUrl = new URL('../src/cloud.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { withAuthLock } from ${JSON.stringify(moduleUrl)}; await withAuthLock(${JSON.stringify(server)}, async () => { process.send('locked'); setInterval(() => {}, 1000); await new Promise(() => {}); });`], { env: process.env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL')); await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('Lock owner exited before acquiring the lock'); })]);
  assert.ok(readdirSync(credentialPath(server) + '.lock').some(name => name.endsWith('.owner')));
  await assert.rejects(withAuthLock(server, async () => {}, { waitMs: 100 }), /busy/i);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  let entered = false; await withAuthLock(server, async () => { entered = true; }); assert.equal(entered, true);
  const lock = credentialPath(server) + '.lock'; mkdirSync(lock);
  await assert.rejects(withAuthLock(server, async () => {}, { waitMs: 100 }), /busy/i);
  assert.equal(existsSync(lock), true);
});

test('a crashed review owner is recovered by the next real hook invocation', { timeout: 10000 }, async t => {
  const { root, cli, hook } = fixture(t); await cli(['init', '--local']);
  const prompt = await hook('prompt');
  const token = prompt.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  const reviewUrl = new URL('../src/review.mjs', import.meta.url).href;
  const storageUrl = new URL('../src/storage.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { reviewedWrite } from ${JSON.stringify(reviewUrl)};
    import { binding } from ${JSON.stringify(storageUrl)};
    const root = ${JSON.stringify(root)};
    await reviewedWrite(root, ${JSON.stringify(token)}, { target: binding(root) }, { kind: 'page', id: 'fixture-rule' }, async () => {
      process.send('locked'); setInterval(() => {}, 1000); await new Promise(() => {});
    });
  `], { env: process.env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL')); await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('Lock owner exited before acquiring the lock'); })]);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  assert.match((await hook('prompt')).hookSpecificOutput.additionalContext, new RegExp(token));
  assert.deepEqual(await hook('stop'), {});
  assert.equal(readdirSync(join(root, '.mindmux/cli/reviews')).some(name => name.endsWith('.lock')), false);
});
