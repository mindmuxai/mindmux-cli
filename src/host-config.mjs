import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { equivalentMcpLauncher } from './managed-command.mjs';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';
import { readJson, homeDir, preferences, DEFAULT_SERVER } from './storage.mjs';
import { runtimeEntry, launcherPresent } from './runtime.mjs';
import { MODERN_AGENTS, modernPaths, modernServerName, managedText, hashContent, readManagedFile, openCodePlugin, antigravityRule } from './modern-hosts.mjs';

const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const same = (a, b) => isDeepStrictEqual(plain(a), plain(b));
const BEGIN = '# BEGIN mindmux-cli MCP', END = '# END mindmux-cli MCP';
export const mcpPath = (root, agent) => MODERN_AGENTS.includes(agent) ? modernPaths(root, agent).path : join(root, agent === 'codex' ? '.codex/config.toml' : '.mcp.json');
const entryName = (root, agent) => MODERN_AGENTS.includes(agent) ? modernServerName(root) : agent === 'codex' ? 'mindmux_cli' : 'mindmux';
export function guardPath(root, path) {
  for (let current = path; current !== root; current = dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing project configuration symlink: ${current}`);
    if (dirname(current) === current) throw new Error('Configuration path escaped project.');
  }
}
export function requireModernOwnership(root, records = {}, agents = MODERN_AGENTS) {
  for (const agent of agents.filter(agent => MODERN_AGENTS.includes(agent))) {
    if (records[agent]) continue;
    for (const path of Object.values(modernPaths(root, agent))) {
      if (!existsSync(path)) continue;
      guardPath(root, path);
      const text = readFileSync(path, 'utf8');
      const jsonConfig = agent === 'antigravity' && path === mcpPath(root, agent);
      let managed = !jsonConfig && managedText(text);
      if (jsonConfig && text.includes('"MINDMUX_PROJECT_HOST"')) {
        let servers;
        try { servers = JSON.parse(text).mcpServers; } catch { /* Invalid unrelated config is not an ownership record. */ }
        managed = Object.entries(servers || {}).some(([name, entry]) =>
          /^(?:mindmux|mindmux_cli_[a-f0-9]{12})$/.test(name) && entry?.env?.MINDMUX_PROJECT_HOST === agent);
      }
      if (managed) {
        throw new Error(`MCP ownership record is missing for ${path}. Restore setup.json from its configuration backup before continuing.`);
      }
    }
  }
}
// A hook receipt cannot recover the original remote server/restoration policy
// of a lost setup receipt. Never silently report a hooks-only refresh as a
// complete migration while leaving an unrecorded CLI MCP transport behind.
export function requireMcpRecords(root, records = {}) {
  for (const agent of ['claude-code', 'codex']) {
    if (records[agent]) continue;
    const state = hostState(root, agent), args = state.entry?.args;
    if (state.text.includes('# BEGIN mindmux-cli MCP') ||
      (Array.isArray(args) && args.length === 4 && args[0] === '--project' && args[2] === 'mcp' && args[3] === 'serve') ||
      (Array.isArray(args) && args.length === 5 && args[1] === '--project' && args[3] === 'mcp' && args[4] === 'serve')) {
      throw new Error(`MCP ownership record is missing for ${state.path}. Restore setup.json from its configuration backup before continuing; hook records cannot reconstruct the original MCP connection.`);
    }
  }
}
export function launcher(root, agent) {
  return { command: runtimeEntry(), args: ['--project', root, 'mcp', 'serve'], env: { MINDMUX_HOME: homeDir(),
    ...(MODERN_AGENTS.includes(agent) ? { MINDMUX_PROJECT_HOST: agent } : {}) } };
}
function block(text, content) {
  const starts = text.split(BEGIN).length - 1, ends = text.split(END).length - 1;
  if (starts !== ends || starts > 1 || (starts && text.indexOf(END) < text.indexOf(BEGIN))) throw new Error('Malformed MindMux MCP markers. Repair configuration before continuing.');
  const value = content ? `${BEGIN}\n${content.trim()}\n${END}\n` : '';
  if (starts) return text.slice(0, text.indexOf(BEGIN)) + value + text.slice(text.indexOf(END) + END.length).replace(/^\r?\n/, '');
  return text + (text && !text.endsWith('\n') ? '\n' : '') + value;
}
export function hostState(root, agent) {
  const path = mcpPath(root, agent); guardPath(root, path);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (agent === 'opencode') return { path, text, name: entryName(root, agent) };
  const data = agent === 'codex' ? parse(text) : readJson(path, {});
  const key = agent === 'codex' ? 'mcp_servers' : 'mcpServers';
  if (data[key] !== undefined && (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key]))) throw new Error(`Invalid ${key} in ${path}`);
  if (agent === 'codex') block(text, '');
  return { path, text, data, key, name: entryName(root, agent), entry: data[key]?.[entryName(root, agent)] };
}
function inheritedCodex(root) {
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  const servers = existsSync(path) ? parse(readFileSync(path, 'utf8')).mcp_servers || {} : {};
  const known = preferences(root).mindmuxCli?.server || DEFAULT_SERVER;
  const found = Object.entries(servers).filter(([name, entry]) => name !== 'mindmux_cli' && typeof entry.url === 'string' && (entry.url === known || entry.url.startsWith('https://mcp.mindmux.ai/'))).map(([name]) => name);
  if (servers.mindmux_cli) throw new Error('Global Codex entry mindmux_cli already exists. Rename it before project setup to avoid merged transports.');
  return found;
}
export function planHost(root, agent, previous, { migrate = false, remove = false, repair = false } = {}) {
  if (remove && !previous && MODERN_AGENTS.includes(agent)) return null;
  const state = hostState(root, agent), generated = launcher(root, agent);
  // The receipt owns launcher slots, not user policy. Keep recorded stdio
  // options and environment when replacing only the executable/argument path.
  const desired = MODERN_AGENTS.includes(agent) || !previous?.installed ? generated
    : { ...previous.installed, ...generated, env: { ...previous.installed.env, ...generated.env } };
  if (agent === 'opencode') {
    if (!remove) {
      // The host can prefer a package export or server entry over index.ts.
      const sibling = ['package.json', 'server.ts', 'server.tsx', 'server.js', 'index.tsx', 'index.js']
        .find(name => lstatSync(join(dirname(state.path), name), { throwIfNoEntry: false }));
      if (sibling) throw new Error(`Existing OpenCode plugin entry ${join(dirname(state.path), sibling)} conflicts with MindMux setup.`);
    }
    readManagedFile(state.path, previous?.pluginHash, { repair, remove });
    const content = openCodePlugin(desired, state.name);
    return { path: state.path, content: remove ? null : content,
      record: { installed: desired, pluginHash: hashContent(content), original: null } };
  }
  if (agent === 'antigravity') {
    const { rule } = modernPaths(root, agent);
    guardPath(root, rule);
    readManagedFile(rule, previous?.ruleHash, { repair, remove });
    const name = state.name;
    if (!remove) {
      const globalConfig = join(homedir(), '.gemini/config/mcp_config.json');
      if (existsSync(globalConfig) && readFileSync(globalConfig, 'utf8').includes(name)
        && Object.hasOwn(readJson(globalConfig, {}).mcpServers || {}, name)) {
        throw new Error(`Antigravity's global MCP already uses ${name} in ${globalConfig}. Rename that server before setup to avoid routing this project's Brain calls to it.`);
      }
    }
    const previousName = previous ? previous.name || 'mindmux' : name;
    const installed = { ...desired, tools: { mindmux_brain: { eager: true } } };
    const entry = state.data.mcpServers?.[previousName];
    if (previous && !same(entry, previous.installed) && !((repair || remove) && entry === undefined)) {
      throw new Error(`MindMux MCP entry changed outside the installer: ${state.path}.`);
    }
    if (!remove && (!previous || previousName !== name) && Object.hasOwn(state.data.mcpServers || {}, name)) {
      throw new Error(`Existing ${name} MCP entry in ${state.path}. Preserve or rename it before setup.`);
    }
    const data = state.data;
    const hadServers = previous?.hadServers ?? Object.hasOwn(data, 'mcpServers');
    data.mcpServers = { ...data.mcpServers };
    delete data.mcpServers[previousName];
    if (!remove) data.mcpServers[name] = installed;
    if (!Object.keys(data.mcpServers).length && !hadServers) delete data.mcpServers;
    const guidance = antigravityRule(name);
    const removeConfig = remove && (!existsSync(state.path) || (!previous.configExisted && !Object.keys(data).length));
    return { path: state.path, content: removeConfig ? null : JSON.stringify(data, null, 2) + '\n',
      extra: { path: rule, content: remove ? null : guidance },
      record: { name, installed, ruleHash: hashContent(guidance), configExisted: previous?.configExisted ?? existsSync(state.path), hadServers, original: null } };
  }
  const { data, key, entry, name, path } = state;
  if (previous && !same(entry, previous.installed) && !(repair && entry === undefined)
    && !equivalentMcpLauncher(entry, previous.installed, { project: root, home: homeDir(), currentCli: fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url)), currentNode: process.execPath })) throw new Error(`MindMux MCP entry changed outside the installer: ${path}. Preserve or repair it before continuing.`);
  if (!previous && entry && same(entry, desired)) throw new Error(`MCP ownership record is missing for ${path}. Restore setup.json from its configuration backup before retrying; existing CLI transport cannot be treated as an original connection.`);
  if (!previous && entry && !same(entry, desired)) {
    if (!migrate || typeof entry.url !== 'string') throw new Error(`Existing ${name} MCP entry in ${path}. Use --migrate to explicitly replace a remote entry; it will be backed up.`);
  }
  if (remove && !previous) return null;
  const suppress = { ...previous?.suppressed };
  if (agent === 'codex') {
    for (const [legacy, original] of Object.entries(suppress)) {
      if (!same(data[key]?.[legacy], { enabled: false }) && !(repair && data[key]?.[legacy] === undefined)) throw new Error(`Project override for ${legacy} changed outside the installer: ${path}`);
    }
    if (!remove) {
      const candidates = new Set([...inheritedCodex(root), ...Object.entries(data[key] || {}).filter(([id, value]) => id !== name && typeof value.url === 'string' && (id === 'mindmux' || value.url.startsWith('https://mcp.mindmux.ai/'))).map(([id]) => id)]);
      for (const legacy of candidates) {
        if (legacy in suppress) continue;
        if (data[key]?.[legacy] && !migrate) throw new Error(`Existing project ${legacy} MCP entry in ${path}. Use --migrate to disable and back it up for this project.`);
        suppress[legacy] = data[key]?.[legacy] || null;
      }
    }
  }
  const restored = remove ? previous.original : desired;
  const managed = {};
  if (restored) managed[name] = restored;
  for (const [legacy, original] of Object.entries(suppress)) {
    if (!remove) managed[legacy] = { enabled: false };
    else if (original) managed[legacy] = original;
  }
  let content;
  if (agent !== 'codex') {
    data[key] = { ...data[key] };
    if (restored) data[key][name] = restored; else delete data[key][name];
    if (!Object.keys(data[key]).length) delete data[key];
    content = JSON.stringify(data, null, 2) + '\n';
  } else {
    let base = block(state.text, '');
    const baseData = parse(base);
    const keysToReplace = [name, ...Object.keys(suppress)];
    if (keysToReplace.some(id => baseData[key]?.[id])) {
      // Only explicit migration rewrites existing tables. All values survive; comments remain in backup.
      for (const id of keysToReplace) delete baseData[key][id];
      if (baseData[key] && !Object.keys(baseData[key]).length) delete baseData[key];
      base = stringify(baseData);
    }
    content = block(base, Object.keys(managed).length ? stringify({ mcp_servers: managed }) : '');
  }
  if (agent === 'codex') parse(content); else JSON.parse(content);
  return { path, content, record: { installed: desired, original: previous ? previous.original : entry || null, suppressed: suppress } };
}
export function inspectMcp(root) {
  const manifest = readJson(join(root, '.mindmux/cli/setup.json'), {});
  return Object.entries(manifest.agents || {}).map(([agent, saved]) => {
    try {
      const state = hostState(root, agent);
      const name = agent === 'antigravity' ? saved.name || 'mindmux' : state.name;
      const entry = name === state.name ? state.entry : state.data?.[state.key]?.[name];
      const configured = agent === 'opencode' ? Boolean(state.text && saved.pluginHash === hashContent(state.text))
        : same(entry, saved.installed) && Object.keys(saved.suppressed || {}).every(id => same(state.data[state.key]?.[id], { enabled: false }));
      const rules = agent === 'antigravity' ? modernPaths(root, agent).rule : undefined;
      if (rules) guardPath(root, rules);
      const guidanceReady = rules ? existsSync(rules) && hashContent(readFileSync(rules, 'utf8')) === saved.ruleHash : configured;
      return { agent, runtimeManaged: saved.installed.command === runtimeEntry(), name, path: state.path, configured,
        executablePresent: launcherPresent(saved.installed),
        ...(MODERN_AGENTS.includes(agent) ? { mode: agent === 'opencode' ? 'plugin' : 'rules', guidanceReady } : {}),
        projectDisabledRemoteServers: Object.keys(saved.suppressed || {}) };
    } catch (error) { return { agent, configured: false, error: error.message }; }
  });
}
