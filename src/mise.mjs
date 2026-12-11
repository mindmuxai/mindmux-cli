import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { parse } from 'smol-toml';
import semver from 'semver';

const TOOL = 'npm:@mindmux/cli';
const PACKAGE = '@mindmux/cli';
const defaultRun = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = execFile(command, args, {
    timeout: 15000, maxBuffer: 2 * 1024 * 1024, ...options, encoding: 'utf8',
  }, (error, stdout, stderr) => {
    if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
    else resolve(stdout.trim());
  });
  child.stdin?.end();
});
const canonical = path => { try { return realpathSync(path); } catch { return undefined; } };
const within = (path, root) => { const rel = relative(root, path); return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel); };
function dataFile(path, toml = false) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid mise metadata file.');
  const text = readFileSync(path, 'utf8');
  return toml ? parse(text) : JSON.parse(text);
}
function findHint(packageRoot) {
  // Metadata is only an ownership hint. It never supplies an executable or args.
  for (let dir = packageRoot; dirname(dir) !== dir; dir = dirname(dir)) {
    for (const [name, key] of [['.mise.backend.toml', 'short'], ['.mise-install.toml', 'requested_as']]) {
      try {
        const data = dataFile(join(dir, name), true);
        if (data[key] === TOOL || (typeof data[key] === 'string' && data[key].startsWith(TOOL + '@'))) return true;
      } catch { /* Continue looking; authoritative mise JSON must confirm ownership. */ }
    }
  }
  return false;
}
function locateMise(env) {
  for (const part of (env.PATH || '').split(delimiter)) {
    // Ignore relative PATH entries: the project cannot nominate an executable.
    if (!isAbsolute(part)) continue;
    const path = canonical(join(part, process.platform === 'win32' ? 'mise.exe' : 'mise'));
    if (!path) continue;
    try { if (!lstatSync(path).isFile()) continue; accessSync(path, constants.X_OK); return path; } catch { /* Try next PATH entry. */ }
  }
}
function rows(text) {
  const value = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error('Unsupported mise ls JSON response.');
  return value.filter(row => row && typeof row === 'object' && !Array.isArray(row));
}
function installedPackage(row, expectedRoot) {
  if (row.installed !== true || !semver.valid(row.version) || typeof row.install_path !== 'string' || !isAbsolute(row.install_path)) return;
  const installRoot = canonical(row.install_path);
  if (!installRoot || !within(expectedRoot, installRoot)) return;
  const pkg = dataFile(join(expectedRoot, 'package.json'));
  if (pkg.name !== PACKAGE || pkg.version !== row.version) return;
  if (pkg.bin?.mmx !== 'bin/mmx.mjs') return;
  return { version: row.version, installRoot, path: expectedRoot, requested: row.requested_version, source: row.source };
}
const manual = (path, command, reason) => ({ kind: 'mise', manager: 'mise', tool: TOOL, path, command, manual: true, reason });

/** Detect mise from the actual package script path, never from inherited MISE_* variables. */
export async function detectMiseInstallation({ packageRoot, run = defaultRun, env = process.env } = {}) {
  const path = packageRoot && canonical(packageRoot);
  if (!path || !findHint(path)) return;
  const command = locateMise(env);
  if (!command) return manual(path, undefined, 'Mise owns this installation but its executable is unavailable. Run mise upgrade, then mmx update --refresh-integrations.');
  try {
    const all = rows(await run(command, ['ls', TOOL, '--json']));
    const match = all.map(row => installedPackage(row, path)).filter(Boolean);
    if (match.length !== 1) return manual(path, command, 'Mise metadata could not be confirmed against this package installation. Use the original installer, then mmx update --refresh-integrations.');
    const globals = rows(await run(command, ['ls', '--global', TOOL, '--json']));
    const globalMatches = globals.map(row => installedPackage(row, path)).filter(Boolean);
    if (globalMatches.length !== 1 || globals.length !== 1) return manual(path, command, 'This mise installation is not the single globally requested CLI version. Update its project request with mise, then run mmx update --refresh-integrations. Project version requests are never changed automatically.');
    return { kind: 'mise', manager: 'mise', tool: TOOL, command, ...globalMatches[0], manual: false };
  } catch (error) {
    return manual(path, command, `Mise ownership verification failed: ${error.message}. Use mise to update, then run mmx update --refresh-integrations.`);
  }
}

/** The manager decides the eligible release; npm's latest tag is not authoritative here. */
export async function miseUpdateInfo(installation, { run = defaultRun, current = installation.version } = {}) {
  const base = { current, manager: 'mise', policy: 'mise global version request, release age, lock and package safety policies', requested: installation.requested };
  if (installation.manual) return { ...base, available: false, latest: current, manual: true, reason: installation.reason };
  const value = JSON.parse(await run(installation.command, ['outdated', '--global', TOOL, '--json']));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported mise outdated JSON response.');
  const row = value[TOOL];
  if (!row) return { ...base, available: false, latest: current, policyLimited: true };
  if (row.name !== TOOL || !semver.valid(row.latest) || !semver.valid(row.current) || row.current !== installation.version || typeof row.requested !== 'string') throw new Error('Mise update metadata does not match the confirmed installation. Rerun mmx update.');
  return { ...base, requested: row.requested, latest: row.latest, available: semver.gt(row.latest, current), policyLimited: true };
}

export async function upgradeMise(installation, { run = defaultRun, root, env = process.env, latest } = {}) {
  if (installation.manual || !installation.command) throw new Error(installation.reason || 'Mise installation needs manual verification.');
  const checked = await detectMiseInstallation({ packageRoot: installation.path, run, env });
  if (checked?.manual || checked?.command !== installation.command || checked?.installRoot !== installation.installRoot || checked?.version !== installation.version || checked?.requested !== installation.requested) throw new Error('Mise installation changed during confirmation. Rerun mmx update.');
  const before = await miseUpdateInfo(checked, { run });
  if (!before.available || (latest && before.latest !== latest)) throw new Error('Mise update eligibility changed. Rerun mmx update; no version request was changed.');
  // No --bump, --prune, npm fallback, policy overrides or configuration writes.
  await run(installation.command, ['upgrade', '--global', TOOL], { cwd: root, timeout: 180000 });
  const globalRows = rows(await run(installation.command, ['ls', '--global', TOOL, '--json'], { cwd: root }));
  if (globalRows.length !== 1 || globalRows[0].version !== before.latest || globalRows[0].installed !== true) throw new Error('Mise upgrade completed but its globally requested version could not be verified. Run mmx update --refresh-integrations using the newly installed CLI.');
  const row = globalRows[0];
  const installRoot = canonical(row.install_path);
  if (!installRoot) throw new Error('Mise upgrade installation directory is unavailable.');
  const packageMatches = ['node_modules/@mindmux/cli', 'lib/node_modules/@mindmux/cli']
    .map(suffix => canonical(join(installRoot, suffix))).filter(Boolean)
    .map(path => installedPackage(row, path)).filter(Boolean);
  if (packageMatches.length !== 1) throw new Error('Mise installed package identity or version could not be verified. No post-install integration refresh was attempted.');
  const spec = `${TOOL}@${row.version}`;
  const executable = canonical((await run(installation.command, ['which', '--tool', spec, 'mmx'], { cwd: root })).trim());
  if (!executable || !within(executable, installRoot)) throw new Error('Mise resolved mmx outside its verified installation. No post-install integration refresh was attempted.');
  // `which` may point to a shell shim, so invoke through mise rather than Node.
  const version = (await run(installation.command, ['exec', spec, '--', 'mmx', '--version'], { cwd: root })).trim();
  if (version !== row.version) throw new Error('Mise executed a different CLI version. No post-install integration refresh was attempted.');
  return { installedVersion: version, manager: 'mise', installRoot, exec: { command: installation.command, argsPrefix: ['exec', spec, '--', 'mmx'] } };
}
