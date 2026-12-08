// Integrations must survive removal of the package manager's CLI and Node paths.
import { constants, accessSync, existsSync, lstatSync, realpathSync, mkdirSync, readdirSync, readFileSync, readlinkSync, openSync, readSync, closeSync, copyFileSync, writeFileSync, chmodSync, symlinkSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import semver from 'semver';
import { acquireProcessLock } from './process-lock.mjs';
import { homeDir, readJson, writeJson } from './storage.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(join(source, 'package.json'))).version;
export const runtimeEntry = () => join(homeDir(), 'runtime', 'mmx');
const owned = path => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()))) throw new Error(`Unsafe runtime path: ${path}`);
};
function guardBase(base) {
  owned(base);
}
function runtimeBase() {
  let parent = homeDir(), suffix = ['runtime'];
  while (!existsSync(parent)) { suffix.unshift(parent.split('/').at(-1)); parent = dirname(parent); }
  return join(realpathSync(parent), ...suffix);
}
// Only package-local files are copied. Dependency links are reconstructed inside
// the release, including pnpm's symlinked graph and multiple dependency versions.
function files(path, prefix = '') {
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    if (entry.name === 'node_modules' || entry.name === '.git') return [];
    const name = join(prefix, entry.name), full = join(path, entry.name);
    if (entry.isSymbolicLink()) {
      const target = realpathSync(full);
      if (relative(path, target).startsWith('..')) throw new Error(`Package asset escapes its directory: ${full}`);
      throw new Error(`Unsupported package asset symlink: ${full}`);
    }
    return entry.isDirectory() ? files(full, name) : entry.isFile() ? [name] : [];
  });
}
let graphCache;
function graph() {
  if (graphCache) return graphCache;
  const packages = [], seen = new Map();
  function visit(path, root = false) {
    path = realpathSync(path);
    if (seen.has(path)) return seen.get(path);
    const meta = JSON.parse(readFileSync(join(path, 'package.json')));
    const index = packages.length, node = { path, meta, edges: [], files: root
      ? ['package.json', ...['bin', 'src', 'skills', 'docs'].flatMap(dir => existsSync(join(path, dir)) ? files(join(path, dir)).map(f => join(dir, f)) : [])]
      : files(path) };
    seen.set(path, index); packages.push(node);
    const req = createRequire(join(path, 'package.json'));
    const dependencies = { ...meta.peerDependencies, ...meta.dependencies, ...meta.optionalDependencies };
    for (const name of Object.keys(dependencies || {}).sort()) {
      const found = req.resolve.paths(name)?.map(parent => join(parent, name)).find(candidate => existsSync(join(candidate, 'package.json')));
      if (!found) {
        if (meta.optionalDependencies?.[name] || meta.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`Cannot provision runtime: missing dependency ${name} of ${meta.name}`);
      }
      node.edges.push({ name, index: visit(found) });
    }
    return index;
  }
  visit(source, true);
  return graphCache = { packages, id: fingerprint(packages, index => packages[index].path, process.execPath), version, nodeVersion: process.version };
}
function fingerprint(packages, directory, node) {
  const hash = createHash('sha256');
  for (const [index, pkg] of packages.entries()) {
    hash.update(JSON.stringify([pkg.meta.name, pkg.meta.version, pkg.edges]));
    for (const file of pkg.files) { hash.update(file); hash.update(readFileSync(join(directory(index), file))); }
  }
  const fd = openSync(node, 'r'), chunk = Buffer.allocUnsafe(1024 * 1024);
  try { let count; while ((count = readSync(fd, chunk, 0, chunk.length, null))) hash.update(chunk.subarray(0, count)); } finally { closeSync(fd); }
  return hash.digest('hex');
}
const launcherV1 = `#!/bin/sh
# MindMux managed integration runtime v1
set -eu
base=$(CDPATH= cd -P -- "\${0%/*}" && pwd -P)
release=$(CDPATH= cd -P -- "$base/current" && pwd -P)
case "$release" in "$base"/releases/*) ;; *) echo 'MindMux runtime is invalid. Run mmx update --refresh-integrations.' >&2; exit 1 ;; esac
exec "$release/node" "$release/package/bin/mmx.mjs" "$@"
`;
const launcherText = `#!/bin/sh
# MindMux managed integration runtime v2
set -eu
recover() {
  printf '%s\n' 'MindMux integration runtime is unavailable. From a connected project, run mmx update --refresh-integrations, then restart your agent.' >&2
  exit 1
}
base=$(CDPATH= cd -P -- "\${0%/*}" 2>/dev/null && pwd -P) || recover
release=$(CDPATH= cd -P -- "$base/current" 2>/dev/null && pwd -P) || recover
case "$release" in "$base"/releases/*) ;; *) recover ;; esac
[ -f "$release/node" ] && [ -x "$release/node" ] && [ -f "$release/package/bin/mmx.mjs" ] && [ -r "$release/package/bin/mmx.mjs" ] || recover
exec "$release/node" "$release/package/bin/mmx.mjs" "$@"
`;
const knownLauncher = text => text === launcherText || text === launcherV1;
// Replace executable bytes atomically: there is no transient non-executable
// launcher and only exact, recognized owned versions can be upgraded.
function installLauncher() {
  const path = runtimeEntry(); owned(path);
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  if (previous !== undefined && !knownLauncher(previous)) throw new Error('Unknown runtime launcher. Preserve it before retrying installation.');
  if (previous === launcherText) { chmodSync(path, 0o700); return; }
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, launcherText, { mode: 0o700 }); chmodSync(temp, 0o700); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}
// Validate both bytes and dependency-link topology, not just files imported by
// --version. Stored inventories contain relative package-local paths only.
function verifyRelease(release, manifest) {
  if (manifest.id !== release.split('/').at(-1) || manifest.schema !== 2 || manifest.validation !== 'mcp-brain-v1' || !Array.isArray(manifest.packages) || !manifest.packages.length) return false;
  const local = name => typeof name === 'string' && name.length > 0 && !name.includes('\\') && !name.split('/').some(part => !part || part === '.' || part === '..');
  const directory = index => index === 0 ? join(release, 'package') : join(release, 'packages', String(index));
  const checked = new Set();
  const regular = path => {
    for (let current = path; current !== dirname(release); current = dirname(current)) {
      if (checked.has(current)) break;
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new Error(`Unexpected runtime asset symlink: ${current}`);
      checked.add(current);
    }
  };
  try {
    regular(join(release, 'node'));
    accessSync(join(release, 'node'), constants.X_OK);
    for (const [index, pkg] of manifest.packages.entries()) {
      if (!pkg.meta || !Array.isArray(pkg.files) || !Array.isArray(pkg.edges)) return false;
      for (const file of pkg.files) { if (!local(file)) return false; regular(join(directory(index), file)); }
      for (const edge of pkg.edges) {
        if (!local(edge.name) || !Number.isInteger(edge.index) || edge.index < 0 || edge.index >= manifest.packages.length) return false;
        const link = join(directory(index), 'node_modules', edge.name);
        regular(dirname(link));
        if (!lstatSync(link).isSymbolicLink() || readlinkSync(link) !== relative(dirname(link), directory(edge.index))) return false;
      }
    }
    return fingerprint(manifest.packages, directory, join(release, 'node')) === manifest.contentId;
  } catch { return false; }
}
export function inspectRuntime() {
  const base = runtimeBase();
  try {
    if (!existsSync(join(base, 'current'))) return { installed: false, ready: false, managementVersion: version };
    guardBase(base); owned(join(base, 'mmx')); owned(join(base, 'releases'));
    const target = realpathSync(join(base, 'current'));
    if (dirname(target) !== join(base, 'releases')) throw new Error('Runtime current link escapes releases.');
    const manifest = readJson(join(target, 'manifest.json'), {});
    accessSync(join(target, 'node'), constants.X_OK); accessSync(runtimeEntry(), constants.X_OK);
    const ready = manifest.id === target.split('/').at(-1) && verifyRelease(target, manifest)
      && existsSync(join(target, 'node')) && existsSync(join(target, 'package/bin/mmx.mjs'))
      && knownLauncher(readFileSync(join(base, 'mmx'), 'utf8'));
    return { installed: true, ready, managementVersion: version, version: manifest.version, contentId: manifest.contentId || manifest.id, nodeVersion: manifest.nodeVersion };
  } catch (error) { return { installed: true, ready: false, managementVersion: version, error: error.message }; }
}
export function launcherPresent(saved) {
  if (saved?.command === runtimeEntry()) return inspectRuntime().ready;
  return Boolean(saved?.command && existsSync(saved.command) && saved.args?.[0] && existsSync(saved.args[0]));
}
export function ensureRuntime() {
  const base = runtimeBase(); guardBase(base);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  owned(join(base, 'releases')); mkdirSync(join(base, 'releases'), { mode: 0o700, recursive: true });
  owned(join(base, 'mmx'));
  if (existsSync(join(base, 'mmx')) && !knownLauncher(readFileSync(join(base, 'mmx'), 'utf8'))) throw new Error('Unknown runtime launcher. Preserve it before retrying installation.');
  if (existsSync(runtimeEntry())) chmodSync(runtimeEntry(), 0o700);
  const current = join(base, 'current'), currentInfo = lstatSync(current, { throwIfNoEntry: false });
  if (currentInfo && (!currentInfo.isSymbolicLink() || dirname(resolve(base, readlinkSync(current))) !== join(base, 'releases'))) throw new Error('Unknown runtime current entry. Preserve it before retrying installation.');
  const lock = join(base, 'install.lock');
  const cleanup = acquireProcessLock(lock, { recoverEmpty: true });
  if (!cleanup) throw new Error('Runtime installation is active. Retry after it finishes.');
  process.once('exit', cleanup);
  let stage;
  try {
    const active = inspectRuntime();
    if (active.ready && semver.valid(active.version) && semver.gt(active.version, version)) {
      installLauncher(); return active;
    }
    const plan = graph();
    if (active.ready && active.contentId === plan.id) {
      installLauncher(); return active;
    }
    let id = plan.id, release = join(base, 'releases', id), reusable = false;
    if (existsSync(release)) {
      owned(release);
      try { reusable = verifyRelease(release, readJson(join(release, 'manifest.json'), {})); if (!reusable) throw new Error('Invalid release'); }
      catch { id = `${plan.id}-${randomUUID()}`; release = join(base, 'releases', id); }
    }
    if (!reusable) {
      stage = join(base, 'releases', `.staging-${randomUUID()}`); mkdirSync(stage, { mode: 0o700 });
      copyFileSync(process.execPath, join(stage, 'node'), constants.COPYFILE_FICLONE); chmodSync(join(stage, 'node'), 0o700);
      const dest = index => index === 0 ? join(stage, 'package') : join(stage, 'packages', String(index));
      for (const [index, pkg] of plan.packages.entries()) {
        for (const file of pkg.files) {
          const target = join(dest(index), file); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          copyFileSync(join(pkg.path, file), target, constants.COPYFILE_FICLONE); chmodSync(target, statSync(join(pkg.path, file)).mode & 0o700);
        }
        for (const edge of pkg.edges) {
          const link = join(dest(index), 'node_modules', edge.name); mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
          symlinkSync(relative(dirname(link), dest(edge.index)), link);
        }
      }
      if (fingerprint(plan.packages, dest, join(stage, 'node')) !== plan.id) throw new Error('Runtime source changed during installation. Retry with a complete CLI installation.');
      probe(stage);
      writeJson(join(stage, 'manifest.json'), { schema: 2, id, contentId: plan.id, version: plan.version, nodeVersion: plan.nodeVersion,
        validation: 'mcp-brain-v1', packages: plan.packages.map(pkg => ({ meta: { name: pkg.meta.name, version: pkg.meta.version }, files: pkg.files, edges: pkg.edges })) });
      renameSync(stage, release); stage = undefined;
    }
    // Capture one complete generation before exec; active processes keep their
    // immutable release. Do not garbage-collect previous releases here.
    installLauncher();
    const link = join(base, `.current-${randomUUID()}`);
    symlinkSync(join('releases', id), link);
    try { renameSync(link, join(base, 'current')); } finally { rmSync(link, { force: true }); }
    return inspectRuntime();
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
    process.removeListener('exit', cleanup); cleanup();
  }
}
function probe(release, expectedVersion = version) {
  const imports = `await import(process.argv[1]); const b = await import(process.argv[2]); await import('node:url').then(u => import(u.pathToFileURL(b.brainPackage + '/skills/brain-page/lib/brain.mjs').href)); console.log('runtime-imports-ok');`;
  const checks = [[join(release, 'package/bin/mmx.mjs'), '--version'], [join(release, 'package/bin/mmx.mjs'), '--skill'],
    ['--input-type=module', '-e', imports, join(release, 'package/src/mcp-server.mjs'), join(release, 'package/src/brain.mjs')],
    [join(release, 'package/src/runtime-probe.mjs')]];
  for (const args of checks) {
    const result = spawnSync(join(release, 'node'), args, {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, PATH: '', MINDMUX_HOME: homeDir() }, maxBuffer: 2 * 1024 * 1024,
    });
    if (result.status !== 0 || !result.stdout.trim() || (args.at(-1) === '--version' && result.stdout.trim() !== expectedVersion)) throw new Error(`Runtime verification failed (${args[0]}): ${result.error?.message || result.stderr || 'unexpected output'}`);
  }
}
