import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { credentialPath } from '../src/cloud.mjs';
import { readJson, writeJson } from '../src/storage.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-hook-lifetime-')));
  const home = join(root, 'home');
  const previous = process.env.MINDMUX_HOME;
  process.env.MINDMUX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.MINDMUX_HOME;
    else process.env.MINDMUX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// Capture the entire pipe and the actual child exit separately. Receiving valid
// JSON is insufficient if the host is still waiting on the command.
async function invoke(root, event, preload = []) {
  const start = performance.now();
  const child = spawn(process.execPath, [...preload, bin, '--project', root, 'hook', event, '--agent', 'codex'],
    { cwd: root, timeout: 13000, killSignal: 'SIGKILL' });
  let stdout = '', stderr = '', outputMs, exitMs;
  child.stdout.setEncoding('utf8').on('data', chunk => { outputMs ??= performance.now() - start; stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.once('exit', () => { exitMs = performance.now() - start; });
  child.stdin.end(JSON.stringify({ cwd: root, session_id: event, turn_id: 'turn', prompt: 'hello' }));
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, stderr);
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout);
  assert.ok(exitMs < 9500, event + ' emitted at ' + outputMs + ' ms but exited at ' + exitMs + ' ms');
  return result.hookSpecificOutput;
}

function bind(root, url) {
  writeJson(join(root, '.mindmux/preferences.json'), { cloudBrain: { enabled: true, brainId: 'test-brain' }, mindmuxCli: { server: url } });
  writeJson(credentialPath(url), { tokens: { access_token: 'fixture', token_type: 'Bearer' } });
}

for (const event of ['session-start', 'prompt']) {
  test('Codex ' + event + ' exits after one fallback despite an unfinished TLS handshake', { timeout: 16000 }, async t => {
    const root = fixture(t);
    // Accept the real HTTPS ClientHello but never complete the handshake.
    // Do not close the connection from the test until the child has exited.
    const sockets = new Set();
    let clientHello = false;
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('data', data => { clientHello ||= data[0] === 22; });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    const url = 'https://127.0.0.1:' + server.address().port + '/mcp';
    bind(root, url);
    const result = await invoke(root, event);
    assert.ok(clientHello);
    assert.equal(result.hookEventName, event === 'prompt' ? 'UserPromptSubmit' : 'SessionStart');
    assert.match(result.additionalContext, /MindMux recall failed/);
    if (event === 'prompt') assert.match(result.additionalContext, /--review-token [a-f0-9]{64}/);
    assert.match(readJson(join(root, '.mindmux/cli/last-codex-' + event + '.json')).status, /^(timeout|error)$/);
  });
}

test('the watchdog flushes exactly one scoped fallback when MCP cleanup hangs', { timeout: 16000 }, async t => {
  const root = fixture(t);
  bind(root, 'https://127.0.0.1:1/mcp');
  const preload = join(root, 'stall.mjs');
  // Simulate a teardown that ignores cancellation and a pipe that cannot
  // accept the whole document synchronously. Exiting on write() loses its tail.
  writeFileSync(preload, `
    import { Client } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))};
    Client.prototype.connect = async () => { throw new Error('fixture'); };
    Client.prototype.close = () => new Promise(() => {});
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, callback) => {
      write(chunk.slice(0, 10));
      setTimeout(() => write(chunk.slice(10), callback), 100);
      return false;
    };
  `);
  const result = await invoke(root, 'prompt', ['--import', pathToFileURL(preload).href]);
  assert.match(result.additionalContext, /MindMux recall failed/);
  assert.match(result.additionalContext, /--review-token [a-f0-9]{64}/);
  assert.equal(readJson(join(root, '.mindmux/cli/last-codex-prompt.json')).status, 'timeout');
});
