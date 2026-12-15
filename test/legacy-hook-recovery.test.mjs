import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse, stringify } from 'smol-toml';
import { setup, refreshIntegrations, planRepair, applyRepair } from '../src/setup.mjs';
import { connectProject, shellQuote, CLI_BIN } from '../src/integrations.mjs';
import { doctor } from '../src/doctor.mjs';
import { runtimeEntry } from '../src/runtime.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { probeMcp } from '../src/mcp-server.mjs';

const capabilities = { supported: true, enabled: true, message: 'Fixture hooks are available.' };
const dependencies = { probe: async () => ({ connected: true, recall: true }), codexHooks: () => capabilities };
const events = {
  codex: { SessionStart: 'session-start', UserPromptSubmit: 'prompt', Stop: 'stop', Interrupt: 'interrupt' },
  'claude-code': { SessionStart: 'session-start', UserPromptSubmit: 'prompt', Stop: 'stop' },
};
const hookPath = (root, agent) => join(root, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.local.json');
const setupPath = root => join(root, '.mindmux/cli/setup.json');
const integrationPath = root => join(root, '.mindmux/cli/integrations.json');
const paths = ['.mindmux/preferences.json', '.mindmux/cli/setup.json', '.mindmux/cli/integrations.json',
  '.codex/hooks.json', '.codex/config.toml', '.claude/settings.local.json', '.claude/settings.json', '.mcp.json', '.gitignore', 'AGENTS.md', 'CLAUDE.md'];
const snapshot = root => Object.fromEntries(paths.map(name => [name, existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : null]));

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mmx legacy recovery 'quoted' ")));
  const root = join(dir, 'project'), home = join(dir, 'home'); mkdirSync(root);
  const old = Object.fromEntries(['MINDMUX_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'].map(name => [name, process.env[name]]));
  process.env.MINDMUX_HOME = home; process.env.CODEX_HOME = join(dir, 'codex-home'); process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-home');
  t.after(() => {
    for (const [name, value] of Object.entries(old)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, home };
}
const install = (f, agents = ['codex', 'claude-code']) => setup(f.root, { local: true, yes: true, json: true, agent: agents.join(',') }, dependencies);
const packageBin = (f, version) => join(f.dir, 'mise/installs/npm-mindmux-cli', version, 'node_modules/.mise',
  `@mindmux+cli@${version}_zod@4.6.7`, 'node_modules/@mindmux/cli/bin/mmx.mjs');
const nodeBin = (f, version) => join(f.dir, 'mise/installs/node', version, 'bin/node');
function legacyCommand(f, agent, operation, { bin = packageBin(f, '0.1.10'), node = nodeBin(f, '22.11.0'), home = f.home, project = f.root } = {}) {
  return `env ${shellQuote(`MINDMUX_HOME=${home}`)} ${shellQuote(node)} ${shellQuote(bin)} --project ${shellQuote(project)} hook --agent ${agent} ${operation}`;
}
function readEntry(root, agent) {
  return agent === 'codex' ? parse(readFileSync(join(root, '.codex/config.toml'), 'utf8')).mcp_servers.mindmux_cli
    : readJson(join(root, '.mcp.json')).mcpServers.mindmux;
}
function writeEntry(root, agent, value) {
  if (agent === 'codex') {
    const path = join(root, '.codex/config.toml'), data = parse(readFileSync(path, 'utf8'));
    data.mcp_servers.mindmux_cli = value; writeFileSync(path, stringify(data));
  } else {
    const path = join(root, '.mcp.json'), data = readJson(path); data.mcpServers.mindmux = value; writeJson(path, data);
  }
}
function seedLegacy(f, agents = ['codex', 'claude-code'], { withMcp = true } = {}) {
  const manifest = readJson(setupPath(f.root), {}), integrations = readJson(integrationPath(f.root));
  for (const agent of agents) {
    const config = readJson(hookPath(f.root, agent));
    const commands = [];
    for (const [event, operation] of Object.entries(events[agent])) {
      const handler = config.hooks[event].flatMap(group => group.hooks).find(hook => hook.command.includes(`hook --agent ${agent}`));
      handler.command = legacyCommand(f, agent, operation); commands.push(handler.command);
    }
    writeJson(hookPath(f.root, agent), config);
    integrations[agent] = { ...integrations[agent], runtime: false, bin: packageBin(f, '0.1.10'), node: nodeBin(f, '22.11.0'), commands };
    if (withMcp && manifest.agents?.[agent]) {
      const entry = { command: nodeBin(f, '22.11.0'), args: [packageBin(f, '0.1.10'), '--project', f.root, 'mcp', 'serve'], env: { MINDMUX_HOME: f.home } };
      manifest.agents[agent].installed = entry;
      writeEntry(f.root, agent, entry);
    }
  }
  writeJson(integrationPath(f.root), integrations);
  if (withMcp) writeJson(setupPath(f.root), manifest);
}
function relocateHooks(f, agents = ['codex', 'claude-code'], options = {}) {
  for (const agent of agents) {
    const config = readJson(hookPath(f.root, agent));
    for (const [event, operation] of Object.entries(events[agent])) {
      const handler = config.hooks[event].flatMap(group => group.hooks).find(hook => hook.command.includes(`hook --agent ${agent}`));
      handler.command = legacyCommand(f, agent, operation, { bin: packageBin(f, '0.1.12'), node: nodeBin(f, '22.12.0'), ...options });
    }
    writeJson(hookPath(f.root, agent), config);
  }
}
function relocateMcp(f, agents = ['codex', 'claude-code']) {
  for (const agent of agents) writeEntry(f.root, agent, {
    ...readEntry(f.root, agent), command: nodeBin(f, '22.12.0'), args: [packageBin(f, '0.1.12'), '--project', f.root, 'mcp', 'serve'],
  });
}
function assertStable(f, agents = ['codex', 'claude-code'], { withMcp = true } = {}) {
  const record = readJson(integrationPath(f.root));
  for (const agent of agents) {
    const config = readJson(hookPath(f.root, agent));
    for (const event of Object.keys(events[agent])) {
      const handlers = config.hooks[event].flatMap(group => group.hooks).filter(hook => hook.command.includes(`hook --agent ${agent}`));
      assert.equal(handlers.length, 1, `${agent}/${event} must contain one managed handler`);
      assert.ok(handlers[0].command.includes(shellQuote(runtimeEntry())), handlers[0].command);
      assert.ok(!handlers[0].command.includes('npm-mindmux-cli/0.1.'), handlers[0].command);
    }
    assert.equal(record[agent].runtime, true); assert.equal(record[agent].bin, runtimeEntry());
    if (withMcp) {
      const entry = readEntry(f.root, agent); assert.equal(entry.command, runtimeEntry());
      assert.deepEqual(entry.args, ['--project', f.root, 'mcp', 'serve']);
    }
  }
}

test('refresh recovers all Codex and Claude hooks plus relocated MCP without either old package or Node', async t => {
  const f = fixture(t); await install(f);
  const setupRecord = readJson(setupPath(f.root)); setupRecord.agents.codex.original = { url: 'https://previous.example/mcp' }; writeJson(setupPath(f.root), setupRecord);
  seedLegacy(f); relocateHooks(f); relocateMcp(f);
  assert.equal(existsSync(packageBin(f, '0.1.10')), false); assert.equal(existsSync(nodeBin(f, '22.11.0')), false);
  const preferences = readFileSync(join(f.root, '.mindmux/preferences.json'), 'utf8');
  const result = await refreshIntegrations(f.root); assert.equal(result.refreshed, true); assert.ok(existsSync(result.backup));
  assertStable(f); assert.equal(readJson(setupPath(f.root)).agents.codex.original.url, 'https://previous.example/mcp');
  assert.equal(readFileSync(join(f.root, '.mindmux/preferences.json'), 'utf8'), preferences);
  const configBefore = ['codex', 'claude-code'].map(agent => readFileSync(hookPath(f.root, agent), 'utf8'));
  await refreshIntegrations(f.root); assertStable(f);
  assert.deepEqual(['codex', 'claude-code'].map(agent => readFileSync(hookPath(f.root, agent), 'utf8')), configBefore);
  for (const agent of ['codex', 'claude-code']) {
    const config = readJson(hookPath(f.root, agent));
    for (const [event, groups] of Object.entries(config.hooks)) {
      const command = groups.flatMap(group => group.hooks).find(hook => hook.command.includes(`hook --agent ${agent}`)).command;
      const output = execFileSync('/bin/sh', ['-c', command], { cwd: f.root, env: { ...process.env, PATH: '' },
        input: JSON.stringify({ cwd: f.root, session_id: agent, turn_id: event, prompt: 'Local migration verification' }), encoding: 'utf8', timeout: 15000 });
      assert.equal(typeof JSON.parse(output), 'object');
    }
  }
  const launch = readEntry(f.root, 'codex');
  assert.equal((await probeMcp(f.root, { PATH: '' }, launch)).recall, true);
});

test('setup and doctor repair use the same evidence-based relocation plan', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']); relocateMcp(f, ['codex']);
  const before = snapshot(f.root), plan = planRepair(f.root); assert.deepEqual(snapshot(f.root), before);
  assert.ok(plan.actions.length); assert.ok(plan.files.includes(hookPath(f.root, 'codex')));
  const repaired = await doctor(f.root, { fix: true, yes: true, json: true }, dependencies);
  assert.equal(repaired.repairResult.applied, true); assertStable(f, ['codex']);
  seedLegacy(f, ['codex']); relocateHooks(f, ['codex']); relocateMcp(f, ['codex']);
  await install(f, ['codex']); assertStable(f, ['codex']);
});

test('relocation preserves mixed handler order, hook metadata, group metadata and unrelated settings', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']);
  const path = hookPath(f.root, 'codex'), config = readJson(path);
  const first = { type: 'command', command: 'echo before', timeout: 2, statusMessage: 'Before' };
  const last = { type: 'command', command: 'echo after', statusMessage: 'After' };
  const managed = { ...config.hooks.UserPromptSubmit[0].hooks[0], timeout: 8, statusMessage: 'Custom memory title' };
  const foreignGroup = { matcher: 'other', description: 'Keep this group', hooks: [{ type: 'command', command: 'echo separate' }] };
  config.description = 'User-owned top-level setting';
  config.hooks.UserPromptSubmit = [{ matcher: 'user-condition', description: 'Keep this matcher', hooks: [first, managed, last] }, foreignGroup];
  writeJson(path, config);
  await refreshIntegrations(f.root);
  const updated = readJson(path); assert.equal(updated.description, config.description);
  const group = updated.hooks.UserPromptSubmit.find(item => item.matcher === 'user-condition');
  assert.ok(group); assert.equal(group.description, 'Keep this matcher'); assert.equal(group.hooks.length, 3);
  assert.deepEqual(group.hooks[0], first); assert.deepEqual(group.hooks[2], last);
  assert.deepEqual({ ...group.hooks[1], command: managed.command }, managed);
  assert.ok(group.hooks[1].command.includes(shellQuote(runtimeEntry())));
  assert.deepEqual(updated.hooks.UserPromptSubmit[1], foreignGroup);
  assert.equal(updated.hooks.UserPromptSubmit.flatMap(item => item.hooks).filter(hook => hook.command.includes('hook --agent codex')).length, 1);
});

test('one surviving receipt supports recovery without inventing MCP restoration ownership', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']);
  rmSync(integrationPath(f.root));
  await refreshIntegrations(f.root); assertStable(f, ['codex']);
  const standalone = { ...f, root: join(f.dir, 'connect-only') }; mkdirSync(standalone.root);
  execFileSync(process.execPath, [CLI_BIN, '--project', standalone.root, 'init', '--local'], { env: process.env, stdio: 'pipe' });
  await connectProject(standalone.root, 'codex', { availability: capabilities });
  seedLegacy(standalone, ['codex'], { withMcp: false }); relocateHooks(standalone, ['codex']);
  assert.equal(existsSync(setupPath(standalone.root)), false);
  await refreshIntegrations(standalone.root); assertStable(standalone, ['codex'], { withMcp: false });
  assert.equal(existsSync(join(standalone.root, '.codex/config.toml')), false);
});

test('path-only manual repair migrates Claude shared hooks while retaining mixed groups and user settings', async t => {
  const f = fixture(t); await install(f, ['claude-code']); seedLegacy(f, ['claude-code']);
  // Match the reported workaround exactly: only the CLI package path changes;
  // the recorded Node executable and all behavior remain untouched.
  relocateHooks(f, ['claude-code'], { node: nodeBin(f, '22.11.0') });
  const localPath = hookPath(f.root, 'claude-code'), local = readJson(localPath);
  const managed = local.hooks.UserPromptSubmit[0].hooks[0];
  const foreign = { type: 'command', command: 'echo shared-user-hook', timeout: 2 };
  const sharedPath = join(f.root, '.claude/settings.json');
  writeJson(sharedPath, { userSetting: 'preserved', hooks: {
    UserPromptSubmit: [{ matcher: 'shared-condition', description: 'Shared group', hooks: [foreign, managed] }],
  } });
  delete local.hooks.UserPromptSubmit; writeJson(localPath, local);
  await refreshIntegrations(f.root); assertStable(f, ['claude-code']);
  const shared = readJson(sharedPath), updated = readJson(localPath);
  assert.equal(shared.userSetting, 'preserved');
  assert.deepEqual(shared.hooks.UserPromptSubmit, [{ matcher: 'shared-condition', description: 'Shared group', hooks: [foreign] }]);
  const moved = updated.hooks.UserPromptSubmit.find(group => group.matcher === 'shared-condition');
  assert.equal(moved.description, 'Shared group');
  assert.equal(moved.hooks.length, 1);
  assert.deepEqual({ ...moved.hooks[0], command: managed.command }, managed);
});

test('relocation rejects another project/home, changed semantics and unknown executables without project writes', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']);
  const path = hookPath(f.root, 'codex'), baseline = readJson(path);
  const good = legacyCommand(f, 'codex', 'prompt', { bin: packageBin(f, '0.1.12'), node: nodeBin(f, '22.12.0') });
  const cases = {
    'different project': legacyCommand(f, 'codex', 'prompt', { project: join(f.dir, 'another-project'), bin: packageBin(f, '0.1.12') }),
    'different CLI home': legacyCommand(f, 'codex', 'prompt', { home: join(f.dir, 'other-home'), bin: packageBin(f, '0.1.12') }),
    'extra argument': good + ' --unexpected-option',
    'extra environment': good.replace('env ', `env ${shellQuote('NODE_OPTIONS=--require /tmp/custom.cjs')} `),
    'shell suffix': good + ' && echo user-behavior',
    'shell pipe': good + ' | cat',
    'unknown CLI entry': legacyCommand(f, 'codex', 'prompt', { bin: join(f.dir, 'custom/mmx.mjs') }),
  };
  for (const [name, command] of Object.entries(cases)) {
    const config = structuredClone(baseline); config.hooks.UserPromptSubmit[0].hooks[0].command = command; writeJson(path, config);
    const before = snapshot(f.root);
    await assert.rejects(refreshIntegrations(f.root), undefined, name);
    assert.deepEqual(snapshot(f.root), before, name);
    const report = await doctor(f.root, { fix: true, yes: true, json: true }, dependencies);
    assert.equal(report.repairResult.applied, false, name); assert.deepEqual(snapshot(f.root), before, name);
  }
});

test('MCP relocation never adopts altered arguments or environment alongside repairable hooks', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']);
  const original = readEntry(f.root, 'codex');
  for (const entry of [
    { ...original, command: nodeBin(f, '22.12.0'), args: [packageBin(f, '0.1.12'), '--project', join(f.dir, 'other'), 'mcp', 'serve'] },
    { ...original, args: [...original.args, '--extra'] },
    { ...original, env: { ...original.env, NODE_OPTIONS: '--require /tmp/custom.cjs' } },
    { ...original, command: '/custom-wrapper', args: [...original.args] },
  ]) {
    writeEntry(f.root, 'codex', entry); const before = snapshot(f.root);
    await assert.rejects(refreshIntegrations(f.root)); assert.deepEqual(snapshot(f.root), before);
  }
});

test('missing both receipts never adopts relocated legacy hooks or an unrecorded current MCP entry', async t => {
  const f = fixture(t); await install(f, ['codex']);
  const current = snapshot(f.root);
  seedLegacy(f, ['codex']); relocateHooks(f, ['codex']);
  rmSync(setupPath(f.root)); rmSync(integrationPath(f.root));
  const legacy = snapshot(f.root);
  await assert.rejects(install(f, ['codex'])); assert.deepEqual(snapshot(f.root), legacy);
  assert.throws(() => planRepair(f.root));
  // A refresh may report unconfigured or reject, but cannot claim migration or
  // recreate ownership based solely on a matching-looking project command.
  let result; try { result = await refreshIntegrations(f.root); } catch {}
  assert.ok(!result?.refreshed); assert.deepEqual(snapshot(f.root), legacy);
  for (const [name, content] of Object.entries(current)) {
    if (content === null) rmSync(join(f.root, name), { force: true });
    else { mkdirSync(join(f.root, name, '..'), { recursive: true }); writeFileSync(join(f.root, name), content); }
  }
  rmSync(setupPath(f.root)); rmSync(integrationPath(f.root));
  const noRecords = snapshot(f.root);
  await assert.rejects(install(f, ['codex']), /ownership|record|existing/i); assert.deepEqual(snapshot(f.root), noRecords);
});

test('repairable relocation still rolls back after a failed MCP probe', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']); relocateMcp(f, ['codex']);
  const before = snapshot(f.root);
  await assert.rejects(setup(f.root, { local: true, yes: true, json: true, agent: 'codex' }, {
    ...dependencies, probe: async () => { throw new Error('Injected post-write probe failure'); },
  }), /configuration restored/i);
  assert.deepEqual(snapshot(f.root), before);
});

test('repair preview is read-only and refuses changes made after the relocation plan', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']); relocateMcp(f, ['codex']);
  const before = snapshot(f.root), plan = planRepair(f.root); assert.deepEqual(snapshot(f.root), before);
  const path = hookPath(f.root, 'codex'), config = readJson(path); config.userNote = 'Edited after preview'; writeJson(path, config);
  const changed = snapshot(f.root);
  await assert.rejects(applyRepair(f.root, plan, { json: true }, dependencies), /changed|preview|plan/i);
  assert.deepEqual(snapshot(f.root), changed);
});

test('a surviving hook receipt cannot hide a missing MCP ownership record during refresh', async t => {
  const f = fixture(t); await install(f, ['codex']); seedLegacy(f, ['codex']); relocateHooks(f, ['codex']); relocateMcp(f, ['codex']);
  rmSync(setupPath(f.root));
  assert.ok(existsSync(integrationPath(f.root)));
  const before = snapshot(f.root);
  await assert.rejects(refreshIntegrations(f.root), /ownership record|setup\.json/i);
  assert.deepEqual(snapshot(f.root), before);
});

test('relocation retains distinct handler settings and deduplicates only identical managed groups', async t => {
  const f = fixture(t); await install(f); seedLegacy(f); relocateHooks(f);
  const codexPath = hookPath(f.root, 'codex'), codex = readJson(codexPath);
  const first = { ...codex.hooks.UserPromptSubmit[0].hooks[0], timeout: 4, statusMessage: 'First policy' };
  const second = { ...first, timeout: 8, statusMessage: 'Second policy' };
  codex.hooks.UserPromptSubmit = [{ matcher: 'keep-restriction', hooks: [first, second, { ...first }] }];
  writeJson(codexPath, codex);
  const claudePath = hookPath(f.root, 'claude-code'), claude = readJson(claudePath);
  const group = claude.hooks.UserPromptSubmit[0];
  const distinct = { ...structuredClone(group), matcher: 'different-restriction' };
  const foreign = { type: 'command', command: 'echo deliberate-user-handler' };
  const mixed = { ...structuredClone(group), matcher: 'mixed', hooks: [foreign, ...group.hooks] };
  claude.hooks.UserPromptSubmit = [group, distinct, mixed, structuredClone(mixed)];
  writeJson(claudePath, claude);
  writeJson(join(f.root, '.claude/settings.json'), { hooks: { UserPromptSubmit: [structuredClone(group)] } });
  await refreshIntegrations(f.root);
  const codexGroups = readJson(codexPath).hooks.UserPromptSubmit;
  assert.equal(codexGroups.length, 1); assert.equal(codexGroups[0].matcher, 'keep-restriction');
  assert.equal(codexGroups[0].hooks.length, 2);
  assert.deepEqual(codexGroups[0].hooks.map(hook => [hook.timeout, hook.statusMessage]), [[4, 'First policy'], [8, 'Second policy']]);
  for (const hook of codexGroups[0].hooks) assert.ok(hook.command.includes(shellQuote(runtimeEntry())));
  const claudeGroups = readJson(claudePath).hooks.UserPromptSubmit;
  assert.equal(claudeGroups.length, 4);
  assert.equal(claudeGroups.filter(item => item.matcher === undefined).length, 1);
  assert.equal(claudeGroups.filter(item => item.matcher === 'different-restriction').length, 1);
  const mixedGroups = claudeGroups.filter(item => item.matcher === 'mixed');
  assert.equal(mixedGroups.length, 2);
  for (const item of mixedGroups) assert.deepEqual(item.hooks[0], foreign);
});

test('recorded stdio type, custom environment, tool policies and timeouts survive MCP path relocation', async t => {
  const f = fixture(t); await install(f); seedLegacy(f);
  const record = readJson(setupPath(f.root));
  for (const agent of ['codex', 'claude-code']) {
    const entry = { ...readEntry(f.root, agent), type: 'stdio',
      env: { MINDMUX_HOME: f.home, CUSTOM_MEMORY_SETTING: 'kept exactly' },
      startup_timeout_sec: 37, tool_timeout_sec: 71, enabled_tools: ['mindmux_brain'] };
    record.agents[agent].installed = entry; writeEntry(f.root, agent, entry);
  }
  writeJson(setupPath(f.root), record); relocateHooks(f); relocateMcp(f);
  await refreshIntegrations(f.root); assertStable(f);
  const updated = readJson(setupPath(f.root));
  for (const agent of ['codex', 'claude-code']) {
    const entry = JSON.parse(JSON.stringify(readEntry(f.root, agent)));
    assert.equal(entry.type, 'stdio');
    assert.deepEqual(entry.env, { MINDMUX_HOME: f.home, CUSTOM_MEMORY_SETTING: 'kept exactly' });
    assert.equal(entry.startup_timeout_sec, 37); assert.equal(entry.tool_timeout_sec, 71);
    assert.deepEqual(entry.enabled_tools, ['mindmux_brain']);
    assert.deepEqual(updated.agents[agent].installed, entry);
  }
});
