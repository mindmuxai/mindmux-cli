import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION } from './version.mjs';
import { automation } from './automation.mjs';
import { binding, homeDir, readJson } from './storage.mjs';
import { credentialPath } from './cloud.mjs';
import { inspectIntegrations } from './integrations.mjs';
import { inspectMcp } from './host-config.mjs';
import { alive } from './process-lock.mjs';

const agents = new Set(['codex', 'claude-code', 'cursor', 'opencode', 'antigravity', 'native-subagent']);
const events = new Set(['session-start', 'prompt', 'stop', 'interrupt', 'review', 'pre-tool']);
const statuses = new Set(['emitted', 'retrieved', 'timeout', 'error', 'review-missed', 'review-delegated', 'review-deferred', 'review-unverified', 'review-registered', 'review-completed', 'review-failed', 'review-unavailable', 'review-expired', 'review-aborted', 'review-requested', 'recovery-exhausted']);
export function inspectProcessLock(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { state: 'unknown' };
    const names = readdirSync(path), owners = names.map(name => /^(\d+)-[a-f0-9-]+\.owner$/.exec(name));
    const state = !names.length ? 'unowned' : owners.some(owner => !owner) ? 'unknown' : owners.some(owner => alive(Number(owner[1]))) ? 'live' : 'dead';
    return { state, ageSeconds: Math.max(0, Math.floor((Date.now() - stat.mtimeMs) / 1000)) };
  } catch (error) { return { state: error.code === 'ENOENT' ? 'absent' : 'unknown' }; }
}

// Construct an allowlisted local report. Never emit configuration blobs, command
// strings, errors, prompts, tokens, paths, account/Brain IDs or remote addresses.
export function supportReport(root) {
  const report = { schemaVersion: 1, cliVersion: VERSION, nodeVersion: process.version, platform: process.platform, configurationReadable: true };
  try {
    const target = binding(root);
    report.bindingKind = target.kind;
    report.automaticMemoryPaused = automation(root).paused;
    if (target.kind === 'cloud') report.credentialsPresent = Boolean(readJson(credentialPath(target.server), {}).tokens);
    report.integrations = inspectIntegrations(root).filter(item => agents.has(item.agent)).map(item => ({ agent: item.agent, hooksConfigured: Boolean(item.hookCommandsPresent), launcherPresent: Boolean(item.executablePresent) }));
    report.integrations.push(...inspectMcp(root).filter(item => item.mode).map(item => ({ agent: item.agent, mode: item.mode, configured: Boolean(item.configured && item.guidanceReady), launcherPresent: Boolean(item.executablePresent) })));
  } catch { report.configurationReadable = false; }
  report.receipts = [];
  const runtime = join(root, '.mindmux/cli');
  try {
    for (const name of readdirSync(runtime).filter(name => /^last-(codex|claude-code|cursor|opencode)-(session-start|prompt|stop|interrupt|review|pre-tool)\.json$/.test(name))) {
      try {
        const item = readJson(join(runtime, name), {});
        if (!agents.has(item.agent) || !events.has(item.event) || !statuses.has(item.status)) continue;
        report.receipts.push({ agent: item.agent, event: item.event, status: item.status,
          ...(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.time) ? { time: item.time } : {}),
          ...(Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? { durationMs: item.durationMs } : {}),
          ...(Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? { bytes: item.bytes } : {}),
          ...(['AUTH_BUSY', 'AUTH_REQUIRED', 'AUTH_REFRESH_FAILED', 'AUTH_SESSION_CHANGED'].includes(item.code) ? { code: item.code } : {}) });
      } catch { report.configurationReadable = false; }
    }
  } catch (error) { if (error.code !== 'ENOENT') report.configurationReadable = false; }
  report.locks = [];
  const resetGate = inspectProcessLock(join(homeDir(), 'auth-reset.lock'));
  if (resetGate.state !== 'absent') report.locks.push({ kind: 'auth-reset', ...resetGate });
  for (const [kind, dir, pattern] of [['auth', join(homeDir(), 'auth'), /^[a-f0-9]{64}\.json\.lock$/], ['review', join(runtime, 'reviews'), /^[a-f0-9]{64}\.lock$/]]) {
    try {
      for (const name of readdirSync(dir).filter(name => pattern.test(name))) report.locks.push({ kind, ...inspectProcessLock(join(dir, name)) });
    } catch (error) { if (error.code !== 'ENOENT') report.configurationReadable = false; }
  }
  return report;
}
