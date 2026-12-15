import { maintainSkill, repairable } from './skill-install.mjs';
import { inspectCodexHooks } from './codex-hooks.mjs';
import { inspectHookAvailability } from './hook-availability.mjs';
import { AGENTS, requireHookOwnership } from './integrations.mjs';
import { status } from './status.mjs';
import { planRepair, applyRepair, legacyWarnings } from './setup.mjs';
import { createSetupPrompts } from './prompts.mjs';

export async function diagnose(root, flags = {}, dependencies = {}) {
  let report;
  try { report = await status(root, flags, dependencies); }
  catch (error) {
    return { project: root, healthy: false, checks: [{ state: 'error', message: error.message,
      next: 'Repair the invalid configuration manually, then run mmx doctor again.' }],
    repair: { available: false, reason: 'Invalid or unsafe configuration cannot be repaired automatically.' } };
  }
  const checks = [];
  if (report.integrations.length || report.mcp.length) {
    const migrated = report.integrations.every(item => item.runtimeManaged) && report.mcp.every(item => item.runtimeManaged);
    if (!migrated) checks.push({ state: 'error', message: 'Legacy integrations still depend on the package manager installation.', next: 'Run mmx update --refresh-integrations to migrate recorded projects to the independent runtime, then restart your agents and review hook trust.' });
    else if (!report.runtime.ready) checks.push({ state: 'error', message: 'Independent integration runtime needs repair.', next: 'Run mmx update --refresh-integrations, then restart your agents.' });
    else {
      checks.push({ state: 'ok', message: `Independent integration runtime ${report.runtime.version} is ready (management CLI ${report.runtime.managementVersion}).` });
      if (report.runtime.version !== report.runtime.managementVersion) checks.push({ state: 'warning', message: 'Management CLI and integration runtime versions differ.', next: 'Run mmx update --refresh-integrations to synchronize. An older management CLI will preserve a healthy newer runtime; upgrade the management CLI first in that case.' });
    }
  }

  for (const agent of AGENTS) {
    try { requireHookOwnership(root, agent); }
    catch (error) { checks.push({ state: 'error', message: error.message }); }
  }
  if (report.integrations.some(item => item.agent === 'claude-code')) {
    const capability = inspectHookAvailability(root, 'claude-code');
    checks.push({ state: capability.enabled === false ? 'error' : 'warning', message: capability.message });
  }
  const check = (ok, message, next) => checks.push({ state: ok ? 'ok' : 'error', message, ...(ok ? {} : { next }) });
  check(report.binding.kind !== 'unbound', report.binding.kind === 'unbound' ? 'No Brain selected.' : 'Project Brain is selected.', 'Run mmx setup to choose a Brain.');
  if (report.binding.kind === 'cloud') check(report.credentialsPresent, report.credentialsPresent ? 'CLI credentials are saved; use --online to validate access.' : 'CLI credentials are missing.', 'Run mmx login, then mmx doctor --online.');
  if (report.mcp.length) checks.push({ state: 'ok', message: 'Setup-managed agents found.' });
  else checks.push({ state: 'warning', message: 'No setup-managed agents found.', next: 'Run mmx setup to configure agents, or keep using your existing connect-only integration.' });
  for (const item of report.mcp) {
    check(item.configured && item.executablePresent, `${item.agent}: MCP configuration and launcher ${item.configured && item.executablePresent ? 'are present' : 'need attention'}.`, 'Run mmx doctor --fix to review a repair plan.');
    if (item.mode) {
      check(item.guidanceReady, `${item.agent}: ${item.mode} configuration ${item.guidanceReady ? 'is present' : 'needs attention'}.`, 'Run mmx doctor --fix to review a repair plan.');
      if (item.configured && item.guidanceReady) {
        const activity = report.receipts.find(receipt => receipt.agent === item.agent && ['success', 'emitted'].includes(receipt.status));
        checks.push({ state: 'ok', message: activity
          ? `${item.agent}: ${activity.event === 'tool-call' ? 'MCP tool call' : 'context delivery'} observed at ${activity.time}.`
          : `${item.agent}: client activity has not been observed. Open the project in the client to verify loading.` });
      }
    } else if (!report.integrations.some(i => i.agent === item.agent)) checks.push({ state: 'error', message: `${item.agent}: managed hooks are missing.`, next: 'Run mmx doctor --fix to restore the integration.' });
  }
  for (const integration of report.integrations) {
    check(!integration?.hookConflicts?.length && integration?.guidanceReady && integration?.hookCommandsPresent && integration?.executablePresent,
      `${integration.agent}: hook configuration ${!integration?.hookConflicts?.length && integration?.guidanceReady && integration?.hookCommandsPresent && integration?.executablePresent ? 'is present' : 'needs attention'}.`,
      'Run mmx doctor --fix to restore managed hooks.');
  }
  if (report.mcp.some(item => item.agent === 'codex') || report.integrations.some(item => item.agent === 'codex')) {
    report.codexHooks = (dependencies.codexHooks || inspectCodexHooks)();
    if (report.codexHooks.supported === null) checks.push({ state: 'warning', message: report.codexHooks.message });
    else check(report.codexHooks.supported && report.codexHooks.enabled, report.codexHooks.message, 'Install a compatible Codex with hooks enabled, then review the project and /hooks trust prompts.');
  }
  if (report.live) check(report.live.accessible, report.live.accessible ? 'Brain access check passed.' : `Brain access failed: ${report.live.error}`, 'Check your network, login and Brain permissions; rerun mmx doctor --online.');
  for (const probe of report.mcpProbes || (report.mcpProbe ? [report.mcpProbe] : [])) {
    const prefix = probe.agents ? `${probe.agents.join(', ')}: ` : '';
    const passed = probe.connected && probe.recall;
    check(passed, prefix + (passed ? 'MCP launch and recall check passed.' : `MCP check failed: ${probe.error || 'recall verification failed'}`), 'Run mmx doctor --fix to review the managed configuration.');
  }
  const review = report.receipts.find(item => item.agent === 'codex' && ['stop', 'review', 'interrupt'].includes(item.event));
  if (review && ['review-failed', 'recovery-exhausted', 'review-expired', 'review-unavailable', 'review-missed', 'review-deferred'].includes(review.status)) {
    checks.push({ state: 'warning', message: `Codex memory review: ${review.status}.${review.error ? ` ${review.error}` : ''}`,
      next: 'Inspect mmx status --json. Retry failed Brain operations; use current Codex hooks with session and turn identifiers. Never assume memory was saved.' });
  }
  for (const item of report.receipts.filter(item => ['session-start', 'prompt'].includes(item.event) && ['error', 'timeout'].includes(item.status))) {
    checks.push({ state: 'warning', message: `${item.agent} recall: ${item.status}. The main task was allowed to continue.`,
      next: 'Run mmx doctor --support for a local redacted report. Use --online separately to check current connectivity.' });
  }
  if (report.binding.kind === 'cloud') {
    const { credentialPath } = await import('./cloud.mjs');
    const { inspectProcessLock } = await import('./support-report.mjs');
    const lock = inspectProcessLock(credentialPath(report.binding.server) + '.lock');
    if (lock.state !== 'absent') checks.push({ state: 'warning', message: `CLI authentication lock: ${lock.state}.`,
      next: lock.state === 'dead' ? 'The next CLI Cloud operation will reclaim the dead owner lock.' : 'Finish active CLI operations. Unowned legacy locks require inspection; never delete a live lock.' });
  }
  {
    const { homeDir } = await import('./storage.mjs');
    const { join } = await import('node:path');
    const { inspectProcessLock } = await import('./support-report.mjs');
    const gate = inspectProcessLock(join(homeDir(), 'auth-reset.lock'));
    if (gate.state !== 'absent') checks.push({ state: 'warning', message: `CLI authentication reset gate: ${gate.state}.`,
      next: 'Finish active cleanup. Dead owners are recovered on the next operation; unowned locks require inspection.' });
  }
  const warnings = [...legacyWarnings(root), ...report.integrations.filter(i => i.existingBrainMdHook).map(i => `${i.agent}: an existing brain.md hook may deliver duplicate context.`)];
  for (const message of warnings) checks.push({ state: 'warning', message, next: 'Review the existing integration before migrating it with mmx setup --migrate.' });
  let repair;
  try { repair = { available: true, ...planRepair(root) }; }
  catch (error) {
    repair = { available: false, reason: error.message };
    // A setup-managed project failing preflight is unhealthy, even if its files exist.
    // Connect-only installations have no repair plan and remain supported.
    if (report.mcp.length) checks.push({ state: 'error', message: `Configuration preflight failed: ${error.message}`,
      next: 'Resolve the configuration conflict, then run mmx doctor again.' });
  }
  const fixes = report.skills.filter(repairable).map(({ preferences, ...item }) => item);
  if (fixes.length) {
    const skillOnly = !repair.available || !checks.some(item => item.state === 'error');
    if (skillOnly) repair = { available: true, skillOnly, actions: [], files: [], note: 'Only repair recorded Skills. Restart affected agents.' };
    repair.skills = fixes;
    repair.files.push(...fixes.map(item => item.path));
    repair.actions.push('Restore missing or outdated managed Skill files.');
  }
  for (const item of report.skills.filter(item => item.state !== 'absent')) {
    const state = repairable(item) ? 'error' : ['current', 'external'].includes(item.state) ? 'ok' : 'warning';
    checks.push({ state, message: item.agent + ' ' + item.scope + ' Skill: ' + item.state,
      ...(state === 'ok' ? {} : { next: 'Inspect mmx skill status --json. User edits are preserved.' }) });
  }
  return { ...report, node: process.version, checks, warnings, repair, healthy: !checks.some(item => item.state === 'error') };
}

export function formatDoctor(report) {
  const icons = { ok: '✓', warning: '!', error: '✗' };
  const lines = ['MindMux doctor', ''];
  for (const item of report.checks) {
    lines.push(`${icons[item.state]} ${item.message}`);
    if (item.next) lines.push(`  ${item.next}`);
  }
  if (!report.live) lines.push('', 'Use mmx doctor --online to check live Brain access and MCP recall.');
  if (report.integrations?.some(item => item.agent === 'codex')) lines.push('Codex hook trust is managed by Codex. Review /hooks; configuration does not prove trust or execution.');
  if (!report.healthy && !report.repair.available) lines.push('', `Automatic repair unavailable: ${report.repair.reason}`);
  lines.push('', 'Configuration and self-checks do not prove that an agent used recalled knowledge.');
  return lines.join('\n');
}

export function formatRepair(plan) {
  return ['Repair plan', ...plan.actions.map(action => `• ${action}`), '', 'Files that may change:', ...plan.files.map(file => `  ${file}`), '', plan.note].join('\n');
}

export async function doctor(root, flags = {}, dependencies = {}) {
  const inspect = dependencies.diagnose || diagnose;
  const report = await inspect(root, flags, dependencies);
  if (!flags.fix) return report;
  if (!report.repair.available) return { ...report, repairResult: { applied: false, reason: report.repair.reason } };
  if (report.healthy) return { ...report, repairResult: { applied: false, reason: 'No configuration issues found. No changes were made.' } };
  const interactive = Boolean(dependencies.prompts || (process.stdin.isTTY && process.stderr.isTTY));
  if (!flags.yes) {
    if (!interactive) return { ...report, repairResult: { applied: false, reason: 'Review the plan with mmx doctor --json, then use --fix --yes in a non-interactive terminal.' } };
    process.stderr.write(`Issues found:\n${report.checks.filter(item => item.state === 'error').map(item => `• ${item.message}`).join('\n')}\n\n${formatRepair(report.repair)}\n`);
    try {
      if (!await (dependencies.prompts || createSetupPrompts()).confirm('Apply this repair plan?')) return { ...report, repairResult: { applied: false, cancelled: true } };
    } catch (error) {
      if (error.name !== 'ExitPromptError') throw error;
      return { ...report, repairResult: { applied: false, cancelled: true } };
    }
  } else if (!flags.json) process.stderr.write(`${formatRepair(report.repair)}\n`);
  try {
    const result = report.repair.skillOnly ? {} : await (dependencies.applyRepair || applyRepair)(root, report.repair, flags, dependencies);
    for (const item of report.repair.skills || []) maintainSkill(item, 'update');
    const verified = await inspect(root, flags, dependencies);
    return { ...verified, repairResult: { applied: true, backup: result.backup, next: 'Restart the configured agents in this project.' } };
  } catch (error) { return { ...report, healthy: false, repairResult: { applied: false, error: error.message } }; }
}
