// Opt-in network regression. Real published legacy package and real npm/pnpm
// installs; all packages, homes, projects and Node copies live under a temp dir.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, cpSync, symlinkSync, copyFileSync, chmodSync, readFileSync, writeFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse } from 'smol-toml';
const exec = promisify(execFile), source = fileURLToPath(new URL('..', import.meta.url));
const managers = process.argv.slice(2);
if (!managers.length) managers.push('npm', 'pnpm');
if (managers.some(name => !['npm', 'pnpm'].includes(name))) throw new Error('Usage: node scripts/verify-update.mjs [npm] [pnpm]');
const dir = realpathSync(mkdtempSync(join(tmpdir(), "mmx runtime upgrade 'quoted' "))), cache = join(dir, 'cache'), reports = [];
async function command(bin, args, env = process.env, cwd = dir, options = {}) {
  try { return (await exec(bin, args, { cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024, ...options })).stdout.trim(); }
  catch (e) { throw new Error(`${bin} ${args.join(' ')}: ${e.stderr || e.stdout || e.message}`); }
}
console.log(`Isolated regression directory: ${dir}`);
const packEnv = { ...process.env, npm_config_cache: cache };
const oldPack = JSON.parse(await command('npm', ['pack', '@mindmux/cli@0.1.11', '--json', '--pack-destination', dir, '--registry=https://registry.npmjs.org'], packEnv));
const packs = { old: join(dir, oldPack[0].filename) };
for (const [label, version] of [['new', '0.1.19'], ['external', '0.1.20']]) {
  const root = join(dir, label); mkdirSync(root);
  for (const file of ['bin', 'src', 'skills', 'docs', 'README.md', 'LICENSE', 'package.json']) cpSync(join(source, file), join(root, file), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'))); pkg.version = version; writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  const packed = JSON.parse(await command('npm', ['pack', '--json', '--pack-destination', dir], packEnv, root)); packs[label] = join(dir, packed[0].filename);
}
const pnpm = managers.includes('pnpm') ? await command('/usr/bin/which', ['pnpm']) : undefined;
for (const manager of managers) {
  console.log(`${manager}: installing published 0.1.11…`);
  const prefix = join(dir, manager), binDir = join(prefix, 'bin'); mkdirSync(binDir, { recursive: true });
  const env = { ...process.env, HOME: prefix, CLAUDE_CONFIG_DIR: join(prefix, 'claude'), MINDMUX_HOME: join(prefix, 'home'), CODEX_HOME: join(prefix, 'codex'), npm_config_cache: cache, PATH: `${binDir}:${process.env.PATH}`, MINDMUX_NO_UPDATE_CHECK: '1', CI: 'true' };
  delete env.npm_config_prefix; delete env.NPM_CONFIG_PREFIX;
  if (manager === 'npm') env.npm_config_prefix = prefix;
  else { env.PNPM_HOME = binDir; env.npm_config_global_dir = join(prefix, 'global'); env.npm_config_global_bin_dir = binDir; env.npm_config_store_dir = join(prefix, 'store'); }
  const originalNode = join(prefix, 'original-node'); copyFileSync(process.execPath, originalNode); chmodSync(originalNode, 0o700);
  let legacyRefreshTimeout;
  const run = async (name, args, options = { timeout: 5000 }) => {
    if (name === process.execPath && args.includes('--refresh-integrations')) { legacyRefreshTimeout = options.timeout; assert.equal(legacyRefreshTimeout, 30000); }
    if (name === 'npm' && manager === 'pnpm' && args[0] === 'root') throw new Error('npm does not own this installation');
    if (name === 'pnpm' && manager === 'npm') throw new Error('pnpm does not own this installation');
    const actual = args.map(arg => arg === '@mindmux/cli@0.1.19' ? packs.new : arg);
    return command(name === process.execPath ? originalNode : name === 'pnpm' ? pnpm : name, actual, env, dir, options);
  };
  const install = pack => run(manager, [manager === 'npm' ? 'install' : 'add', '-g', pack, '--registry=https://registry.npmjs.org'], { timeout: 180000 });
  await install(packs.old);
  const rootDir = await run(manager, ['root', '-g']), oldPackage = realpathSync(join(rootDir, '@mindmux/cli'));
  const projects = [join(prefix, 'project'), join(prefix, 'worktree'), ...Array.from({ length: 4 }, (_, i) => join(prefix, `project-${i}`))], saved = new Map();
  await command('git', ['init', projects[0]], env);
  await command('git', ['-C', projects[0], '-c', 'user.name=Runtime Test', '-c', 'user.email=runtime@example.invalid', 'commit', '--allow-empty', '-m', 'Isolated runtime regression'], env);
  await command('git', ['-C', projects[0], 'worktree', 'add', '--detach', projects[1]], env);
  for (const project of projects) {
    mkdirSync(project, { recursive: true });
    await command(originalNode, [join(oldPackage, 'bin/mmx.mjs'), '--project', project, 'setup', '--local', '--agent', 'claude-code,codex', '--yes', '--json'], env);
    saved.set(project, readFileSync(join(project, '.mindmux/preferences.json'), 'utf8'));
    const hooksPath = join(project, '.codex/hooks.json'), hooks = JSON.parse(readFileSync(hooksPath));
    hooks.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo foreign-handler' }] }); writeFileSync(hooksPath, JSON.stringify(hooks));
  }
  // Failed first migration is attempted from an isolated candidate BEFORE the
  // global installer retires the legacy package. Existing hooks remain usable.
  const bad = join(prefix, 'failed-first-candidate'); cpSync(join(dir, 'new'), bad, { recursive: true });
  symlinkSync(join(source, 'node_modules'), join(bad, 'node_modules'));
  writeFileSync(join(bad, 'src/runtime-probe.mjs'), "throw new Error('Injected first-migration validation failure');\n");
  const firstFiles = ['.mcp.json', '.codex/config.toml', '.codex/hooks.json', '.claude/settings.local.json'];
  const firstBefore = firstFiles.map(file => readFileSync(join(projects[0], file), 'utf8'));
  let firstFailed = false;
  try { await command(originalNode, [join(bad, 'bin/mmx.mjs'), '--project', projects[0], 'setup', '--local', '--agent', 'claude-code,codex', '--yes', '--json'], env); }
  catch { firstFailed = true; }
  assert.equal(firstFailed, true); assert.equal(existsSync(join(env.MINDMUX_HOME, 'runtime/current')), false); assert.ok(existsSync(join(oldPackage, 'bin/mmx.mjs')));
  assert.deepEqual(firstFiles.map(file => readFileSync(join(projects[0], file), 'utf8')), firstBefore);
  const legacyHook = JSON.parse(readFileSync(join(projects[0], '.claude/settings.local.json'))).hooks.SessionStart[0].hooks[0].command;
  await command('/bin/sh', ['-c', `${legacyHook} <<'PAYLOAD'\n${JSON.stringify({ cwd: projects[0], session_id: 'failed-migration-old-runtime' })}\nPAYLOAD`], env);
  // Exercise the OLD release's updater, intercepting only registry metadata and
  // tarball spec. The installer, new-CLI child and migration are real processes.
  const api = await import(pathToFileURL(join(oldPackage, 'src/update.mjs')).href);
  const result = await api.update(projects[0], { yes: true, json: true }, { run, current: '0.1.11', home: env.MINDMUX_HOME,
    check: async () => ({ current: '0.1.11', latest: '0.1.19', node: '>=22', available: true }) });
  assert.equal(result.status, 'updated'); assert.deepEqual(result.warnings, []);
  assert.equal(result.refresh.projects.filter(p => p.refreshed).length, projects.length);
  const updatedPackage = realpathSync(join(rootDir, '@mindmux/cli'));
  if (oldPackage !== updatedPackage) rmSync(oldPackage, { recursive: true, force: true });
  rmSync(originalNode);
  const entry = join(env.MINDMUX_HOME, 'runtime/mmx'), minimal = { ...env, PATH: '' };
  assert.equal(await command(entry, ['--version'], minimal), '0.1.19');
  async function verify(project) {
    assert.equal(readFileSync(join(project, '.mindmux/preferences.json'), 'utf8'), saved.get(project));
    for (const file of ['.codex/config.toml', '.codex/hooks.json', '.mcp.json', '.claude/settings.local.json']) {
      const text = readFileSync(join(project, file), 'utf8'); assert.ok(text.includes('/runtime/mmx'), file); assert.ok(!text.includes('/bin/mmx.mjs'), file);
    }
    assert.equal(existsSync(join(project, 'AGENTS.md')), false); assert.equal(existsSync(join(project, 'CLAUDE.md')), false);
    assert.match(readFileSync(join(project, '.codex/hooks.json'), 'utf8'), /foreign-handler/);
    for (const file of ['.codex/hooks.json', '.claude/settings.local.json']) {
      const hooks = JSON.parse(readFileSync(join(project, file))).hooks;
      for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', ...(file.startsWith('.codex') ? ['Interrupt'] : [])]) {
        const hook = hooks[event][0].hooks[0].command;
        const payload = { session_id: `proof-${file}`, turn_id: 'one', cwd: project, prompt: 'runtime migration proof' };
        await command('/bin/sh', ['-c', `${hook} <<'PAYLOAD'\n${JSON.stringify(payload)}\nPAYLOAD`], minimal, project);
      }
    }
    const mcp = parse(readFileSync(join(project, '.codex/config.toml'), 'utf8')).mcp_servers.mindmux_cli;
    const client = new Client({ name: 'upgrade-proof', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ ...mcp, env: minimal, stderr: 'pipe' }));
      const reply = await client.callTool({ name: 'mindmux_brain', arguments: { operation: 'recall', query: 'runtime' } }); assert.ok(!reply.isError);
    } finally { await client.close(); }
  }
  for (const project of projects) await verify(project);
  console.log(`${manager}: legacy updater migration and removal of old package/Node passed; testing external upgrade…`);
  // Legacy migration creates only user registrations. Preserve explicit removal.
  assert.deepEqual(result.refresh.skillResults.map(item => item.action), ['installed', 'installed']);
  const userSkill = join(prefix, '.agents/skills/mindmux-cli');
  assert.ok(existsSync(join(userSkill, 'SKILL.md')));
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/mindmux-cli/SKILL.md')));
  await command(entry, ['skill', 'uninstall', '--agent', 'codex', '-agent'], minimal);
  assert.equal(existsSync(userSkill), false);
  const discovery = join(projects[0], '.agents/skills/mindmux-cli');
  assert.equal(existsSync(discovery), false);
  assert.match(await command(entry, ['--skill'], minimal), /## 4. Complete a supplied review/);
  await command(entry, ['--project', projects[0], 'skill', 'install', '--scope', 'project', '--agent', 'codex'], minimal);
  const bootstrap = readFileSync(join(discovery, 'SKILL.md'), 'utf8');
  assert.match(bootstrap, /mmx --skill/);
  const ref = join(discovery, 'references/install.md');
  rmSync(ref);
  await install(packs.external);
  const externalPackage = realpathSync(join(rootDir, '@mindmux/cli'));
  assert.equal(await command(entry, ['--version'], minimal), '0.1.19');
  // Real external upgrade without refresh keeps the independent old runtime.
  // Also remove the new physical package, proving runtime dependency isolation.
  rmSync(externalPackage, { recursive: true });
  for (const project of projects) await verify(project);
  await install(packs.external);
  const latestPackage = realpathSync(join(rootDir, '@mindmux/cli'));
  const refreshed = JSON.parse(await command(process.execPath, [join(latestPackage, 'bin/mmx.mjs'), '--project', projects[0], 'update', '--refresh-integrations', '--json'], env));
  assert.deepEqual(refreshed.warnings, []); assert.equal(await command(entry, ['--version'], minimal), '0.1.20');
  for (const project of projects) await verify(project);
  assert.equal(existsSync(userSkill), false);
  assert.equal(refreshed.skillResults.find(item => item.agent === 'codex').reason, 'disabled');
  assert.deepEqual(refreshed.skills.map(item => item.path), [discovery]);
  assert.ok(existsSync(ref));
  assert.equal(readFileSync(join(discovery, 'SKILL.md'), 'utf8'), bootstrap);
  assert.match(await command(entry, ['skill', 'guide', 'review'], minimal), /--review-token/);
  reports.push({ manager, skillRefresh: true, publishedLegacy: '0.1.11', oldUpdaterMigration: true, projects: projects.length, realGitWorktree: true, firstCandidateFailurePreservedLegacy: true, legacyRefreshTimeout, retiredPackageAndNodeRemoved: true, externalUpgradeAndRemoval: true, offlineResync: true, hooksAndMcpEmptyPath: true });
}
writeFileSync(join(dir, 'results.json'), JSON.stringify(reports, null, 2));
console.log(JSON.stringify({ directory: dir, reports }, null, 2));
