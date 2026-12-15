import { lockSkills, maintainSkill, recordedSkills } from './skill-install.mjs';
import { acquireProjectLock, recoverPendingProject } from './project-lock.mjs';
import { acquireProcessLock } from './process-lock.mjs';
import { existsSync, mkdirSync, rmSync, lstatSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { homeDir } from './storage.mjs';
import { guardPath } from './host-config.mjs';
import { updateProjects } from './update-projects.mjs';
import { planUninstallProject, removeUninstallProject } from './setup.mjs';
import { detectInstallation, runCommand } from './update.mjs';
import { createSetupPrompts } from './prompts.mjs';
import { usageError } from './errors.mjs';

const SCOPE_NOTE = 'Discovery covers this project and setup projects recorded in this CLI home, not the whole filesystem. Full uninstall also removes all recorded user and project Skills in this CLI home, including standalone installs. --keep-cli preserves Skills. Run uninstall --keep-cli in any unrecorded connect-only projects before removing the package.';
const PRESERVED = 'Brain data, bindings, CLI login, runtime receipts, the shared integration runtime, recovery backups and Cloud data are kept.';
const NEXT = 'Restart affected agents/MCP services and check their hook/MCP lists. See docs/uninstall.md for optional data/login cleanup and manual installation removal.';
const sameInstallation = (a, b) => a.kind === 'global' && b.kind === 'global' && a.manager === b.manager && a.path === b.path && a.globalRoot === b.globalRoot;

export async function uninstall(root, flags = {}, dependencies = {}) {
  const allowed = ['project', 'json', 'non-interactive', 'yes', 'dry-run', 'keep-cli', 'manager'];
  if (Object.keys(flags).some(key => !allowed.includes(key))) throw usageError('Run mmx uninstall [--dry-run] [--keep-cli] [--yes] [--json] [--manager npm|pnpm].');
  if (flags.manager && !['npm', 'pnpm'].includes(flags.manager)) throw usageError('--manager must be npm or pnpm.');
  if (flags.manager && flags['keep-cli']) throw usageError('--manager cannot be combined with --keep-cli.');
  const run = dependencies.run || runCommand;
  const detect = dependencies.detect || detectInstallation;
  const home = dependencies.home || homeDir();
  // Same lock as update; clean also refuses while this lock exists.
  guardPath(home, join(home, 'update.lock'));
  const discover = () => {
    const result = (dependencies.projects || updateProjects)(root, { allProjects: true, home });
    // Update skips disconnected records. Uninstall must inspect them too: lost
    // manifests can otherwise hide orphan hooks/MCP launchers in a known project.
    return { ...result, projects: [...new Set([...result.projects, ...(result.skipped || []).filter(item => item.reason === 'unconfigured').map(item => item.project)])],
      skipped: (result.skipped || []).filter(item => item.reason !== 'unconfigured') };
  };
  const inspect = dependencies.inspect || planUninstallProject;
  const remove = dependencies.remove || removeUninstallProject;
  const installation = flags['keep-cli'] ? { kind: 'retained' } : await detect({ run, manager: flags.manager });
  const discovered = discover();
  const projects = discovered.projects.map(project => {
    try {
      if (flags['dry-run'] && existsSync(join(project, '.mindmux/cli/transaction.json'))) throw new Error('An interrupted configuration transaction needs recovery. Rerun uninstall without --dry-run, or run mmx update --refresh-integrations first.');
      if (!flags['dry-run']) recoverPendingProject(project);
      return inspect(project);
    }
    catch (error) { return { project, error: error.message }; }
  });
  const report = { status: 'preview', packageRemoved: false, installation, projects,
    skipped: discovered.skipped || [], warnings: discovered.warnings || [],
    scope: SCOPE_NOTE, preserved: PRESERVED, next: NEXT };
  // --keep-cli is also used to remove connections in individual unrecorded projects.
  if (!flags['keep-cli']) {
    try {
      report.skills = recordedSkills(home);
      for (const skill of report.skills) if (['modified', 'newer', 'incompatible'].includes(skill.state)) report.warnings.push('Preserving ' + skill.state + ' Skill: ' + skill.path);
    } catch (error) { report.warnings.push(error.message); }
  }
  if (projects.some(project => project.error) || report.warnings.length) return { ...report, status: 'blocked' };
  if (flags['dry-run']) return report;
  if (!flags.yes) {
    if (!dependencies.prompts && !(process.stdin.isTTY && process.stderr.isTTY)) throw usageError('Run mmx uninstall interactively, or preview with --dry-run and pass --yes to confirm.');
    const packageStep = installation.kind === 'global' ? `Then uninstall @mindmux/cli using ${installation.manager}.`
      : flags['keep-cli'] ? 'Keep the CLI executable.' : 'This installation needs manual package removal after integration cleanup.';
    const paths = projects.filter(project => project.agents.length).map(project => project.project);
    const confirmed = await (dependencies.prompts || createSetupPrompts()).confirm([
      `Remove MindMux integrations from ${paths.length} recorded project(s)?`,
      ...paths.slice(0, 5), ...(paths.length > 5 ? [`… and ${paths.length - 5} more (use --dry-run --json for all paths).`] : []),
      ...(report.skills || []).map(item => (item.state === 'detached' ? 'Forget stale Skill registration: ' : 'Remove managed Skill: ') + item.path),
      packageStep, PRESERVED, SCOPE_NOTE,
      'Stop active agents first. Migrated MCP entries will be restored, not deleted.',
    ].join('\n'));
    if (!confirmed) return { ...report, status: 'cancelled' };
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, 'update.lock');
  const releaseUpdate = acquireProcessLock(lock);
  if (!releaseUpdate) throw new Error('Another update/uninstall is active. Wait for it to finish.');
  const locks = [], createdDirectories = [];
  const release = () => {
    for (const unlock of locks.reverse()) unlock();
    for (const path of createdDirectories) {
      try { rmdirSync(path); } catch { /* Empty-directory cleanup is best effort; never remove retained state. */ }
    }
    releaseUpdate();
  };
  const interrupt = () => process.exit(130), terminate = () => process.exit(143);
  process.once('exit', release); process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    if (JSON.stringify(discover()) !== JSON.stringify(discovered)) throw new Error('Recorded project list changed during confirmation. Run uninstall again.');
    if (report.skills) locks.push(lockSkills(home));
    if (report.skills && JSON.stringify(recordedSkills(home)) !== JSON.stringify(report.skills))
      throw new Error('Skill configuration changed during confirmation. Run uninstall again.');
    // Lock every inspected project, including currently unconfigured ones.
    for (const project of projects) {
      const runtime = join(project.project, '.mindmux/cli'); guardPath(project.project, runtime);
      if (existsSync(join(runtime, 'write.lock'))) throw new Error(`A Brain write is active in ${project.project}. Stop active agents before uninstalling.`);
      const parent = join(project.project, '.mindmux');
      if (!existsSync(parent)) createdDirectories.unshift(parent);
      if (!existsSync(runtime)) createdDirectories.unshift(runtime);
      mkdirSync(runtime, { recursive: true, mode: 0o700 });
      locks.push(acquireProjectLock(project.project));
    }
    for (const project of projects) {
      if (JSON.stringify(inspect(project.project)) !== JSON.stringify(project)) throw new Error(`Configuration changed in ${project.project}. Run uninstall again.`);
    }
    if (installation.kind === 'global') {
      const latest = await detect({ run, manager: installation.manager });
      if (!sameInstallation(installation, latest)) throw new Error('Installation changed during confirmation. Run uninstall again.');
    }
    const results = [];
    for (const project of projects) {
      try { results.push({ project: project.project, ...await remove(project.project, project) }); }
      catch (error) { results.push({ project: project.project, status: 'failed', error: error.message }); }
    }
    report.projects = results;
    if (results.some(project => project.status === 'failed')) return { ...report, status: 'blocked' };
    if (flags['keep-cli']) return { ...report, status: 'integrations-removed' };
    for (const item of report.skills) {
      try { const result = maintainSkill(item, 'uninstall', home, true); item.state = result.state === 'forgotten' ? 'forgotten' : 'removed'; }
      catch (error) { return { ...report, status: 'blocked', warnings: [error.message] }; }
    }
    if (installation.kind !== 'global') return { ...report, status: 'manual', next: `Integrations removed. Use your original installer to remove this ${installation.kind} installation; do not install a second copy. ${NEXT}` };
    const cleaned = projects.map(project => inspect(project.project));
    if (cleaned.some(project => project.agents.length)) return { ...report, status: 'blocked', warnings: ['Project integrations reappeared after cleanup. Package was not removed.'] };
    // Revalidate again after cleanup, before deleting the owning installation.
    if (!sameInstallation(installation, await detect({ run, manager: installation.manager }))) return { ...report, status: 'blocked', warnings: ['Installation changed after cleanup. Package was not removed.'] };
    // Old/non-cooperating clients can ignore our locks; catch edits made while
    // awaiting installer detection rather than deleting a still-needed runtime.
    for (const project of cleaned) {
      if (JSON.stringify(inspect(project.project)) !== JSON.stringify(project)) return { ...report, status: 'blocked', warnings: [`Project configuration changed after cleanup: ${project.project}. Package was not removed.`] };
    }
    try {
      if (!flags.json) (dependencies.write || console.log)(`Removing @mindmux/cli with ${installation.manager}…`);
      await run(installation.manager, installation.manager === 'npm' ? ['uninstall', '-g', '@mindmux/cli'] : ['remove', '-g', '@mindmux/cli'], { timeout: 180000 });
      if (await run(installation.manager, ['root', '-g']) !== installation.globalRoot) throw new Error('Package-manager global root changed; removal could not be verified.');
      // Check the global entry as well as pnpm's resolved version directory.
      if (lstatSync(join(installation.globalRoot, '@mindmux/cli'), { throwIfNoEntry: false })) throw new Error('The global package entry still exists; removal could not be verified.');
    } catch (error) {
      return { ...report, status: 'package-failed', warnings: [`Integrations removed, but package removal failed or could not be verified: ${[error.stderr, error.stdout].filter(Boolean).join('\n').trim() || error.message}`] };
    }
    return { ...report, status: 'uninstalled', packageRemoved: true };
  } finally {
    process.removeListener('exit', release); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
    release();
  }
}

export function formatUninstall(result) {
  if (result.status === 'cancelled') return 'Uninstall cancelled. No changes were made.';
  const lines = [result.status === 'preview' ? 'MindMux uninstall preview (no changes made).' : result.status === 'uninstalled' ? '✓ MindMux CLI uninstalled.' : result.status === 'integrations-removed' ? '✓ MindMux integrations removed. CLI kept.' : result.status === 'manual' ? 'MindMux integrations removed. Manual package removal required.' : 'MindMux uninstall incomplete. Inspect the issues below; package removal was not confirmed.'];
  for (const item of result.skills || []) lines.push('• Managed Skill (' + item.state + '): ' + item.path);
  const groups = new Map();
  for (const project of result.projects) {
    const label = project.error ? `Failed: ${project.error}` : project.status || (project.agents.length ? 'Planned cleanup' : 'No managed integrations');
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(project.project);
    if (project.restoredMcp?.length) lines.push(`• Previous MCP configuration restored/planned for ${project.restoredMcp.join(', ')} in ${project.project}; review independent Cloud connections.`);
  }
  for (const [label, paths] of groups) lines.push(`\n${label}: ${paths.length} project(s)`, ...paths.slice(0, 5), ...(paths.length > 5 ? [`… and ${paths.length - 5} more (use --json for all results).`] : []));
  if (result.skipped.length) lines.push(`\nSkipped ${result.skipped.length} historical project(s); details are available with --json.`);
  for (const warning of result.warnings) lines.push(`• ${warning}`);
  lines.push(`\n${result.preserved}`, result.scope, result.next);
  return lines.join('\n');
}
