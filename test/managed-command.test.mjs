import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseManagedHook, equivalentHookCommand, equivalentMcpLauncher } from '../src/managed-command.mjs';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const scope = { project: '/projects/one', home: '/users/one/.mindmux-cli', agent: 'codex', operation: 'prompt', currentNode: '/trusted/custom-node' };
const oldScript = '/users/one/.local/share/mise/installs/npm-mindmux-cli/0.1.10/node_modules/.mise/@mindmux+cli@0.1.10_zod@4.6.7/node_modules/@mindmux/cli/bin/mmx.mjs';
const newScript = oldScript.replaceAll('0.1.10', '0.1.12');
const scriptFor = manager => ({
  npm: '/usr/local/lib/node_modules/@mindmux/cli/bin/mmx.mjs',
  pnpm: '/users/one/.local/share/pnpm/global/5/.pnpm/@mindmux+cli@0.1.12_zod@4.6.7/node_modules/@mindmux/cli/bin/mmx.mjs',
  nvm: '/users/one/.nvm/versions/node/v22.21.0/lib/node_modules/@mindmux/cli/bin/mmx.mjs',
  mise: newScript,
})[manager];
function hook({ home = scope.home, project = scope.project, agent = scope.agent, operation = scope.operation, node = '/usr/local/bin/node', script = oldScript } = {}) {
  return `env ${quote('MINDMUX_HOME=' + home)} ${quote(node)} ${quote(script)} --project ${quote(project)} hook --agent ${agent} ${operation}`;
}
function runtimeHook({ home = scope.home, project = scope.project, agent = scope.agent, operation = scope.operation } = {}) {
  return `MINDMUX_HOME=${quote(home)} ${quote(join(home, 'runtime/mmx'))} --project ${quote(project)} hook --agent ${agent} ${operation}`;
}
function mcp({ home = scope.home, project = scope.project, script = oldScript, node = '/usr/local/bin/node', ...extra } = {}) {
  return { command: node, args: [script, '--project', project, 'mcp', 'serve'], env: { MINDMUX_HOME: home }, ...extra };
}
function runtimeMcp({ home = scope.home, project = scope.project, ...extra } = {}) {
  return { command: join(home, 'runtime/mmx'), args: ['--project', project, 'mcp', 'serve'], env: { MINDMUX_HOME: home }, ...extra };
}

test('parses actual emitted legacy and runtime forms without evaluating quoted path contents', () => {
  assert.deepEqual(parseManagedHook(hook()), { ...Object.fromEntries(['home','project','agent','operation'].map(k => [k, scope[k]])), launcher: { kind: 'node-cli', command: '/usr/local/bin/node', script: oldScript } });
  assert.deepEqual(parseManagedHook(runtimeHook()).launcher, { kind: 'runtime', command: join(scope.home, 'runtime/mmx') });
  const special = { ...scope, home: "/users/空 格/$HOME `literal` 'quoted'\\home", project: "/projects/中 文 'quoted' $HOME `literal`\\folder" };
  assert.equal(equivalentHookCommand(hook({ ...special, script: newScript }), hook(special), special), true);
  assert.equal(equivalentHookCommand(runtimeHook(special), hook(special), special), true);
});

test('path-only upgrades work for missing mise/npm/pnpm/nvm packages and recognized Node paths', () => {
  for (const manager of ['npm', 'pnpm', 'nvm', 'mise']) {
    for (const node of ['/opt/homebrew/bin/node', '/users/one/.nvm/versions/node/v24.0.0/bin/node', '/trusted/custom-node']) {
      assert.equal(equivalentHookCommand(hook({ script: scriptFor(manager), node }), hook(), scope), true, manager + node);
    }
  }
  assert.equal(equivalentHookCommand(runtimeHook(), hook(), scope), true);
  assert.equal(equivalentHookCommand(hook({ script: newScript }), runtimeHook(), scope), true);
  assert.equal(equivalentHookCommand(runtimeHook(), runtimeHook(), scope), true);
});

test('literal quote variations and single-variable env forms are equivalent', () => {
  const double = hook({ script: newScript }).replaceAll("'", '"');
  assert.equal(equivalentHookCommand(double, hook(), scope), true);
  assert.equal(equivalentHookCommand(hook({ script: newScript }).replace(/^env /, '/usr/bin/env '), hook(), scope), true);
  const envRuntime = `env ${quote('MINDMUX_HOME=' + scope.home)} ${quote(join(scope.home, 'runtime/mmx'))} --project ${quote(scope.project)} hook --agent codex prompt`;
  assert.equal(equivalentHookCommand(envRuntime, runtimeHook(), scope), true);
  const directNode = `MINDMUX_HOME=${quote(scope.home)} '/usr/bin/node' ${quote(newScript)} --project ${quote(scope.project)} hook --agent codex prompt`;
  assert.equal(equivalentHookCommand(directNode, hook(), scope), true);
  assert.equal(parseManagedHook(`'MINDMUX_HOME=${scope.home}' '${scope.home}/runtime/mmx' --project '${scope.project}' hook --agent codex prompt`), null);
});

test('quoted special characters remain literals while substitutions and shell syntax are rejected', () => {
  for (const suffix of ['; echo side-effect', ' && echo side-effect', ' | cat', ' > /tmp/output', '\ntrue', ' # ignored']) {
    assert.equal(equivalentHookCommand(hook({ script: newScript }) + suffix, hook(), scope), false, suffix);
  }
  const commands = [
    hook({ script: newScript }).replace(quote(newScript), '"$CLI"'),
    hook({ script: newScript }).replace(quote(newScript), '`printf CLI`'),
    hook({ script: newScript }).replace(quote(newScript), '$(printf CLI)'),
    hook({ script: newScript }).replace(quote(newScript), '"$(printf CLI)"'),
    hook({ script: newScript }).replace(quote(newScript), '"`printf CLI`"'),
    hook({ script: newScript }) + '\\',
    hook({ script: newScript }) + "'",
    hook({ script: newScript }) + '\0',
  ];
  for (const command of commands) assert.equal(parseManagedHook(command), null, command);
  const special = { ...scope, home: '/users/one/$HOME', project: '/projects/`literal`' };
  const double = 'env "MINDMUX_HOME=/users/one/\\$HOME" "/usr/bin/node" "' + newScript + '" --project "/projects/\\`literal\\`" hook --agent codex prompt';
  assert.equal(equivalentHookCommand(double, hook(special), special), true);
});

test('does not take over different scopes, events or extra arguments', () => {
  for (const changes of [{ project: '/projects/two' }, { home: '/users/two/.mindmux-cli' }, { agent: 'claude-code' }, { operation: 'stop' }]) {
    assert.equal(equivalentHookCommand(hook({ script: newScript, ...changes }), hook(), scope), false);
    assert.equal(equivalentHookCommand(hook({ script: newScript }), hook(changes), scope), false);
  }
  for (const command of [
    hook({ script: newScript }) + ' --server https://example.invalid/mcp',
    hook({ script: newScript }) + ' --brain-id other',
    hook({ script: newScript }).replace('env ', 'env PATH=/custom '),
    hook({ script: newScript }).replace('env ', 'exec env '),
    hook({ script: newScript }).replace("'/usr/local/bin/node'", "'/usr/local/bin/node' --require /tmp/loader"),
    hook({ script: newScript }).replace('--project ', '--project /other --project '),
    hook({ script: newScript }).replace('hook --agent codex prompt', 'hook prompt --agent codex'),
  ]) assert.equal(equivalentHookCommand(command, hook(), scope), false, command);
  assert.equal(equivalentHookCommand(hook(), undefined, scope), false);
  assert.equal(equivalentHookCommand(hook(), hook(), {}), false);
  assert.equal(equivalentHookCommand(hook(), hook(), { ...scope, operation: 'stop' }), false);
});

test('does not identify wrappers, unknown scripts or noncanonical paths as a moved CLI', () => {
  for (const changes of [
    { node: 'node' }, { node: '/bin/sh' }, { node: '/tmp/wrapper' },
    { script: '/tmp/bin/mmx.mjs' }, { script: '/tmp/node_modules/@mindmux/cli-other/bin/mmx.mjs' },
    { script: '/tmp/node_modules/@mindmux/cli/bin/brain.mjs' },
    { script: '/tmp/node_modules/@mindmux/cli/bin/../bin/mmx.mjs' },
  ]) assert.equal(equivalentHookCommand(hook({ script: newScript, ...changes }), hook(), scope), false, JSON.stringify(changes));
  assert.equal(equivalentHookCommand(hook({ script: newScript }), hook({ script: '/tmp/custom/bin/mmx.mjs' }), scope), false);
  assert.equal(equivalentHookCommand(hook({ script: '/trusted/source/bin/mmx.mjs' }), hook(), { ...scope, currentCli: '/trusted/source/bin/mmx.mjs' }), true);
});

test('existing package manifests and entry symlinks are checked without loading candidate code', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-command-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules/@mindmux/cli'); mkdirSync(join(pkg, 'bin'), { recursive: true });
  const script = join(pkg, 'bin/mmx.mjs');
  const manifest = join(pkg, 'package.json');
  writeFileSync(script, "throw new Error('Candidate code must never run');\n");
  writeFileSync(manifest, JSON.stringify({ name: '@mindmux/cli' }));
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), true);
  writeFileSync(manifest, JSON.stringify({ name: 'not-mindmux' }));
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), false);
  writeFileSync(manifest, JSON.stringify({ name: '@mindmux/cli', oversized: 'x'.repeat(1048576) }));
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), false);
  writeFileSync(manifest, '{invalid');
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), false);
  rmSync(manifest); symlinkSync(script, manifest);
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), false);
  rmSync(manifest); writeFileSync(manifest, JSON.stringify({ name: '@mindmux/cli' }));
  rmSync(script); symlinkSync(manifest, script);
  assert.equal(equivalentHookCommand(hook({ script }), hook(), scope), false);
});

test('MCP relocation changes only validated Node/CLI slots and preserves extra settings exactly', () => {
  const custom = { startup_timeout_sec: 30, enabled_tools: ['mindmux_brain'], env: { MINDMUX_HOME: scope.home, CUSTOM: 'keep exactly' } };
  const original = mcp(custom), moved = mcp({ ...custom, node: '/usr/bin/node', script: newScript });
  assert.equal(equivalentMcpLauncher(moved, original, scope), true);
  assert.equal(equivalentMcpLauncher({ ...moved, type: 'stdio' }, { ...original, type: 'stdio' }, scope), true);
  assert.equal(equivalentMcpLauncher(runtimeMcp(custom), original, scope), true);
  assert.equal(equivalentMcpLauncher(moved, runtimeMcp(custom), scope), true);
  assert.equal(equivalentMcpLauncher({ ...moved, startup_timeout_sec: 31 }, original, scope), false);
  assert.equal(equivalentMcpLauncher({ ...moved, env: { ...moved.env, CUSTOM: 'changed' } }, original, scope), false);
  assert.equal(equivalentMcpLauncher({ ...moved, env: { MINDMUX_HOME: scope.home } }, original, scope), false);
  assert.equal(equivalentMcpLauncher({ ...moved, extra: true }, original, scope), false);
  assert.equal(equivalentMcpLauncher(moved, undefined, scope), false);
});

test('MCP relocation refuses other roots/homes, wrappers, extra flags and competing transports', () => {
  const original = mcp();
  for (const moved of [
    mcp({ script: newScript, project: '/projects/two' }),
    mcp({ script: newScript, home: '/users/two/.mindmux-cli' }),
    mcp({ script: newScript, node: 'node' }),
    mcp({ script: '/tmp/mmx.mjs' }),
    { ...mcp({ script: newScript }), args: [newScript, '--require', '/tmp/loader', '--project', scope.project, 'mcp', 'serve'] },
    { ...mcp({ script: newScript }), args: [newScript, '--project', scope.project, 'mcp', 'serve', '--brain-id', 'other'] },
    { ...mcp({ script: newScript }), args: [newScript, '--project', scope.project, 'mcp', 'call'] },
    { ...mcp({ script: newScript }), env: undefined },
  ]) assert.equal(equivalentMcpLauncher(moved, original, scope), false, JSON.stringify(moved));
  for (const field of ['url','serverUrl','httpUrl','sseUrl','type','bearer_token_env_var','headers','http_headers','oauth']) {
    assert.equal(equivalentMcpLauncher(mcp({ script: newScript, [field]: 'same' }), mcp({ [field]: 'same' }), scope), false, field);
  }
});

test('MCP compares JSON and TOML own properties independently of parser prototypes', () => {
  const original = mcp({ env: { MINDMUX_HOME: scope.home, CUSTOM: 'unchanged' },
    custom: { nested: [{ keep: true }], label: 'same' } });
  const tomlObject = value => Array.isArray(value) ? value.map(tomlObject)
    : value !== null && typeof value === 'object'
      ? Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, child]) => [key, tomlObject(child)])))
      : value;
  const moved = tomlObject({ ...original, command: '/usr/bin/node', args: [newScript, ...original.args.slice(1)] });
  assert.equal(equivalentMcpLauncher(moved, original, scope), true);
  assert.equal(equivalentMcpLauncher(original, moved, scope), true);
  moved.env.CUSTOM = 'changed';
  assert.equal(equivalentMcpLauncher(moved, original, scope), false);
  moved.env.CUSTOM = 'unchanged';
  moved.custom.nested[0].keep = false;
  assert.equal(equivalentMcpLauncher(moved, original, scope), false);
  moved.custom.nested[0].keep = true;
  moved.custom.extra = true;
  assert.equal(equivalentMcpLauncher(moved, original, scope), false);
});


test('runtime entry symlinks and paths outside the selected home are not relocated', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-runtime-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scoped = { ...scope, home: join(dir, 'home') };
  mkdirSync(join(scoped.home, 'runtime'), { recursive: true });
  const foreign = join(dir, 'foreign'); writeFileSync(foreign, 'not an owned runtime');
  symlinkSync(foreign, join(scoped.home, 'runtime/mmx'));
  assert.equal(equivalentHookCommand(runtimeHook(scoped), hook(scoped), scoped), false);
  assert.equal(equivalentMcpLauncher(runtimeMcp(scoped), mcp(scoped), scoped), false);
  assert.equal(equivalentHookCommand(runtimeHook({ home: '/users/other' }), hook(), scope), false);
});
