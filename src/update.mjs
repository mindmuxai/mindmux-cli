import { CliError } from './errors.mjs';
import { acquireProcessLock } from './process-lock.mjs';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import semver from 'semver';
import { homeDir, readJson, writeJson } from './storage.mjs';
import { updateProjects, refreshUpdateProjects } from './update-projects.mjs';
import { VERSION } from './version.mjs';
import { createSetupPrompts } from './prompts.mjs';
import { inspectHookOwnership, AGENTS } from './integrations.mjs';
import { guardPath, hostState } from './host-config.mjs';
import { detectMiseInstallation, miseUpdateInfo, upgradeMise } from './mise.mjs';

const PACKAGE = '@mindmux/cli';
const REGISTRY = 'https://registry.npmjs.org';
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd: homedir(), timeout: 5000, maxBuffer: 2 * 1024 * 1024, ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
      else resolve(stdout.trim());
    });
    // Installers must fail or finish without waiting for unavailable terminal input.
    child.stdin?.end();
  });
}
const canonical = path => { try { return realpathSync(path); } catch { return undefined; } };

export async function detectInstallation({ packageRoot = PACKAGE_ROOT, run = runCommand, manager } = {}) {
  if (manager && !['npm', 'pnpm', 'mise'].includes(manager)) throw new Error('--manager must be npm, pnpm or mise.');
  const current = canonical(packageRoot);
  if (existsSync(join(packageRoot, '.git')) || !current?.includes('/node_modules/')) return { kind: 'source', path: current || packageRoot };
  const mise = await detectMiseInstallation({ packageRoot, run });
  if (mise) return manager && manager !== 'mise' ? { ...mise, manual: true, reason: 'Mise owns this installation; the selected package manager cannot update it. Use --manager mise.' } : mise;
  if (manager === 'mise') return { kind: 'unknown', path: current, reason: 'Mise ownership could not be verified. Use the original installer, then mmx update --refresh-integrations.' };
  const matches = [];
  for (const name of ['npm', 'pnpm']) {
    try {
      const root = await run(name, ['root', '-g']);
      const candidate = join(root, PACKAGE);
      if (canonical(candidate) === current) matches.push({ kind: 'global', manager: name, globalRoot: root, path: current });
    } catch { /* An unavailable manager is not evidence that it owns this installation. */ }
  }
  const selected = manager ? matches.filter(match => match.manager === manager) : matches;
  if (selected.length === 1) return selected[0];
  if (matches.length) return { kind: 'unknown', path: current, reason: manager ? 'The selected manager does not own this installation.' : 'Both managers resolve to this installation. Use --manager npm or --manager pnpm.' };
  return { kind: 'local', path: current, reason: 'Not owned by an available npm/pnpm global installation. Update the project dependency or source installation with its original installer.' };
}

async function latestRelease(fetcher, timeout) {
  const response = await fetcher(`${REGISTRY}/@mindmux%2fcli/latest`, { signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`Update check failed (HTTP ${response.status}). Try mmx update --check again later.`);
  const data = await response.json();
  if (data.name !== PACKAGE || !semver.valid(data.version) || semver.prerelease(data.version)) throw new Error('Registry returned invalid stable release metadata.');
  const node = data.engines?.node || '*';
  if (!semver.validRange(node)) throw new Error('Registry returned an invalid Node.js requirement.');
  return { latest: data.version, node };
}
export async function checkUpdate({ current = VERSION, fetcher = fetch, now = Date.now(), cachePath = join(homeDir(), 'update-check.json'), force = false, timeout = 15_000 } = {}) {
  let cache = {};
  try { cache = readJson(cachePath, {}); } catch { /* A bad optional cache must not block the CLI. */ }
  if (!force && Number.isFinite(cache.checkedAt) && now >= cache.checkedAt && now - cache.checkedAt < DAY) {
    if (cache.error) return { current, available: false, cached: true };
    if (semver.valid(cache.latest) && !semver.prerelease(cache.latest) && semver.validRange(cache.node)) return { current, latest: cache.latest, node: cache.node, available: semver.gt(cache.latest, current), cached: true };
  }
  try {
    const release = await latestRelease(fetcher, timeout);
    try { writeJson(cachePath, { checkedAt: now, ...release }); } catch { /* Cache writes are best effort. */ }
    return { current, ...release, available: semver.gt(release.latest, current), cached: false };
  } catch (error) {
    try { writeJson(cachePath, { checkedAt: now, error: true }); } catch { /* Do not mask the network error. */ }
    if (error.name === 'TimeoutError') {
      throw new CliError('UPDATE_CHECK_TIMEOUT', 'npm version check timed out after ' + timeout + ' ms.', {
        retryable: true, next: 'Check registry connectivity and retry mmx update --check. No installation started.', cause: error,
      });
    }
    throw error;
  }
}

export async function notifyUpdate({ argv = process.argv.slice(2), stdin = process.stdin, stderr = process.stderr, env = process.env, check = checkUpdate } = {}) {
  if (argv.some(arg => arg === '--support' || arg.startsWith('--support='))) return;
  if (!stdin.isTTY || !stderr.isTTY || env.CI || env.NO_UPDATE_NOTIFIER || env.MINDMUX_NO_UPDATE_CHECK || argv.some(arg => ['--json', '--help', '--version', '--skill', '--yes', '--non-interactive', '-agent'].includes(arg))) return;
  // Only these exact human-facing commands may contact the registry or print notices.
  const commands = [...argv];
  while (commands[0] === '--project' || commands[0]?.startsWith('--project=')) {
    if (commands.shift() === '--project') commands.shift();
  }
  if (commands.length && !['setup', 'status', 'doctor'].includes(commands[0])) return;
  try {
    const result = await check({ timeout: 800 });
    if (result.available) stderr.write(`\nUpdate available: ${result.current} → ${result.latest}\nRun mmx update to upgrade.\n\n`);
  } catch { /* Passive checks are never command failures. */ }
}

// Nonzero exit can still carry a complete per-project refresh report. Preserve
// only the expected shape, and always retain execution failure separately.
function failedRefreshReport(error, retry) {
  let report;
  try { report = JSON.parse(error.stdout); } catch { return; }
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(report) || typeof report.refreshed !== 'boolean' || !Array.isArray(report.projects)
    || !report.projects.every(item => object(item) && typeof item.project === 'string' && typeof item.refreshed === 'boolean')
    || !Array.isArray(report.warnings) || !report.warnings.every(item => typeof item === 'string')) return;
  const warning = 'Refresh subprocess did not complete successfully. Per-project results are retained; resolve failures and rerun ' + retry + '.';
  return { ...report, warnings: [...report.warnings, warning], execution: {
    succeeded: false,
    ...(Number.isInteger(error.code) || typeof error.code === 'string' ? { exitCode: error.code } : {}),
    ...(typeof error.signal === 'string' ? { signal: error.signal } : {}),
    interrupted: Boolean(error.killed || error.signal),
  } };
}

function hasLegacyConnections(plan, home) {
  const entry = join(home, 'runtime', 'mmx');
  for (const project of plan.projects) {
    const setup = join(project, '.mindmux/cli/setup.json');
    const integrations = join(project, '.mindmux/cli/integrations.json');
    guardPath(project, setup); guardPath(project, integrations);
    const agents = readJson(setup, {}).agents || {};
    if (Object.values(agents).some(record => record?.installed?.command !== entry)) return true;
    const hooks = readJson(integrations, {});
    if (Object.values(hooks).some(record => record?.runtime !== true || record?.bin !== entry)) return true;
    // Receipts can still point at runtime after a user repairs or rolls back
    // the actual config. Inspect only recorded agents using ownership-aware APIs.
    for (const agent of [...new Set([...Object.keys(hooks), ...Object.keys(agents)])].filter(agent => AGENTS.includes(agent))) {
      const state = inspectHookOwnership(project, agent);
      if (state.relocated.length || state.conflicts.length) return true;
    }
    for (const agent of Object.keys(agents).filter(agent => ['claude-code', 'codex'].includes(agent))) {
      if (hostState(project, agent).entry?.command !== entry) return true;
    }
  }
  return false;
}

export async function update(root, flags = {}, dependencies = {}) {
  if (flags.manager && !['npm', 'pnpm', 'mise'].includes(flags.manager)) throw new Error('--manager must be npm, pnpm or mise.');
  const run = dependencies.run || runCommand;
  const retry = 'mmx update --refresh-integrations' + (flags['no-skill'] ? ' --no-skill' : '') + (flags['non-interactive'] ? ' -agent' : '');
  const current = dependencies.current || VERSION;
  // Metadata-only probing is cheap for ordinary npm/source installations.
  // Already-current and check-only commands never need npm/pnpm ownership probes.
  let installation = await (dependencies.detectMise || detectMiseInstallation)({ packageRoot: PACKAGE_ROOT, run });
  if (installation && flags.manager && flags.manager !== 'mise') installation = { ...installation, manual: true, reason: 'Mise owns this installation; use --manager mise or its original installer.' };
  const report = installation?.kind === 'mise'
    ? await (dependencies.miseInfo || miseUpdateInfo)(installation, { run, current })
    : await (dependencies.check || checkUpdate)({ force: true, current });
  if (flags.check) return report.manual ? { ...report, status: 'manual', installation, message: installation.reason } : { ...report, status: report.available ? 'available' : 'current' };
  if (report.available && !installation) installation = await (dependencies.detect || detectInstallation)({ run, manager: flags.manager });
  const manual = installation && (installation.manual || !['global', 'mise'].includes(installation.kind));
  if (!report.available || manual) {
    const lock = join(dependencies.home || homeDir(), 'update.lock');
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
    const release = acquireProcessLock(lock);
    if (!release) throw new Error('Another update is active. Wait for it to finish before refreshing connections.');
    process.once('exit', release);
    try {
      const refresh = await (dependencies.refresh || refreshUpdateProjects)(root, { allProjects: true, home: dependencies.home || homeDir(), ...(flags['no-skill'] ? { noSkill: true } : {}) });
      const needsInstaller = manual && (report.available || installation.manual);
      return { ...report, status: needsInstaller ? 'manual' : 'current', ...(needsInstaller ? { installation, message: installation.kind === 'source' ? 'Source installation detected. Update your checkout and reinstall using your original source-install workflow; local changes were not modified.' : installation.reason } : {}), refresh, warnings: refresh.warnings || [],
        next: refreshNext(refresh, retry) };
    } finally { process.removeListener('exit', release); release(); }
  }
  if (report.node && !semver.satisfies(process.versions.node, report.node)) throw new Error(`MindMux ${report.latest} requires Node.js ${report.node}. Upgrade Node.js first.`);
  const plan = (dependencies.projects || updateProjects)(root, { allProjects: true, home: dependencies.home || homeDir() });
  if (!flags.yes) {
    if (flags['non-interactive']) return { ...report, status: 'input_required', step: 'confirm_update', projects: plan.projects,
      next: 'Confirm the package upgrade and integration refresh with the user. Preserve options and add --yes to mmx update -agent.' };
    if (!dependencies.prompts && !(process.stdin.isTTY && process.stderr.isTTY)) throw new Error('Run mmx update in an interactive terminal, or pass --yes.');
    const confirmed = await (dependencies.prompts || createSetupPrompts()).confirm(`Update MindMux ${current} → ${report.latest} using ${installation.manager}? Check ${plan.projects.length} project ${plan.projects.length === 1 ? 'directory' : 'directories'} and refresh managed connections:\n${projectPreview(plan.projects)}`);
    if (!confirmed) return { ...report, status: 'cancelled' };
  }
  const lock = join(dependencies.home || homeDir(), 'update.lock');
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const releaseLock = acquireProcessLock(lock);
  if (!releaseLock) throw new Error('Another update is active. Retry after it finishes; an unowned legacy lock requires inspection.');
  process.once('exit', releaseLock);
  try {
    let premigration;
    try {
      if (hasLegacyConnections(plan, dependencies.home || homeDir())) {
        // Save the currently runnable CLI and Node before its installer can
        // remove either. Only recorded connections enter the ownership checks.
        premigration = await (dependencies.refresh || refreshUpdateProjects)(root, { allProjects: true, home: dependencies.home || homeDir(), plan, skipSkills: true });
      }
    } catch (error) {
      premigration = { refreshed: false, projects: [], warnings: [`Legacy integration preparation failed: ${error.message}`] };
    }
    if (premigration && (premigration.warnings?.length || premigration.projects?.some(project => project.error || project.status === 'failed'))) {
      return { ...report, status: 'manual', installation, premigration, refresh: premigration,
        message: 'Update was not installed because legacy connections could not be safely migrated before package replacement.',
        warnings: premigration.warnings || [], next: 'Resolve the project errors with mmx doctor --fix or ' + retry + ', then retry the original update command. The package installer was not run.' };
    }
    let installedVersion, nextExec;
    if (installation.kind === 'mise') {
      if (!flags.json) (dependencies.write || console.log)(`Installing MindMux ${report.latest} with mise…`);
      const result = await (dependencies.miseUpgrade || upgradeMise)(installation, { run, root, latest: report.latest });
      installedVersion = result.installedVersion;
      nextExec = result.exec;
      if (installedVersion !== report.latest || !nextExec || typeof nextExec.command !== 'string' || !Array.isArray(nextExec.argsPrefix)) throw new Error('Mise version verification failed. No post-install integration refresh was attempted.');
    } else {
      // Revalidate immediately before installing, including an explicit manager selection.
      const latestDetection = await (dependencies.detect || detectInstallation)({ run, manager: installation.manager });
      if (latestDetection.kind !== 'global' || latestDetection.path !== installation.path || latestDetection.globalRoot !== installation.globalRoot) throw new Error('Installation changed during confirmation. Rerun mmx update.');
      const args = installation.manager === 'npm' ? ['install', '-g'] : ['add', '-g'];
      const command = [...args, `${PACKAGE}@${report.latest}`, `--registry=${REGISTRY}`];
      if (!flags.json) (dependencies.write || console.log)(`Installing MindMux ${report.latest} with ${installation.manager}…`);
      try { await run(installation.manager, command, { timeout: 180000 }); }
      catch (error) { throw new Error(`Update installation failed: ${[error.stderr, error.stdout].filter(Boolean).join('\n').trim() || error.message}. No post-install integration refresh was attempted. Check permissions or your package-manager setup and retry; mmx does not invoke sudo.`); }
      const globalRoot = await run(installation.manager, ['root', '-g']);
      if (globalRoot !== installation.globalRoot) throw new Error('The package-manager global directory changed during installation. Check your installation before refreshing project connections.');
      const newBin = join(globalRoot, PACKAGE, 'bin/mmx.mjs');
      installedVersion = await run(process.execPath, [newBin, '--version']);
      if (installedVersion !== report.latest) throw new Error(`Package installation finished but version verification failed (expected ${report.latest}, received ${installedVersion}). Rerun mmx update --check and inspect your installation.`);
      nextExec = { command: process.execPath, argsPrefix: [newBin] };
    }
    const warnings = [];
    let refresh;
    try {
      refresh = JSON.parse(await run(nextExec.command, [...nextExec.argsPrefix, '--project', root, 'update', '--refresh-integrations', '--json', '--all-projects', ...(flags['no-skill'] ? ['--no-skill'] : [])], { timeout: 30000 }));
      warnings.push(...(refresh.warnings || []));
    } catch (error) {
      refresh = failedRefreshReport(error, retry);
      if (refresh) warnings.push(...refresh.warnings);
      else warnings.push(`CLI updated, but project connections could not be refreshed: ${error.message}. Run ${retry}; inspect per-project conflicts with mmx doctor.`);
    }
    try {
      const pathVersion = await run('mmx', ['--version']);
      if (pathVersion !== report.latest) warnings.push(`Your shell resolves mmx ${pathVersion}, not ${report.latest}. Check PATH for multiple installations.`);
    } catch { warnings.push('Could not verify mmx on PATH. Check PATH or reopen your terminal.'); }
    return { ...report, status: 'updated', manager: installation.manager, installedVersion, ...(premigration ? { premigration } : {}), refresh, warnings,
      next: refresh ? refreshNext(refresh, retry) : 'Resolve the refresh warning, then run ' + retry + '.' };
  } finally { process.removeListener('exit', releaseLock); releaseLock(); }
}

export function formatUpdate(report) {
  if (report.status === 'cancelled') return 'Update cancelled.';
  if (report.status === 'manual') return `${report.message}\nCurrent installation: ${report.installation.path}\nSee docs/installation.md for the original installation workflow.${formatRefresh(report)}${(report.warnings || []).map(warning => `\n• ${warning}`).join('')}${report.next ? `\n\n${report.next}` : ''}`;
  if (report.status === 'current') return `${report.manager === 'mise' ? `MindMux ${report.current} has no newer release eligible under mise's global version request and policies.` : `MindMux ${report.current} is up to date (latest stable: ${report.latest}).`}${formatRefresh(report)}${(report.warnings || []).map(warning => `\n• ${warning}`).join('')}${report.next ? `\n\n${report.next}` : ''}`;
  if (report.status === 'available') return `Update available: ${report.current} → ${report.latest}\nRun mmx update to upgrade.`;
  return `\n✓ Updated MindMux to ${report.installedVersion}.${formatRefresh(report)}\n${report.warnings.map(warning => `\n• ${warning}`).join('')}\n\n${report.next}`;
}

function projectPreview(projects) {
  const visible = projects.slice(0, 5).map(project => `  ${project}`);
  if (projects.length > 5) visible.push(`  … and ${projects.length - 5} more. Use --json for the complete results.`);
  return visible.join('\n');
}

function refreshNext(refresh, retry) {
  if (refresh.runtimeRefreshed) return 'Restart agents/MCP services using this CLI home to load the refreshed integration runtime.' + (refresh.warnings?.length ? ' Resolve the warnings above.' : '');
  if (refresh.refreshed) return 'Restart agents/MCP services in refreshed projects.' + (refresh.warnings?.length ? ' Resolve the warnings above for other projects.' : '');
  if (refresh.skills?.length) return 'Restart affected agents to load refreshed Skills.' + (refresh.warnings?.length ? ' Resolve the warnings above.' : '');
  return refresh.warnings?.length ? 'Resolve the warnings above, then run ' + retry + '.' : 'No agent restart is needed.';
}

// Shared by upgrades, already-current updates and offline integration refresh.
export function formatRefresh(report) {
  const refresh = report.refresh;
  if (!refresh) return '';
  if (!refresh.projects) return refresh.refreshed ? '\n✓ Refreshed this project’s integrations.' : '\n• No managed integrations to refresh.';
  const refreshed = refresh.projects.filter(project => project.refreshed).map(project => project.project);
  const unconfigured = [...refresh.projects.filter(project => !project.refreshed && !project.error).map(project => project.project),
    ...(refresh.skipped || []).filter(project => project.reason === 'unconfigured').map(project => project.project)];
  const missing = (refresh.skipped || []).filter(project => project.reason === 'missing').length;
  const failed = refresh.projects.filter(project => project.error).length;
  const lines = [];
  if (refresh.skills?.length) lines.push('✓ Refreshed ' + refresh.skills.length + ' Skill installation(s). Restart affected agents.');
  if (refresh.runtimeRefreshed) lines.push(`✓ Refreshed integration runtime to ${refresh.runtimeVersion}. Restart agents/MCP services using this CLI home.`);
  if (refreshed.length) lines.push(`✓ Refreshed integrations in ${refreshed.length} ${refreshed.length === 1 ? 'project' : 'projects'}:\n${projectPreview(refreshed)}`);
  if (unconfigured.length) lines.push(`• No managed integrations in ${unconfigured.length} ${unconfigured.length === 1 ? 'project' : 'projects'}; no changes needed:\n${projectPreview(unconfigured)}`);
  if (missing) lines.push(`• Skipped ${missing} missing recorded ${missing === 1 ? 'project' : 'projects'}. Details are available with --json.`);
  if (failed) lines.push(`• ${failed} ${failed === 1 ? 'project' : 'projects'} could not be refreshed. See the warnings below.`);
  if (!lines.length) lines.push('• No managed integrations to refresh.');
  return '\n' + lines.join('\n');
}
