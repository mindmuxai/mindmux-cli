import { randomUUID } from 'node:crypto';
import { dirname, join, parse } from 'node:path';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { guardPath } from './host-config.mjs';
import { homeDir, readJson, writeAtomic, writeJson } from './storage.mjs';
import { acquireProcessLock } from './process-lock.mjs';
import { CliError, usageError } from './errors.mjs';
import { sharedAgents, skillAgents, skillLocations, skillScopes, skillTarget } from './skill-hosts.mjs';

import { digest, skillBundle } from './skill-bundle.mjs';
import { inspectRuntime } from './runtime.mjs';

const marker = dir => join(dir, '.mindmux-owner');
const entries = (fn, files) => Object.fromEntries(files.map(name => [name, fn(name)]));
const registry = home => join(home, 'skill-installations');
const receipt = (home, target) => join(registry(home), digest(target.path) + '.json');
const info = path => lstatSync(path, { throwIfNoEntry: false });

function inspect(target, home) {
  const { names, history, minCLI, releases, revision } = skillBundle();
  target = { ...target, bundledRevision: revision, minCLI };
  const file = receipt(home, target);
  guardPath(home, file);
  const record = readJson(file, null);
  const dir = target.path;
  // Project settings and the Skill directory itself may be user-managed links.
  guardPath(parse(dir).root, dir);
  const compatible = target.agent === 'claude-code' ? [target.agent] : sharedAgents;
  if (record && (record.schema !== 1 || !/^[0-9a-f-]{36}$/.test(record.owner) || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.path !== dir || record.project !== target.project ||
      record.scope !== target.scope || !Array.isArray(record.agents) || !record.agents.length ||
      record.agent !== record.agents[0] || !record.agents.every(agent => compatible.includes(agent)) ||
      !record.allowed || !Object.hasOwn(record.allowed, 'SKILL.md') ||
      !Object.values(record.allowed).every(list => Array.isArray(list) && list.every(h => /^[0-9a-f]{64}$/.test(h)))))
    throw new Error('Invalid MindMux Skill ownership record.');
  if (!record) return { ...target, state: info(dir) ? 'external' : 'absent' };
  target = { ...target, agent: record.agent, agents: record.agents };
  if (record.revision > revision) return { ...target, state: 'newer', revision: record.revision };
  const previous = releases[record.revision];
  const tracked = Object.keys(record.allowed);
  if (!previous || tracked.some(n => !history.has(n) ||
      record.allowed[n].some(hash => !Object.values(releases).some(files => files[n] === hash))) ||
      (!record.pending && (tracked.length !== Object.keys(previous).length ||
        tracked.some(n => record.allowed[n].length !== 1 || previous[n] !== record.allowed[n][0]))))
    return { ...target, state: 'incompatible', revision: record.revision };
  const files = [...new Set([...names, ...tracked])];
  // Content equality is insufficient when a different CLI home reuses a path.
  const owner = info(marker(dir));
  if (!owner?.isFile() || owner.nlink !== 1 || readFileSync(marker(dir), 'utf8') !== record.owner)
    return { ...target, state: 'detached', owner: record.owner };
  const current = entries(name => {
    const path = join(dir, name);
    guardPath(dir, path);
    const stat = info(path);
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected Skill file type: ' + path);
    return digest(readFileSync(path));
  }, files);
  const state = files.some(n => current[n] && !record.allowed[n]?.includes(current[n])) ? 'modified'
    : record.pending ? 'interrupted'
    : record.revision < revision ? 'outdated'
    : names.some(n => !current[n]) ? 'missing' : 'current';
  return { ...target, state, owner: record.owner, revision: record.revision, current, pending: record.pending };
}

export function skillStatus(root, { agent, scope } = {}, home = homeDir()) {
  if ((agent !== undefined && !skillAgents.includes(agent)) || (scope !== undefined && !skillScopes.includes(scope)))
    throw usageError('Choose a supported Skill agent and --scope user or project.');
  return (agent === undefined ? skillLocations : [agent]).flatMap(a =>
    (scope === undefined ? skillScopes : [scope]).map(s => {
      try { return describe(inspect(skillTarget(root, a, s), home), agent, home); }
      catch (error) { return { agent: a, scope: s, state: 'conflict', error: error.message }; }
    }));
}

export function lockSkills(home) {
  const path = join(home, 'skills.lock');
  guardPath(home, path);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const release = acquireProcessLock(path, { recoverEmpty: true });
  if (!release) throw new CliError('SKILL_BUSY', 'Another Skill operation is active.', { retryable: true });
  return release;
}

function change(target, action, home, expected, locked = false) {
  const release = locked ? null : lockSkills(home);
  try { return changeLocked(target, action, home, expected); }
  finally { release?.(); }
}

// A standalone removal releases only the requested registration. Full
// uninstall instead holds the home lock and revalidates the whole preview.
function retainOtherAgents(target, status, file) {
  if (!status.agents.includes(target.agent)) return true;
  const agents = status.agents.filter(agent => agent !== target.agent);
  if (!agents.length) return false;
  writeJson(file, { ...readJson(file), agent: agents[0], agents });
  return true;
}

// Host configuration may move between CLI invocations. Never register a
// second user destination that cannot be maintained from the same environment.
function requireOriginalHome(target, home) {
  const folder = registry(home);
  guardPath(home, folder);
  if (!info(folder)) return;
  for (const name of readdirSync(folder)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = join(folder, name);
    guardPath(home, file);
    const record = readJson(file);
    if (record.scope !== 'user' || (record.agent === 'claude-code') !== (target.agent === 'claude-code')) continue;
    if (record.path !== target.path) throw new CliError('SKILL_MOVED', 'Skill destination changed.', {
      next: 'Restore the original HOME and CLAUDE_CONFIG_DIR. Inspect mmx skill status -agent and remove old registrations there before moving.'
    });
  }
}

function changeLocked(target, action, home, expected) {
  if (!target.project && !expected) requireOriginalHome(target, home);
  const dir = target.path, parent = dirname(dir), file = receipt(home, target);
  guardPath(parse(dir).root, dir);
  const before = inspect(target, home);
  if (before.state === 'detached') {
    if (action !== 'uninstall') throw new CliError('SKILL_CONFLICT', 'Skill ownership marker changed. Use skill uninstall to forget the stale record only.');
    if (expected && JSON.stringify(before) !== JSON.stringify(expected)) throw new Error('Skill changed since preview.');
    if (!expected && retainOtherAgents(target, before, file)) return inspect(target, home);
    unlinkSync(file);
    return { ...target, state: 'forgotten' };
  }
  if (target.project && !info(target.project)?.isDirectory()) throw new Error('Skill project is missing: ' + target.project);
  if (action === 'uninstall' && before.state === 'absent' && !expected) return before;
  if (before.state === 'absent' && action !== 'install')
    throw new CliError('SKILL_NOT_INSTALLED', 'Install the Skill first.');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  // Different CLI homes may share a single host directory.
  const release = acquireProcessLock(join(parent, '.mindmux-cli.lock'), { recoverEmpty: true });
  if (!release) throw new CliError('SKILL_BUSY', 'Another Skill installation is active.', { retryable: true });
  try {
    const status = inspect(target, home);
    if (status.owner !== before.owner) throw new Error('Skill ownership changed while acquiring the installation lock.');
    if (expected && JSON.stringify(status) !== JSON.stringify(expected)) throw new Error('Skill changed since preview.');
    if (status.state === 'incompatible') throw new CliError('SKILL_INCOMPATIBLE', 'Skill release checksum or file list differs. Inspect the installed CLI and Skill versions.');
    if (status.state === 'newer')
      throw new CliError('SKILL_INCOMPATIBLE', 'A newer Skill is installed. Upgrade the CLI first.');
    if (['external', 'modified', 'detached'].includes(status.state) || (status.state === 'absent' && action !== 'install'))
      throw new CliError('SKILL_CONFLICT', 'Preserving unowned or modified Skill: ' + dir, { next: 'Inspect mmx skill status --json.' });
    const registered = status.agents || [];
    const agents = action === 'install' ? [...new Set([...registered, target.agent])] : registered;
    if (status.state === 'current' && action !== 'uninstall' && agents.length === registered.length) return status;
    if (action === 'uninstall' && !expected && retainOtherAgents(target, status, file)) return inspect(target, home);
    const removing = action === 'uninstall';
    if (status.pending === 'uninstall' && !removing)
      throw new CliError('SKILL_CONFLICT', 'Finish the interrupted Skill uninstall before installing again.');
    const { contents: desired, hashes, names, revision } = skillBundle();
    const files = Object.keys(status.current || hashes);
    // Journal old and new hashes before changing any file. Retrying only accepts
    // those bytes or a missing file, never an intervening user edit.
    const allowed = entries(n => [...new Set([status.current?.[n], removing ? null : hashes[n]].filter(Boolean))], files);
    const owner = status.owner || randomUUID();
    writeJson(file, { schema: 1, revision, owner, ...target, agents, agent: agents[0], pending: action, allowed });
    if (!status.owner) {
      mkdirSync(dir, { mode: 0o700 });
      writeAtomic(marker(dir), owner);
    }
    for (const name of removing ? [...files].reverse() : files) {
      const path = join(dir, name);
      guardPath(parse(dir).root, path);
      const current = info(path) ? digest(readFileSync(path)) : null;
      if (current !== (status.current?.[name] ?? null)) throw new Error('Skill changed during installation: ' + path);
      if (removing || !hashes[name]) {
        if (current) unlinkSync(path);
      } else if (current !== hashes[name]) writeAtomic(path, desired[name]);
    }
    if (removing) {
      unlinkSync(marker(dir));
      for (const folder of [join(dir, 'references'), dir]) {
        try { rmdirSync(folder); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
      }
      unlinkSync(file);
    } else {
      const installed = inspect(target, home);
      if (installed.owner !== owner || files.some(n => installed.current?.[n] !== (hashes[n] ?? null)))
        throw new Error('Skill verification failed. Inspect mmx skill status before retrying.');
      writeJson(file, { schema: 1, revision, owner, ...target, agents, agent: agents[0], allowed: entries(n => [hashes[n]], names) });
    }
    return inspect(target, home);
  } finally { release(); }
}

export function manageSkill(root, action, flags = {}, home = homeDir()) {
  if (!['install', 'update', 'uninstall', 'status', 'disable'].includes(action) ||
      Object.keys(flags).some(k => !['agent', 'scope', 'project', 'json', 'non-interactive'].includes(k)))
    throw usageError('Run mmx skill install|status|update|uninstall|disable --agent NAME [--scope user|project].');
  if (action === 'status') {
    const { revision, minCLI } = skillBundle();
    const runtime = inspectRuntime();
    const mismatch = runtime.installed && runtime.version !== runtime.managementVersion;
    return { skills: skillStatus(root, flags, home), runtime, bundledRevision: revision, minCLI,
      ...(mismatch ? { next: 'Use the latest management CLI to run mmx update --refresh-integrations -agent.' } : {}) };
  }
  if (action === 'disable') {
    if (!skillAgents.includes(flags.agent) || (flags.scope && flags.scope !== 'user')) throw usageError('Choose one user Skill agent to disable.');
    const release = lockSkills(home);
    try {
      savePreference(home, flags.agent, 'disabled');
      return { agent: flags.agent, scope: 'user', preference: 'disabled', state: 'disabled' };
    } finally { release(); }
  }
  const target = skillTarget(root, flags.agent, flags.scope ?? 'user');
  if (target.scope === 'project' || action === 'update') return change(target, action, home);
  const release = lockSkills(home);
  try {
    if (action === 'uninstall') savePreference(home, target.agent, 'disabled');
    const item = changeLocked(target, action, home);
    if (action === 'install') savePreference(home, target.agent, 'enabled');
    return describe(item, target.agent, home);
  } finally { release(); }
}

// Standalone Skill installs have no setup manifest. Discover them independently,
// and rederive every destination before using it for maintenance.
export function recordedSkills(home = homeDir(), project) {
  const folder = registry(home);
  guardPath(home, folder);
  if (!info(folder)) return [];
  const skills = [];
  for (const name of readdirSync(folder).sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = join(folder, name);
    guardPath(home, file);
    const record = readJson(file);
    if (project && record.project && record.project !== project) continue;
    const target = skillTarget(record.project, record.agent, record.scope);
    if (receipt(home, target) !== file || target.path !== record.path || (record.scope === 'project' && !record.project))
      throw new Error('Skill destination changed. Check HOME and CLAUDE_CONFIG_DIR before continuing.');
    skills.push(inspect(target, home));
  }
  return skills;
}

export const repairable = item => ['missing', 'outdated', 'interrupted'].includes(item.state) && item.pending !== 'uninstall';

export function maintainSkill(item, action, home = homeDir(), locked = false) {
  return change(skillTarget(item.project, item.agent, item.scope), action, home, item, locked);
}

export function refreshSkills(home, project, warnings) {
  const refreshed = [];
  try {
    for (const item of recordedSkills(home, project)) {
      if (item.state === 'current') continue;
      if (!repairable(item)) { warnings.push('Preserved ' + item.state + ' Skill: ' + item.path); continue; }
      try { refreshed.push(maintainSkill(item, 'update', home)); }
      catch (error) { warnings.push('Skill refresh failed: ' + error.message); }
    }
  } catch (error) { warnings.push('Skill discovery failed: ' + error.message); }
  return refreshed;
}

const preferenceFile = home => join(home, 'skill-preferences.json');

function preferences(home) {
  const path = preferenceFile(home);
  guardPath(home, path);
  const data = readJson(path, { schema: 1, agents: {} });
  if (data.schema !== 1 || !data.agents || Array.isArray(data.agents) || typeof data.agents !== 'object' ||
      !Object.values(data.agents).every(value => ['enabled', 'disabled'].includes(value)))
    throw new Error('Invalid Skill preferences. Inspect ' + path);
  return data;
}

function savePreference(home, agent, value) {
  const data = preferences(home);
  if (data.agents[agent] === value) return;
  data.agents[agent] = value;
  writeJson(preferenceFile(home), data);
}

function describe(item, agent, home) {
  if (item.scope !== 'user') return item;
  const agents = agent ? [agent] : item.agent === 'claude-code' ? [item.agent] : sharedAgents;
  const saved = preferences(home).agents;
  return { ...item, preferences: Object.fromEntries(agents.map(a => [a, saved[a] ?? 'unconfigured'])),
    ...(agent ? { requestedAgent: agent, registered: Boolean(item.agents?.includes(agent)) } : {}) };
}

// Hold the same lock for preference checks, receipt changes and explicit opt-outs.
export function configureSkills(projects, mode = 'auto', home = homeDir()) {
  const results = [];
  const agents = new Set(projects.flatMap(p => p.agents || []).filter(a => skillAgents.includes(a)));
  for (const agent of agents) {
    let release;
    try {
      release = lockSkills(home);
      if (mode === 'disabled') savePreference(home, agent, 'disabled');
      const preference = preferences(home).agents[agent] ?? 'unconfigured';
      if (preference === 'disabled' && mode !== 'enabled') {
        results.push({ agent, preference, action: 'skipped', reason: 'disabled' });
        continue;
      }
      const target = skillTarget(null, agent, 'user');
      const before = inspect(target, home);
      if (mode === 'auto' && before.state === 'external') {
        results.push({ agent, preference, action: 'skipped', reason: 'external', path: target.path, next: 'Use the original Skill installer for maintenance.' });
        continue;
      }
      if (mode === 'auto' && before.state === 'absent') {
        if (projects.filter(p => p.agents?.includes(agent)).every(p =>
          inspect(skillTarget(p.project, agent, 'project'), home).state !== 'absent')) {
          results.push({ agent, preference, action: 'skipped', reason: 'project' });
          continue;
        }
      }
      const skill = changeLocked(target, 'install', home);
      savePreference(home, agent, 'enabled');
      const action = before.state === 'absent' ? 'installed' : before.state !== 'current' ? 'updated'
        : before.agents.includes(agent) ? 'unchanged' : 'registered';
      results.push({ agent, preference: 'enabled', action, skill });
    } catch (error) {
      results.push({ agent, action: 'failed', code: error.code || 'SKILL_ERROR', error: error.message,
        retryable: Boolean(error.retryable), next: error.code === 'SKILL_MOVED' ? error.next : mode === 'disabled'
          ? 'Resolve the preference error. Retry only mmx skill disable --agent ' + agent + ' -agent.'
          : 'Inspect mmx skill status --agent ' + agent +
          ' -agent. Resolve ownership or version conflicts first. Retry only mmx skill install --agent ' + agent + ' -agent.' });
    } finally { release?.(); }
  }
  return results;
}
