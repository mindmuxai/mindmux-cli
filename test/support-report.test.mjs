import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergePreferences, writeJson } from '../src/storage.mjs';
import { credentialPath } from '../src/cloud.mjs';
const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));

test('support report is offline, read-only and excludes identity, paths, arbitrary errors and tokens', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-support-')), root = join(dir, 'private-project'); mkdirSync(root);
  const old = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = join(dir, 'home');
  t.after(() => { if (old === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = old; rmSync(dir, { recursive: true, force: true }); });
  const secret = 'PRIVATE_SENTINEL', server = 'https://private.example.invalid/mcp';
  mergePreferences(root, { cloudBrain: { enabled: true, brainId: secret, name: secret }, mindmuxCli: { server } });
  writeJson(credentialPath(server), { tokens: { access_token: secret, refresh_token: secret } });
  const lock = credentialPath(server) + '.lock'; mkdirSync(lock);
  writeJson(join(root, '.mindmux/cli/last-codex-prompt.json'), { time: '2026-01-01T00:00:00.000Z', agent: 'codex', event: 'prompt', status: 'error', code: 'AUTH_BUSY', error: secret, targetKey: secret, reviewToken: secret, command: secret, pageIds: [secret] });
  const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [bin, '--project', root, 'doctor', '--support', ...args], { env: process.env, encoding: 'utf8' }));
  const result = invoke();
  assert.equal(result.configurationReadable, true);
  assert.deepEqual(result.locks.map(lock => lock.state), ['unowned']);
  assert.deepEqual(result.receipts, [{ agent: 'codex', event: 'prompt', status: 'error', time: '2026-01-01T00:00:00.000Z', code: 'AUTH_BUSY' }]);
  for (const code of ['AUTH_REFRESH_FAILED', 'AUTH_SESSION_CHANGED']) {
    writeJson(join(root, '.mindmux/cli/last-codex-prompt.json'), { agent: 'codex', event: 'prompt', status: 'error', code, error: secret });
    const updated = invoke();
    assert.equal(updated.receipts[0].code, code);
    assert.equal(JSON.stringify(updated).includes(secret), false);
  }
  for (const privateValue of [secret, root, dir, server, 'private.example.invalid']) assert.equal(JSON.stringify(result).includes(privateValue), false);
  assert.equal(existsSync(lock), true, 'diagnostics must not acquire or remove locks');
  assert.throws(() => invoke('--online'), /local and read-only/);
});

test('support report distinguishes an auth reset gate without trying to acquire it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-reset-support-')), root = join(dir, 'project'); mkdirSync(root);
  const previous = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = join(dir, 'home');
  mkdirSync(join(process.env.MINDMUX_HOME, 'auth-reset.lock'), { recursive: true });
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; rmSync(dir, { recursive: true, force: true }); });
  const report = JSON.parse(execFileSync(process.execPath, [bin, '--project', root, 'doctor', '--support'], { env: process.env, encoding: 'utf8' }));
  assert.deepEqual(report.locks.map(item => ({ kind: item.kind, state: item.state })), [{ kind: 'auth-reset', state: 'unowned' }]);
  assert.equal(existsSync(join(process.env.MINDMUX_HOME, 'auth-reset.lock')), true);
});
