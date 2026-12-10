import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { status, formatStatus } from '../src/status.mjs';
import { mergePreferences, writeJson } from '../src/storage.mjs';
import { targetKey } from '../src/target-key.mjs';

const before = '2026-12-08T09:00:00.000Z', after = '2026-12-09T09:00:00.000Z';
const failure = (extra = {}) => ({ agent: 'codex', event: 'session-start', status: 'error', code: 'AUTH_BUSY', error: 'CLI authentication is busy.', time: before, ...extra });
const success = (extra = {}) => ({ agent: 'codex', event: 'prompt', status: 'emitted', time: after, ...extra });
const report = receipts => ({ binding: { kind: 'cloud' }, mcp: [], integrations: [], receipts, adoption: '' });

test('a newer successful recall removes a recovered authentication warning, preserving the raw receipt', () => {
  const value = report([success(), failure()]);
  assert.doesNotMatch(formatStatus(value), /Recent issue:/);
  assert.equal(value.receipts.length, 2);
});

test('successful local review metadata does not prove Cloud authentication recovery', () => {
  for (const receipt of [
    success({ event: 'stop', status: 'review-completed', outcome: 'no-changes' }),
    success({ event: 'tool-call', status: 'success', tool: 'mindmux_brain', operation: 'review' }),
    success({ event: 'tool-call', status: 'success', tool: 'mindmux_brain', operation: 'status' }),
    success({ event: 'tool-call', status: 'success', tool: 'mindmux_brain', operation: 'delegate' }),
    success({ partial: true }),
    success({ event: 'pre-tool' }),
  ]) assert.match(formatStatus(report([receipt, failure()])), /Recent issue: codex at 2026-12-08T09:00:00.000Z.*CLI authentication is busy/);
});

test('recall from another agent or before the failure does not hide an authentication warning', () => {
  assert.match(formatStatus(report([success({ agent: 'claude-code' }), failure()])), /Recent issue: codex/);
  assert.match(formatStatus(report([failure(), success({ time: '2026-12-07T09:00:00.000Z' })])), /Recent issue: codex/);
  assert.match(formatStatus(report([success({ time: before }), failure()])), /Recent issue: codex/);
  assert.match(formatStatus(report([success({ agent: undefined, client: 'codex' }), failure()])), /Recent issue: codex/);
});

test('only successful Cloud checks after the recorded failure count as online recovery', () => {
  const value = report([failure()]);
  value.live = { accessible: true, checkedAt: '2026-12-07T09:00:00.000Z' };
  assert.match(formatStatus(value), /Recent issue:/);
  value.live.checkedAt = after;
  assert.doesNotMatch(formatStatus(value), /Recent issue:/);
  value.live.accessible = false;
  assert.match(formatStatus(value), /Recent issue:/);
  value.binding.kind = 'local'; value.live.accessible = true;
  assert.match(formatStatus(value), /Recent issue:/);
});

test('successful Cloud tool calls recover auth errors but do not hide unrelated failures', () => {
  const call = success({ event: 'tool-call', status: 'success', tool: 'mindmux_brain', operation: 'read' });
  assert.doesNotMatch(formatStatus(report([call, failure()])), /Recent issue:/);
  assert.match(formatStatus(report([call, failure({ code: 'COMMAND_FAILED', error: 'Hook configuration is invalid.' })])), /Hook configuration is invalid/);
  assert.match(formatStatus(report([success(), failure({ agent: 'claude-code' }), failure()])), /Recent issue: claude-code/);
});

test('legacy authentication messages without codes can be recovered without matching arbitrary prose', () => {
  assert.doesNotMatch(formatStatus(report([success(), failure({ code: undefined })])), /Recent issue:/);
  assert.match(formatStatus(report([success(), failure({ code: undefined, error: 'Failed to parse a document discussing CLI authentication is busy.' })])), /Recent issue:/);
});

test('new refresh and session-change diagnostics use the same evidence-based recovery rules', () => {
  for (const code of ['AUTH_REFRESH_FAILED', 'AUTH_SESSION_CHANGED']) {
    assert.doesNotMatch(formatStatus(report([success(), failure({ code })])), /Recent issue:/);
    assert.match(formatStatus(report([failure({ code })])), /Recorded failure;/);
  }
});

test('offline status labels stored issues as historical evidence, not an active lock check', () => {
  const text = formatStatus(report([failure()]));
  assert.match(text, /Recent issue: codex at 2026-12-08T09:00:00.000Z/);
  assert.match(text, /Recorded failure; current authentication state has not been checked/);
});

test('status JSON retains failed receipts and reports online authentication recovery separately from hooks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-status-recovery-')), root = join(dir, 'project'); mkdirSync(root);
  const old = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = join(dir, 'home');
  t.after(() => { if (old === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = old; rmSync(dir, { recursive: true, force: true }); });
  mergePreferences(root, { cloudBrain: { enabled: true, brainId: 'test-brain' }, mindmuxCli: { server: 'https://fixture.invalid/mcp' } });
  writeJson(join(root, '.mindmux/cli/last-codex-session-start.json'), { ...failure(), targetKey: targetKey(root) });
  const offline = await status(root);
  assert.equal(offline.receiptIssues[0].state, 'recorded');
  const online = await status(root, { online: true }, { withBrain: async (_root, run) => run({ list: async () => [] }) });
  assert.equal(online.receipts[0].code, 'AUTH_BUSY');
  assert.equal(online.receiptIssues[0].state, 'recovered');
  assert.equal(online.receiptIssues[0].recovery.kind, 'cloud-access-check');
  assert.doesNotMatch(formatStatus(online), /Recent issue:/);
  assert.match(formatStatus(online), /No delivery observed/);
  const failed = await status(root, { online: true }, { withBrain: async () => { throw new Error('Cloud unavailable.'); } });
  assert.equal(failed.receiptIssues[0].state, 'recorded');
  assert.match(formatStatus(failed), /Recent issue:/);
});
