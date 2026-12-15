import { skillStatus } from './skill-install.mjs';
import { inspectRuntime } from './runtime.mjs';
import { pendingDelegations } from './review.mjs';
import { automation } from './automation.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { binding, preferences, readJson } from './storage.mjs';
import { credentialPath } from './cloud.mjs';
import { withBrain } from './brain.mjs';
import { inspectMcp } from './host-config.mjs';
import { inspectIntegrations } from './integrations.mjs';
import { targetKey } from './hooks.mjs';

const FAILURE_STATUSES = new Set(['error', 'timeout', 'review-failed', 'recovery-exhausted', 'review-expired', 'review-missed', 'review-deferred']);
const CLOUD_OPERATIONS = new Set(['index', 'reindex', 'list', 'search', 'read', 'roots', 'read-root', 'recall', 'create', 'update', 'append', 'archive', 'update-root']);
function authenticationIssue(item) {
  return ['AUTH_BUSY', 'AUTH_REQUIRED', 'AUTH_REFRESH_FAILED', 'AUTH_SESSION_CHANGED'].includes(item.code)
    // Older Claude/Cursor hook receipts did not retain the error code.
    || (!item.code && /^(?:CLI authentication is busy\.|Cloud login required\.|Cloud credential refresh is temporarily unavailable\.|CLI login changed while this request was running\.)/.test(item.error || ''));
}
function cloudSuccess(item) {
  if (item.partial) return false;
  if (['session-start', 'prompt'].includes(item.event) && ['emitted', 'retrieved'].includes(item.status)) return true;
  if (item.event !== 'tool-call' || item.status !== 'success') return false;
  // Review/delegation/status calls only touch local metadata. They say nothing
  // about Cloud access, even though they are successful MCP tool calls.
  return item.tool === 'mindmux_brain' ? CLOUD_OPERATIONS.has(item.operation) : Boolean(item.tool);
}
function receiptIssues(report) {
  return report.receipts.filter(item => FAILURE_STATUSES.has(item.status)).map(item => {
    const authentication = authenticationIssue(item);
    let recovery;
    if (authentication && report.binding.kind === 'cloud') {
      const newer = time => Number.isFinite(Date.parse(time)) && Date.parse(time) > Date.parse(item.time);
      const recovered = report.receipts.find(candidate => item.agent && candidate.agent === item.agent && newer(candidate.time) && cloudSuccess(candidate));
      if (recovered) recovery = { kind: 'agent-cloud-access', agent: recovered.agent, event: recovered.event, time: recovered.time };
      else if (report.live?.accessible && newer(report.live.checkedAt)) recovery = { kind: 'cloud-access-check', time: report.live.checkedAt };
    }
    return { ...item, authentication, state: recovery ? 'recovered' : 'recorded', ...(recovery ? { recovery } : {}) };
  });
}

export async function status(root, flags = {}, dependencies = {}) {
  const target = binding(root);
  const runtime = join(root, '.mindmux/cli');
  const manifest = readJson(join(runtime, 'setup.json'), {});
  const key = targetKey(root);
  const receipts = existsSync(runtime) ? readdirSync(runtime)
    .filter(name => /^last-.*\.json$/.test(name))
    .map(name => readJson(join(runtime, name), {}))
    .filter(item => item.targetKey === key && (!manifest.updatedAt || item.time >= manifest.updatedAt))
    .sort((a, b) => b.time.localeCompare(a.time)) : [];
  const report = { skills: skillStatus(root), runtime: inspectRuntime(), project: root, binding: target, automation: automation(root),
    workspace: target.kind === 'cloud' ? preferences(root).cloudBrain?.workspaceName : undefined,
    credentialsPresent: target.kind === 'cloud' ? Boolean(readJson(credentialPath(target.server), {}).tokens) : undefined,
    maintenance: pendingDelegations(root), mcp: inspectMcp(root), integrations: inspectIntegrations(root), receipts,
    adoption: 'Model use of recalled knowledge cannot be inferred from configuration or tool calls.' };
  if (flags.online && target.kind !== 'unbound') {
    try {
      report.live = await (dependencies.withBrain || withBrain)(root, async brain => ({ accessible: true, activePages: (await brain.list()).length }));
      report.live.checkedAt = new Date().toISOString();
    } catch (error) { report.live = { accessible: false, error: error.message }; }
    const configured = report.mcp.filter(item => item.configured).map(item => item.agent);
    if (report.live.accessible && configured.length) {
      const { probeHostLaunchers } = await import('./mcp-server.mjs');
      const probes = await probeHostLaunchers(root, configured, dependencies.probe);
      const failure = probes.find(item => !item.connected || !item.recall);
      const { agents, ...first } = probes[0];
      report.mcpProbe = failure ? { connected: false, error: failure.error || 'Recall verification failed.' } : first;
      if (probes.length > 1) report.mcpProbes = probes;
    }
  }
  report.receiptIssues = receiptIssues(report);
  return report;
}

export function formatStatus(report) {
  const names = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', antigravity: 'Antigravity CLI' };
  const lines = ['MindMux status', '', `Brain: ${report.binding.kind === 'cloud' ? report.binding.name || report.binding.brainId : report.binding.kind === 'local' ? report.binding.directory : 'Not selected'}`];
  if (report.runtime?.installed) lines.push(`Integration runtime: ${report.runtime.version || 'unknown'} (${report.runtime.ready ? 'ready' : 'needs repair'}); management CLI: ${report.runtime.managementVersion}`);
  lines.push(`Automatic memory: ${report.automation?.paused ? 'Paused; run mmx resume to restore automatic hooks' : 'Enabled'}`);
  if (report.binding.kind === 'cloud') {
    lines.push(`Workspace: ${report.workspace || 'Not recorded (choose it with mmx switch)'}`);
    lines.push(`Login: ${report.credentialsPresent ? 'Saved credentials (not proof of a valid session)' : 'Not signed in; run mmx login'}`);
  }
  if (!report.mcp.length) lines.push('Agents: Not configured; run mmx setup');
  for (const item of report.mcp) {
    const rules = report.integrations.find(i => i.agent === item.agent);
    const ready = item.mode ? item.guidanceReady : !rules?.hookConflicts?.length && rules?.guidanceReady && rules?.hookCommandsPresent && rules?.executablePresent;
    lines.push(`${names[item.agent] || item.agent}: ${item.configured && item.executablePresent && ready ? 'Configured' : 'Configuration needs attention; run mmx doctor'}`);
  }
  lines.push(`Connection check: ${report.live ? report.live.accessible ? 'Brain reachable' + (report.mcpProbe?.recall ? '; MCP launch and recall passed' : '') : `Failed: ${report.live.error}` : 'Not run; use mmx status --online'}`);
  if (report.mcpProbe?.connected === false) lines.push(`MCP check: Failed: ${report.mcpProbe.error}`);
  if (report.integrations.some(item => item.agent === 'codex')) lines.push('Codex hooks require project trust and review in /hooks. Configuration does not prove execution.');
  if (report.maintenance?.length) {
    const counts = new Map();
    for (const item of report.maintenance) counts.set(item.status, (counts.get(item.status) || 0) + 1);
    lines.push(`Delegated memory: ${[...counts].map(([state, count]) => `${count} ${state}`).join(', ')} (active and up to 5 recent finished tasks; pending is not saved knowledge)`);
  }
  const call = report.receipts.find(item => item.event === 'tool-call' && item.status === 'success');
  const hook = report.receipts.find(item => item.status === 'emitted');
  lines.push(`MCP activity: ${call ? `${call.client} called ${call.tool} at ${call.time}` : 'No tool calls observed for the current setup'}`);
  lines.push(`Hook context: ${hook ? `Delivered to ${hook.agent} at ${hook.time}` : 'No delivery observed for the current setup'}`);
  const review = report.receipts.find(item => item.agent === 'codex' && ['stop', 'review', 'interrupt'].includes(item.event));
  if (review) lines.push(`Codex memory review: ${review.status}${review.outcome ? ` (${review.outcome})` : ''} at ${review.time}`);
  const failure = (report.receiptIssues || receiptIssues(report)).find(item => item.state !== 'recovered');
  if (failure) {
    lines.push(`Recent issue: ${failure.agent || failure.client || 'unknown client'} at ${failure.time || 'unknown time'}: ${failure.error || failure.status}`);
    if (failure.authentication) lines.push('Recorded failure; current authentication state has not been checked successfully since it occurred. Run mmx status --online to check Cloud access.');
  }
  lines.push('', report.adoption);
  if (report.binding.kind === 'unbound') lines.push('Run mmx setup to get started.');
  if (report.runtime?.installed && report.runtime.version !== report.runtime.managementVersion)
    lines.push('Run mmx update --refresh-integrations with the latest management CLI to synchronize versions.');
  for (const item of report.skills || []) if (item.state !== 'absent') lines.push('Skill ' + item.agent + ' (' + item.scope + '): ' + item.state);
  return lines.join('\n');
}
