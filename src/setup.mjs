import { planLegacyHookRemoval, applyLegacyHookRemoval } from './legacy-hook-migration.mjs';
import { acquireProjectLock } from './project-lock.mjs';
import { beginFileTransaction } from './file-transaction.mjs';
import { ensureRuntime } from './runtime.mjs';
import { CliError, errorResult } from './errors.mjs';
import { existsSync, readFileSync, mkdirSync, rmSync, statSync, chmodSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { binding, preferences, mergePreferences, readJson, writeJson, writeAtomic, removeFile, homeDir, DEFAULT_SERVER, serverUrl, ignoreRuntime } from './storage.mjs';
import { login, credentialPath, withCloud } from './cloud.mjs';
import { AGENTS, connect, integrationFiles, managedBlock, requireHookOwnership, discoverHookAgents } from './integrations.mjs';
import { localCommand } from './brain.mjs';
import { planHost, hostState, guardPath, mcpPath, requireModernOwnership } from './host-config.mjs';
import { probeHostLaunchers } from './mcp-server.mjs';
import { inspectHookAvailability, requireHooksAvailable } from './hook-availability.mjs';
import { inspectCodexHooks } from './codex-hooks.mjs';
import { createSetupPrompts } from './prompts.mjs';
import { startLoginSession, publicLoginState } from './login-session.mjs';
import { MODERN_AGENTS, modernPaths } from './modern-hosts.mjs';

const legacyAgents = ['claude-code', 'codex'];
const supported = [...legacyAgents, ...MODERN_AGENTS];
const managedAgents = [...AGENTS, ...MODERN_AGENTS];
const executable = { 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', antigravity: 'agy' };
const legacyHookPaths = (root, agent) => legacyAgents.includes(agent) ? [
  join(root, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.json'),
  join(root, agent === 'codex' ? '.codex/hooks/brain-session-start' : '.claude/hooks/brain-session-start'),
] : [];
const integrationPaths = (root, agent) => Object.values(MODERN_AGENTS.includes(agent) ? modernPaths(root, agent) : integrationFiles(root, agent));
const setupPath = root => join(root, '.mindmux/cli/setup.json');
export function suggestedProjectName(root, projects = []) {
  const base = (basename(root).replace(/[\x00-\x1f\x7f]/g, ' ').trim() || 'My Project').slice(0, 200);
  const names = new Set(projects.map(project => project.name.trim().toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`, candidate = base.slice(0, 200 - suffix.length).trimEnd() + suffix;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
}
function agentsFrom(value) {
  const agents = [...new Set((value || '').split(',').map(x => x.trim()).filter(Boolean))];
  if (agents.some(x => !supported.includes(x))) throw new Error(`setup supports --agent ${supported.join(',')}.`);
  return agents;
}
export function legacyWarnings(root) {
  const warnings = [];
  for (const agent of legacyAgents) {
    const file = join(root, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.json');
    if (existsSync(file) && readFileSync(file, 'utf8').includes('brain-session-start')) warnings.push(`${agent}: project brain.md hook detected; use setup --migrate to remove the recognized old hook.`);
  }
  for (const folder of ['.claude/skills', '.codex/skills', '.agents/skills']) {
    if (existsSync(join(homedir(), folder, 'brain-page'))) warnings.push(`Global brain.md skill detected in ~/${folder}; uninstall with the original brain.md installer if replacing it. Global integrations are not removed by project setup.`);
  }
  return warnings;
}
function pathsFor(root, agents) {
  return [...new Set([join(root, '.mindmux/preferences.json'), join(root, '.gitignore'), setupPath(root), join(root, '.mindmux/cli/integrations.json'),
    ...agents.flatMap(agent => [...integrationPaths(root, agent),
      ...(supported.includes(agent) ? [mcpPath(root, agent)] : []), ...legacyHookPaths(root, agent)])])];
}
function snapshot(root, paths) {
  return paths.map(path => {
    guardPath(root, path);
    return { path, content: existsSync(path) ? readFileSync(path, 'utf8') : null, mode: existsSync(path) ? statSync(path).mode & 0o777 : null };
  });
}
async function transaction(root, files, run) {
  for (const file of files) {
    guardPath(root, file.path);
    const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null;
    if (current !== file.content) throw new Error(`Configuration changed during preparation: ${file.path}. Retry without overwriting the external edit.`);
  }
  const backup = join(homeDir(), 'backups', createHash('sha256').update(root).digest('hex'), `${Date.now()}-${randomUUID()}.json`);
  writeJson(backup, { project: root, createdAt: new Date().toISOString(), files });
  const journal = beginFileTransaction(root, files, backup);
  const interrupted = () => {
    try { journal.rollback(); } catch (error) { console.error(`Interrupted setup rollback failed: ${error.message}. Backup: ${backup}`); }
  };
  process.prependOnceListener('exit', interrupted);
  try {
    const result = await journal.run(run);
    const completion = journal.commit();
    process.removeListener('exit', interrupted);
    return { ...result, backup, ...(completion.cleanupPending ? { cleanupPending: true, warnings: [...(result.warnings || []), 'Configuration committed; private journal cleanup is pending. Restore CLI home permissions and retry.'] } : {}) };
  }
  catch (error) {
    process.removeListener('exit', interrupted);
    try { journal.rollback(); } catch (rollback) { throw new Error(`${error.message}; rollback failed: ${rollback.message}. Backup: ${backup}`); }
    throw new Error(`${error.message} Project configuration restored. Backup: ${backup}`);
  }
}
function applyHostPlan(plan) {
  for (const file of [plan, plan?.extra].filter(Boolean)) {
    if (file.content === null) removeFile(file.path);
    else writeAtomic(file.path, file.content);
  }
}

function preflight(root, agents, manifest, migrate, remove = false, repair = false, hooksOnlyWithoutRecord = false) {
  return agents.map(agent => {
    if (MODERN_AGENTS.includes(agent)) return { agent, plan: planHost(root, agent, manifest.agents?.[agent], { migrate, remove, repair }) };
    const files = integrationFiles(root, agent);
    guardPath(root, files.rules);
    managedBlock(existsSync(files.rules) ? readFileSync(files.rules, 'utf8') : '', 'preflight');
    for (const path of [files.hooks, files.legacyHooks].filter(Boolean)) {
      guardPath(root, path);
      const settings = readJson(path, {});
      if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) throw new Error(`Invalid hooks: ${path}`);
      for (const hooks of Object.values(settings.hooks || {})) if (!Array.isArray(hooks)) throw new Error(`Invalid hook array: ${path}`);
    }
    requireHookOwnership(root, agent);
    if (!remove && agent === 'claude-code') requireHooksAvailable(inspectHookAvailability(root, agent));
    return { agent, plan: hooksOnlyWithoutRecord && !manifest.agents?.[agent] ? null : planHost(root, agent, manifest.agents?.[agent], { migrate, remove, repair }) };
  });
}
const fingerprint = files => createHash('sha256').update(JSON.stringify(files)).digest('hex');
export function planRepair(root) {
  const manifest = readJson(setupPath(root), {});
  const agents = Object.keys(manifest.agents || {});
  if (!agents.length) throw new Error('No setup-managed agents. Run mmx setup to configure this project.');
  if (agents.some(agent => !supported.includes(agent))) throw new Error('Unknown setup-managed agent. Inspect the setup manifest before repairing.');
  if (binding(root).kind === 'unbound') throw new Error('No Brain selected. Run mmx setup to choose one.');
  preflight(root, agents, manifest, false, false, true);
  const files = snapshot(root, pathsFor(root, agents));
  return { agents, files: files.map(file => file.path), fingerprint: fingerprint(files),
    actions: ['Refresh managed MCP launchers and restore missing managed entries.',
      'Refresh managed agent integrations and remove legacy MindMux instruction blocks; preserve user content.',
      'Back up project configuration and verify MCP launch and Brain recall.'],
    note: 'Brain binding and data are kept. Cloud validation may require browser login. Restart the selected agents after repair.' };
}
// Refresh only entries already owned by this CLI. No login, discovery or Brain writes.
export async function refreshIntegrations(root, { runtimePrepared = false } = {}) {
  const runtime = join(root, '.mindmux/cli'); guardPath(root, runtime);
  if (!existsSync(runtime)) return { refreshed: false, agents: [] };
  const cleanup = acquireProjectLock(root);
  const interrupt = () => process.exit(130), terminate = () => process.exit(143);
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  process.once('exit', cleanup);
  try {
    const manifest = readJson(setupPath(root), {});
    const integrations = readJson(join(runtime, 'integrations.json'), {});
    const setupAgents = Object.keys(manifest.agents || {});
    const agents = [...new Set([...setupAgents, ...Object.keys(integrations)])];
    if (!agents.length) return { refreshed: false, agents: [] };
    if (agents.some(agent => !managedAgents.includes(agent)) || setupAgents.some(agent => !supported.includes(agent))) throw new Error('Unknown managed agent. Inspect the installation before refreshing.');
    if (!runtimePrepared) ensureRuntime();
    const files = snapshot(root, pathsFor(root, agents));
    const plans = preflight(root, setupAgents, manifest, false, false, true);
    return await transaction(root, files, async () => {
      for (const agent of agents.filter(agent => AGENTS.includes(agent))) connect(root, agent, { runtimePrepared: true });
      for (const { agent, plan } of plans) {
        applyHostPlan(plan);
        manifest.agents[agent] = plan.record;
      }
      if (setupAgents.length) writeJson(setupPath(root), { ...manifest, updatedAt: new Date().toISOString() });
      return { refreshed: true, agents };
    });
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
    process.removeListener('exit', cleanup); cleanup();
  }
}

export async function applyRepair(root, plan, flags = {}, dependencies = {}) {
  const target = binding(root);
  return setup(root, { json: flags.json, yes: true, 'no-open': flags['no-open'], agent: plan.agents.join(','), ...(target.kind === 'local' ? { local: true } : {}) },
    { ...dependencies, repair: true, expectedFingerprint: plan.fingerprint });
}

export async function switchBrain(root, flags = {}, dependencies = {}) {
  const agents = Object.keys(readJson(setupPath(root), {}).agents || {});
  if (!agents.length) throw new Error('No setup-managed agents. Run mmx setup first.');
  return setup(root, { ...flags, agent: agents.join(',') }, { ...dependencies, reselect: true });
}

export async function setup(root, flags = {}, dependencies = {}) {
  let stage = 'checking project configuration';
  let recovery;
  let selectedAgents = flags.agent;
  const step = (message) => {
    stage = message;
    if (!flags.json) process.stderr.write(`• ${message}…\n`);
  };
  const machine = Boolean(flags['non-interactive']);
  const inputRequired = (step, extra = {}) => ({ status: 'input_required', installed: false, step, project: root,
    interaction: { preferred: 'host-native-choice', fallback: 'conversation',
      guidance: 'Use an available and permitted host question tool (Claude Code: AskUserQuestion; Codex: request_user_input or request_user_input_async). Respect tool option limits; paginate long lists without hiding choices. If unavailable or unsuitable, ask one concise conversational question. Do not change host settings or modes automatically. Do not repeat a question already presented by the tool.' }, ...extra });
  const interactive = !machine && !flags.yes && Boolean(dependencies.prompts || (process.stdin.isTTY && process.stderr.isTTY));
  const prompts = dependencies.prompts || createSetupPrompts();
  const cloud = dependencies.cloud || withCloud;
  const runtime = join(root, '.mindmux/cli'); guardPath(root, runtime);
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const cleanup = acquireProjectLock(root);
  const interrupt = () => process.exit(130), terminate = () => process.exit(143);
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  process.once('exit', cleanup);
  try {
    let agents = agentsFrom(flags.agent);
    if (!agents.length) {
      if (machine) return inputRequired('select_agent', { choices: supported.map(id => ({ id, name: id })), next: 'Rerun setup with --agent using the current host agent; do not configure unrelated hosts.' });
      if (!interactive) throw new Error(`Specify --agent (${supported.join(', ')}) in a non-interactive terminal.`);
      const installed = supported.filter(name => { try { execFileSync('/usr/bin/which', [executable[name]], { stdio: 'ignore' }); return true; } catch { return false; } });
      agents = agentsFrom(await prompts.agents(installed));
    }
    selectedAgents = agents.join(',');
    if (flags.local && (flags['brain-id'] || flags.name || flags['workspace-id'] || flags.server)) throw new Error('--local cannot be combined with Cloud selection flags.');
    if (flags['brain-id'] && (flags.name || flags['workspace-id'])) throw new Error('Choose --brain-id or Workspace/project creation flags.');
    if (flags.name && !flags['workspace-id']) throw new Error('--workspace-id is required with --name.');
    const manifest = readJson(setupPath(root), {});
    let migrate = Boolean(flags.migrate);
    let files = snapshot(root, pathsFor(root, agents));
    let plans;
    try { plans = preflight(root, agents, manifest, migrate, false, Boolean(dependencies.repair)); }
    catch (error) {
      if (machine && !migrate && error.message.includes('--migrate')) return inputRequired('confirm_migration', { message: error.message, next: 'Ask the user before retrying with --migrate. Existing configuration will be backed up.' });
      if (!interactive || migrate || !error.message.includes('--migrate')) throw error;
      migrate = await prompts.confirm(`${error.message}\nReplace and back up the existing MCP configuration?`);
      if (!migrate) throw error;
      files = snapshot(root, pathsFor(root, agents));
      plans = preflight(root, agents, manifest, migrate, false, Boolean(dependencies.repair));
    }
    if (dependencies.expectedFingerprint && fingerprint(files) !== dependencies.expectedFingerprint) throw new Error('Configuration changed after the repair plan was shown. Run mmx doctor --fix again.');
    if (agents.includes('opencode') && !dependencies.repair) {
      let version;
      try { version = execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 2500 }); }
      catch { /* Allow writing project configuration before the host is installed. */ }
      if (version && !/^(?:opencode\s+)?v?2\./m.test(version.trim())) throw new Error('MindMux requires OpenCode 2.x. Update OpenCode before setup.');
    }
    const codexHooks = agents.includes('codex') ? (dependencies.codexHooks || inspectCodexHooks)() : undefined;
    requireHooksAvailable(codexHooks);
    const warnings = [...legacyWarnings(root), ...(codexHooks && (!codexHooks.supported || !codexHooks.enabled) ? [codexHooks.message] : [])];
    if (warnings.length) console.error(warnings.join('\n'));
    const current = binding(root);
    const server = serverUrl(flags.server || (current.kind === 'cloud' ? current.server : readJson(join(homeDir(), 'config.json'), {}).server) || DEFAULT_SERVER);
    let selected, created = manifest.created;
    const pendingPath = join(runtime, 'setup-pending.json');
    const createOrReuse = async (workspaceId, name, description = '') => {
      const match = value => value?.server === server && value?.workspaceId === workspaceId && value?.name === name;
      const pending = readJson(pendingPath, {});
      if (match(pending)) {
        if (!pending.brainId) throw new Error('A prior project creation has an unknown outcome. Run mmx project list and select its --brain-id; do not blindly retry creation. Inspect ' + pendingPath);
        created = pending; recovery = pending; return pending;
      }
      if (match(created)) return created;
      const intent = { server, workspaceId, name, state: 'requesting' };
      writeJson(pendingPath, intent);
      let result;
      step('Creating Cloud Project');
      try { result = await cloud(server, call => call('create_project', { workspaceId, name, description })); }
      catch (error) { throw new Error(`${error.message} Project creation outcome may be unknown. Inspect project list before retrying. Journal: ${pendingPath}`); }
      created = { ...intent, state: 'created', brainId: result.brainId };
      if (!created.brainId) throw new Error('Project creation returned no brainId. Inspect project list before retrying.');
      recovery = created;
      writeJson(pendingPath, created);
      return created;
    };
    if (!flags.local) {
      step('Checking Cloud login');
      const authorization = async () => inputRequired('authorize', { authorization: publicLoginState(await (dependencies.startLogin || startLoginSession)(server)), pollAfterMs: 1000,
        next: 'Open/show the authorization URL once. While pending, wait before polling the same setup command; after the user approves, allow callback processing time before asking again. Retry with login --non-interactive --json only after failure. Never request tokens in chat.' });
      if (!readJson(credentialPath(server), {}).tokens) {
        if (machine) return await authorization();
        await (dependencies.login || login)(server, { open: !flags['no-open'] });
      }
      // Authenticate/refresh through a harmless real request. Do not start browser auth after arbitrary network errors.
      try { await cloud(server, call => call.listTools()); }
      catch (error) {
        if (error instanceof UnauthorizedError || ['InvalidGrantError', 'InvalidTokenError'].includes(error.name) || error.message.startsWith('Cloud login required.')) {
          if (machine) return await authorization();
          await (dependencies.login || login)(server, { open: !flags['no-open'] });
          await cloud(server, call => call.listTools());
        } else throw error;
      }
      if (flags['brain-id']) selected = { brainId: flags['brain-id'] };
      else if (flags.name) {
        if (!flags['workspace-id']) throw new Error('--workspace-id is required with --name.');
        if (machine && !flags.confirm) return inputRequired('confirm_project_creation', { name: flags.name, workspaceId: flags['workspace-id'], next: 'Ask the user to confirm the name and Workspace. All Workspace members can access the new Project. Only then rerun with --confirm.' });
        if (!flags.confirm && !(interactive && await prompts.confirm(`Create Project ${flags.name}? All Workspace members can access it.`))) throw new Error('Project creation requires --confirm.');
        selected = await createOrReuse(flags['workspace-id'], flags.name, flags.description || '');
      } else if (current.kind === 'cloud' && current.server === server && !flags['workspace-id'] && !dependencies.reselect) selected = { ...preferences(root).cloudBrain, ...current };
      else {
        if (!interactive && !machine) throw new Error('Select --brain-id, or --workspace-id plus --name --confirm; no Brain is inferred from directory names.');
        step('Loading Workspaces');
        const workspaces = (await cloud(server, call => call('list_workspaces'))).workspaces;
        if (!workspaces.length) throw new Error('No accessible Workspaces. Check Workspace membership and subscription.');
        if (machine && !flags['workspace-id'] && workspaces.length > 1) return inputRequired('select_workspace', { choices: workspaces.map(w => ({ id: w.id || w.workspaceId, name: w.name })),
          next: 'Ask the user to select a Workspace, then rerun with --workspace-id. Never infer selection from a directory name.' });
        const workspace = flags['workspace-id'] ? workspaces.find(w => (w.id || w.workspaceId) === flags['workspace-id'])
          : workspaces.length === 1 ? workspaces[0] : await prompts.choose('Select a Workspace:', workspaces.map(w => ({ name: w.name, value: w })));
        if (!workspace) throw new Error('Workspace is unavailable.');
        const workspaceId = workspace.id || workspace.workspaceId;
        step('Loading Projects');
        const projects = (await cloud(server, call => call('list_projects', { workspaceId }))).projects;
        const suggestedName = suggestedProjectName(root, projects);
        if (machine) return inputRequired(projects.length ? 'select_project' : 'name_project', { workspaceId, workspaceName: workspace.name,
          workspaceAutomaticallySelected: !flags['workspace-id'] && workspaces.length === 1, suggestedName,
          choices: [...projects.map(p => ({ kind: 'existing', brainId: p.brainId, name: p.name })),
            { kind: 'create', name: `+ Create a new Project: ${suggestedName}`, suggestedName }],
          next: projects.length
            ? 'Present existing Projects followed by the create option with its suggested name, using the host choice tool when available. Existing: rerun with --brain-id, omitting --workspace-id. Create: let the user accept/edit suggestedName, then request creation confirmation with --workspace-id and --name (without --confirm).'
            : 'This Workspace has no Projects. Ask for a new Project name directly, offering suggestedName as an editable default. Do not ask the user to select from an empty list. Then request creation confirmation with --workspace-id and --name (without --confirm).' });
        while (!selected) {
          const choice = projects.length ? await prompts.choose('Select a Project or create a new one:', [
            ...projects.map(project => ({ name: project.name, value: { kind: 'existing', project } })),
            { name: `+ Create a new Project: ${suggestedName}`, value: { kind: 'create' } },
          ]) : { kind: 'create' };
          if (choice.kind === 'existing') selected = { ...choice.project, workspaceId, workspaceName: workspace.name };
          else {
            const name = await prompts.projectName(projects, suggestedName);
            if (await prompts.confirm(`Create Project "${name}"? All Workspace members can access it.`)) {
              selected = { ...await createOrReuse(workspaceId, name), workspaceName: workspace.name };
            }
          }
        }
      }
      if (!selected?.brainId) throw new Error('Selected Project has no Cloud Brain.');
      step('Validating selected Brain');
      const resolved = await cloud(server, call => call('resolve_brain', { brainId: selected.brainId }));
      if (resolved.status !== 'resolved') throw new Error('Selected Cloud Brain is inaccessible. Project binding was not changed.');
      selected = { brainId: selected.brainId, name: resolved.brain?.name || selected.name || selected.brainId, ...(selected.workspaceId ? { workspaceId: selected.workspaceId, workspaceName: selected.workspaceName } : {}) };
    }
    // Do not roll back over edits made during browser authorization or selection.
    for (const file of files) if ((existsSync(file.path) ? readFileSync(file.path, 'utf8') : null) !== file.content) throw new Error(`Configuration changed during setup: ${file.path}. Rerun setup.`);
    step('Installing project integrations');
    ensureRuntime();
    const legacyPlans = migrate ? new Map(agents.filter(agent => legacyAgents.includes(agent)).map(agent => [agent, planLegacyHookRemoval(root, agent)])) : new Map();
    return await transaction(root, files, async () => {
      if (flags.local) {
        // Local Brain data survives a configuration rollback and is never deleted by remove.
        if (!dependencies.repair) {
          localCommand(root, ['init', '--no-wire']);
          mergePreferences(root, { cloudBrain: { ...preferences(root).cloudBrain, enabled: false } });
        }
      } else mergePreferences(root, { cloudBrain: { enabled: true, ...selected }, mindmuxCli: { ...preferences(root).mindmuxCli, server } });
      for (const { agent, plan } of plans) {
        if (legacyPlans.has(agent)) applyLegacyHookRemoval(legacyPlans.get(agent));
        if (AGENTS.includes(agent)) connect(root, agent, { availability: agent === 'codex' ? codexHooks : undefined, runtimePrepared: true });
        applyHostPlan(plan);
      }
      const next = { ...manifest, agents: { ...manifest.agents }, created, updatedAt: new Date().toISOString() };
      for (const { agent, plan } of plans) next.agents[agent] = plan.record;
      writeJson(setupPath(root), next);
      ignoreRuntime(root);
      const ignored = join(root, '.gitignore'); let text = readFileSync(ignored, 'utf8');
      const ignore = agents.some(agent => legacyAgents.includes(agent)) ? ['/.mcp.json', '/.codex/config.toml'] : [];
      if (agents.includes('opencode')) ignore.push('/.opencode/plugins/mindmux/index.ts');
      if (agents.includes('antigravity')) ignore.push('/.agents/mcp_config.json', '/.agents/rules/mindmux.md');
      for (const entry of ignore) if (!text.split(/\r?\n/).includes(entry)) text += `${text.endsWith('\n') ? '' : '\n'}${entry}\n`;
      writeAtomic(ignored, text);
      step('Checking MCP launch and Brain recall');
      const mcpProbes = await probeHostLaunchers(root, agents, dependencies.probe);
      const failedProbe = mcpProbes.find(item => !item.connected || !item.recall);
      if (failedProbe) throw new Error(`${failedProbe.agents.join(', ')} MCP check failed: ${failedProbe.error || 'recall verification failed'}`);
      const probe = { connected: true, recall: true, toolCount: mcpProbes[0].toolCount };
      const pending = readJson(pendingPath, {});
      if (pending.brainId && pending.brainId === selected?.brainId) rmSync(pendingPath, { force: true });
      return { ...(machine ? { status: 'ready', restartRequired: true, trustRequired: true } : {}), installed: true, project: root, binding: binding(root), agents, mcp: probe, ...(mcpProbes.length > 1 ? { mcpProbes } : {}), codexHooks, warnings,
        next: 'Restart the selected Agent in this project and approve its MCP/project/hook trust prompts. For Codex, trust the project and review the installed hooks with /hooks.' };
    });
  } catch (error) {
    if (error.name === 'ExitPromptError') throw new Error('Setup cancelled.');
    const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
    const retry = recovery?.brainId
      ? `Cloud Project was created and retained. Resume without creating it again: mmx --project ${quote(root)} setup --brain-id ${quote(recovery.brainId)} --server ${quote(recovery.server)} --agent ${quote(selectedAgents)}`
      : 'Check the error above, then rerun the command. If Project creation has an unknown outcome, list Projects before retrying creation.';
    if (machine) return { ...errorResult(error), outcome: 'unknown', installed: false, stage, next: retry, ...(recovery?.brainId ? { recovery: { brainId: recovery.brainId, server: recovery.server } } : {}) };
    throw new CliError(error instanceof CliError ? error.code : 'COMMAND_FAILED', `${stage} failed: ${error.message}\n${retry}`, { next: retry, outcome: error.outcome || 'unknown', cause: error });
  } finally {
    process.removeListener('exit', cleanup);
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); cleanup();
  }
}

export async function removeSetup(root, flags = {}, { lockHeld = false } = {}) {
  const cleanup = lockHeld ? () => {} : acquireProjectLock(root);
  process.once('exit', cleanup);
  try { return await removeSetupLocked(root, flags); } finally { process.removeListener('exit', cleanup); cleanup(); }
}
async function removeSetupLocked(root, flags) {
  const manifest = readJson(setupPath(root), {});
  const requested = agentsFrom(flags.agent || Object.keys(manifest.agents || {}).join(','));
  requireModernOwnership(root, manifest.agents, flags.agent ? requested : undefined);
  const agents = requested.filter(agent => Object.hasOwn(manifest.agents || {}, agent));
  if (!agents.length) return { removed: [], note: 'No setup-managed integrations. Existing connect-only integrations can be removed with disconnect.' };
  const runtime = join(root, '.mindmux/cli'); guardPath(root, runtime); mkdirSync(runtime, { recursive: true });
  const cleanup = () => {};
  const interrupt = () => process.exit(130), terminate = () => process.exit(143);
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate); process.once('exit', cleanup);
  try {
    const files = snapshot(root, pathsFor(root, agents));
    const plans = preflight(root, agents, manifest, false, true);
    return await transaction(root, files, async () => {
      for (const { agent, plan } of plans) {
        if (!plan) continue;
        if (AGENTS.includes(agent)) connect(root, agent, { remove: true });
        applyHostPlan(plan);
        delete manifest.agents[agent];
      }
      writeJson(setupPath(root), manifest);
      return { removed: plans.filter(p => p.plan).map(p => p.agent), note: 'Brain data, binding, CLI login and unrelated configuration retained. Migrated remote MCP entries restored.' };
    });
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
    process.removeListener('exit', cleanup); cleanup();
  }
}

// Uninstall uses the same ownership checks, snapshots and rollback as setup.
// The coordinator holds setup locks across every project until package removal.
export function planUninstallProject(root) {
  const manifestPath = setupPath(root), integrationPath = join(root, '.mindmux/cli/integrations.json');
  guardPath(root, manifestPath); guardPath(root, integrationPath);
  const manifest = readJson(manifestPath, {}), integrations = readJson(integrationPath, {});
  if (manifest.agents !== undefined && (!manifest.agents || typeof manifest.agents !== 'object' || Array.isArray(manifest.agents))) throw new Error('Invalid setup agents. Restore the ownership record before uninstalling.');
  if (Object.keys(manifest.agents || {}).some(agent => !supported.includes(agent))) throw new Error('Unknown setup-managed agent. Review ownership before uninstalling.');
  const agents = new Set([...Object.keys(manifest.agents || {}), ...Object.keys(integrations), ...discoverHookAgents(root)]);
  for (const agent of AGENTS) {
    const { rules } = integrationFiles(root, agent); guardPath(root, rules);
    const text = existsSync(rules) ? readFileSync(rules, 'utf8') : '';
    if (agent === 'cursor' && text.includes('<!-- mindmux-cli managed rule file -->') && !text.includes('<!-- BEGIN mindmux-cli -->')) throw new Error(`Cursor rule has lost its managed block: ${rules}. Review it before uninstalling.`);
    if (text.includes('<!-- BEGIN mindmux-cli -->')) agents.add(agent);
  }
  // Do not report success if a CLI MCP launcher lost its restoration record.
  requireModernOwnership(root, manifest.agents);
  for (const agent of legacyAgents) {
    const state = hostState(root, agent), args = state.entry?.args;
    if (!manifest.agents?.[agent] && (state.text.includes('# BEGIN mindmux-cli MCP') ||
      (Array.isArray(args) && args.length === 4 && args[0] === '--project' && args[2] === 'mcp' && args[3] === 'serve') ||
      (Array.isArray(args) && args.length === 5 && args[1] === '--project' && typeof args[2] === 'string' && args[3] === 'mcp' && args[4] === 'serve'))) {
      throw new Error(`MCP ownership record is missing for ${state.path}. Restore setup.json from its configuration backup before uninstalling.`);
    }
  }
  const names = [...agents].sort();
  if (names.some(agent => !managedAgents.includes(agent))) throw new Error('Unknown integration agent. Review ownership before uninstalling.');
  const plans = preflight(root, names, manifest, false, true, false, true);
  const files = snapshot(root, pathsFor(root, names));
  return { project: root, agents: names, fingerprint: fingerprint(files),
    restoredMcp: plans.filter(({ agent, plan }) => plan && (manifest.agents[agent].original || Object.keys(manifest.agents[agent].suppressed || {}).length)).map(({ agent }) => agent) };
}

export async function removeUninstallProject(root, expected) {
  const current = planUninstallProject(root);
  if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Project configuration changed after the uninstall preview. Run uninstall again.');
  if (!current.agents.length) return { removed: [], status: 'unconfigured' };
  const manifest = readJson(setupPath(root), {});
  const files = snapshot(root, pathsFor(root, current.agents));
  if (fingerprint(files) !== current.fingerprint) throw new Error('Project configuration changed after the uninstall preview. Run uninstall again.');
  const plans = preflight(root, current.agents, manifest, false, true, false, true);
  return transaction(root, files, async () => {
    for (const { agent, plan } of plans) {
      if (AGENTS.includes(agent)) connect(root, agent, { remove: true });
      if (plan) { applyHostPlan(plan); delete manifest.agents[agent]; }
    }
    if (existsSync(setupPath(root))) writeJson(setupPath(root), manifest);
    return { removed: current.agents, status: 'removed', restoredMcp: current.restoredMcp };
  });
}
