import { configureSkills, refreshSkills } from './skill-install.mjs';
import { ensureRuntime, inspectRuntime } from './runtime.mjs';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { homeDir, readJson } from './storage.mjs';
import { guardPath } from './host-config.mjs';

// Recover only previously configured projects from this CLI home's own backups.
// Never scan arbitrary user directories or restore old backup contents.
export function updateProjects(root, { allProjects = false, home = homeDir() } = {}) {
  const projects = [realpathSync(root)], warnings = [], skipped = [];
  if (!allProjects) return { projects, warnings, skipped };
  const backups = join(home, 'backups');
  if (!existsSync(backups)) return { projects, warnings, skipped };
  if (lstatSync(backups).isSymbolicLink()) throw new Error(`Refusing backup directory symlink: ${backups}`);
  for (const hash of readdirSync(backups).sort()) {
    if (!/^[a-f0-9]{64}$/.test(hash)) continue;
    const dir = join(backups, hash);
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) continue;
    const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort().reverse();
    let known;
    for (const name of files) {
      const path = join(dir, name);
      if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) continue;
      try {
        const backup = readJson(path, {});
        const record = backup.files?.find(file => typeof file.path === 'string' && file.path.endsWith('/.mindmux/cli/setup.json'));
        const candidate = backup.project || (record && dirname(dirname(dirname(record.path))));
        if (typeof candidate !== 'string' || !isAbsolute(candidate) || createHash('sha256').update(candidate).digest('hex') !== hash) continue;
        known = candidate; break;
      } catch { /* An older valid backup can still identify this project. */ }
    }
    if (!known) { warnings.push(`Could not identify the project for backup ${hash}; it was not refreshed.`); continue; }
    if (projects.includes(known)) continue;
    // A removed project is normal history, not a failed refresh. Keep backups for
    // recovery and expose the details in JSON without warning on every update.
    try { lstatSync(known); }
    catch (error) {
      if (error.code === 'ENOENT') skipped.push({ project: known, reason: 'missing' });
      else warnings.push(`Cannot inspect recorded project ${known}: ${error.message}`);
      continue;
    }
    try {
      const canonical = realpathSync(known);
      // macOS /var, /tmp and /etc are standard system aliases, not a project
      // symlink substitution. Older API callers may have recorded those names.
      const systemAlias = process.platform === 'darwin' && known.replace(/^\/(var|tmp|etc)(?=\/)/, '/private/$1') === canonical;
      if (canonical !== known && !systemAlias) throw new Error('Project path now resolves through a symlink.');
      known = canonical;
      if (projects.includes(known)) continue;
      const setup = join(known, '.mindmux/cli/setup.json'), integrations = join(known, '.mindmux/cli/integrations.json');
      guardPath(known, setup); guardPath(known, integrations);
      const agents = [...Object.keys(readJson(setup, {}).agents || {}), ...Object.keys(readJson(integrations, {}))];
      if (agents.length || existsSync(join(known, '.mindmux/cli/transaction.json'))) projects.push(known);
      else skipped.push({ project: known, reason: 'unconfigured' });
    } catch (error) { warnings.push(`Cannot inspect recorded project ${known}: ${error.message}`); }
  }
  return { projects, warnings, skipped };
}

export async function refreshUpdateProjects(root, options = {}, dependencies = {}) {
  const plan = options.plan || updateProjects(root, options);
  const refresh = dependencies.refresh || (await import('./setup.mjs')).refreshIntegrations;
  const projects = [], warnings = [...plan.warnings];
  const initialRuntime = inspectRuntime();
  let runtimeRefreshed = false, runtimeVersion, runtimePrepared = false;
  // An unrecorded connect-only project may be the only runtime user. Synchronize
  // an existing shared runtime even when this invocation has no project entries.
  if ((!options.home || options.home === homeDir()) && inspectRuntime().installed) {
    try { const before = inspectRuntime(); const after = ensureRuntime(); runtimeRefreshed = before.contentId !== after.contentId || !before.ready; runtimeVersion = after.version; runtimePrepared = true; }
    catch (error) { warnings.push(`Integration runtime could not be refreshed: ${error.message}. Run mmx update --refresh-integrations${options.noSkill ? ' --no-skill' : ''} after resolving it.`); }
  }
  for (const project of plan.projects) {
    try {
      const result = await refresh(project, { runtimePrepared });
      if (result.refreshed) runtimePrepared = true;
      warnings.push(...(result.warnings || []).map(warning => `${project}: ${warning}`));
      projects.push({ project, ...result, status: result.refreshed ? 'refreshed' : 'unconfigured' });
    } catch (error) {
      projects.push({ project, refreshed: false, status: 'failed', error: error.message });
      warnings.push(`Project connections could not be refreshed in ${project}: ${error.message}. Run mmx doctor --fix in that project.`);
    }
  }
  const finalRuntime = inspectRuntime();
  runtimeRefreshed ||= finalRuntime.ready && (!initialRuntime.ready || finalRuntime.contentId !== initialRuntime.contentId);
  runtimeVersion = finalRuntime.version;
  const skills = options.skipSkills ? [] : refreshSkills(options.home || homeDir(), options.allProjects ? undefined : root, warnings);
  const skillResults = options.skipSkills ? [] : configureSkills(projects.filter(p => p.refreshed), options.noSkill ? 'disabled' : 'auto', options.home);
  for (const item of skillResults) {
    if (item.action === 'failed') warnings.push(item.agent + ' Skill: ' + item.error + ' ' + item.next);
    if (['installed', 'updated'].includes(item.action)) skills.push(item.skill);
  }
  const restartRequired = runtimeRefreshed || projects.some(p => p.refreshed) || skills.length > 0;
  return { restartRequired, skillResults, ...(skills.length ? { skills } : {}), runtimeReady: finalRuntime.ready, refreshed: projects.some(project => project.refreshed), projects, skipped: plan.skipped || [], warnings, ...(runtimeRefreshed ? { runtimeRefreshed, runtimeVersion } : {}) };
}
