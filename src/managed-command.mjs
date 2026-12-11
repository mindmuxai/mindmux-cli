// Interpret only literal words in the command forms emitted by MindMux. This
// is not a shell evaluator or an ownership authority: callers must supply an
// installation record, guard configuration files, and apply changes in a
// fingerprinted configuration transaction. Candidate commands are never run.
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const localCli = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const agents = new Set(['codex', 'claude-code', 'cursor']);
const operations = new Set(['session-start', 'prompt', 'pre-tool', 'stop', 'interrupt']);
const validPath = value => typeof value === 'string' && !value.includes('\0')
  && isAbsolute(value) && normalize(value) === value;
const cliName = value => ['mmx.mjs', 'mindmux.mjs'].includes(basename(value));
const own = (object, key) => Object.hasOwn(object, key);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON and TOML parsers use different object prototypes. Compare configuration
// values by their own properties without treating that parser detail as a change.
function sameConfiguration(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => own(right, index) && sameConfiguration(value, right[index]));
  }
  if (!plain(left) || !plain(right)) return false;
  const validPrototype = value => [null, Object.prototype].includes(Object.getPrototypeOf(value));
  if (!validPrototype(left) || !validPrototype(right)) return false;
  const keys = Reflect.ownKeys(left);
  return keys.length === Reflect.ownKeys(right).length
    && keys.every(key => own(right, key) && sameConfiguration(left[key], right[key]));
}

// Preserve whether the initial assignment prefix was unquoted. A quoted
// "MINDMUX_HOME=..." word is an argument, not a shell assignment.
function literalWords(command) {
  if (typeof command !== 'string' || !command || command.length > 131072 || command.includes('\0')) return null;
  const words = [];
  let value = '', raw = '', quote = '', started = false;
  const flush = () => {
    if (started) words.push({ value, assignment: raw.startsWith('MINDMUX_HOME=') });
    value = ''; raw = ''; started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === "'") {
      raw += char;
      if (char === "'") quote = '';
      else value += char;
      continue;
    }
    if (quote === '"') {
      raw += char;
      if (char === '"') { quote = ''; continue; }
      if (char === '$' || char === '`') return null;
      if (char === '\\') {
        const next = command[i + 1];
        if (next === undefined || next === '\n' || next === '\r') return null;
        if ('$`"\\'.includes(next)) { value += next; raw += next; i++; }
        else value += char;
      } else value += char;
      continue;
    }
    if (char === ' ' || char === '\t') { flush(); continue; }
    if (char === '\n' || char === '\r') return null;
    started = true; raw += char;
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === '\\') {
      const next = command[++i];
      if (next === undefined || next === '\n' || next === '\r') return null;
      raw += next; value += next; continue;
    }
    // Outside quotes, accept only ordinary literal words used by our templates.
    // All shell operators, expansions, globs and comment syntax are rejected.
    if (!/[A-Za-z0-9_./:@%+=,-]/.test(char)) return null;
    value += char;
  }
  if (quote) return null;
  flush();
  return words;
}

function hookFromWords(words) {
  if (!words?.length) return null;
  let home, launcher, rest, offset;
  const values = words.map(word => word.value);
  if (['env', '/usr/bin/env'].includes(values[0])) {
    if (!values[1]?.startsWith('MINDMUX_HOME=')) return null;
    home = values[1].slice('MINDMUX_HOME='.length);
    offset = 2;
  } else {
    if (!words[0].assignment || !values[0].startsWith('MINDMUX_HOME=')) return null;
    home = values[0].slice('MINDMUX_HOME='.length);
    offset = 1;
  }
  if (values.length === offset + 8) {
    launcher = { kind: 'node-cli', command: values[offset], script: values[offset + 1] };
    rest = values.slice(offset + 2);
    if (!validPath(launcher.command) || !validPath(launcher.script) || !cliName(launcher.script)) return null;
  } else if (values.length === offset + 7) {
    launcher = { kind: 'runtime', command: values[offset] };
    rest = values.slice(offset + 1);
    if (!validPath(launcher.command) || launcher.command !== join(home, 'runtime/mmx')) return null;
  } else return null;
  const [projectFlag, project, action, agentFlag, agent, operation] = rest;
  if (!validPath(home) || !validPath(project) || projectFlag !== '--project' || action !== 'hook'
    || agentFlag !== '--agent' || !agents.has(agent) || !operations.has(operation)) return null;
  if ((agent !== 'cursor' && operation === 'pre-tool') || (agent !== 'codex' && operation === 'interrupt')) return null;
  return { home, project, agent, operation, launcher };
}

/** Parse a literal emitted hook shape. A parsed shape alone proves no ownership. */
export function parseManagedHook(command) {
  return hookFromWords(literalWords(command));
}

function nodePath(command, currentNode) {
  return validPath(command) && (command === currentNode || basename(command) === 'node');
}
function scriptIdentity(script, currentCli) {
  if (!validPath(script) || !cliName(script)) return false;
  const trustedCurrent = script === currentCli;
  const packagePath = script.endsWith('/node_modules/@mindmux/cli/bin/' + basename(script));
  if (!trustedCurrent && !packagePath) return false;
  try {
    // npm/pnpm may link package directories, but a substituted script file or
    // manifest is not a recognized package entry. Never import its code.
    if (lstatSync(script, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    const manifestPath = join(dirname(dirname(script)), 'package.json');
    const info = lstatSync(manifestPath, { throwIfNoEntry: false });
    if (info) {
      if (info.isSymbolicLink() || !info.isFile() || info.size > 1048576) return false;
      if (JSON.parse(readFileSync(manifestPath, 'utf8')).name !== '@mindmux/cli') return false;
    }
    // Missing old package files are the reason this migration is needed.
    return true;
  } catch { return false; }
}
function launcherIdentity(launcher, scope) {
  if (launcher.kind === 'runtime') {
    if (launcher.command !== join(scope.home, 'runtime/mmx')) return false;
    try { return !lstatSync(launcher.command, { throwIfNoEntry: false })?.isSymbolicLink(); }
    catch { return false; }
  }
  return nodePath(launcher.command, scope.currentNode ?? process.execPath)
    && scriptIdentity(launcher.script, scope.currentCli ?? localCli);
}
function validScope(scope) {
  return plain(scope) && validPath(scope.project) && validPath(scope.home);
}

/** Only a recorded MMX template may authorize path-only hook relocation. */
export function equivalentHookCommand(actual, recorded, scope) {
  if (!validScope(scope) || !agents.has(scope.agent) || !operations.has(scope.operation)) return false;
  const left = parseManagedHook(actual), right = parseManagedHook(recorded);
  if (!left || !right) return false;
  for (const key of ['home', 'project', 'agent', 'operation']) {
    if (left[key] !== scope[key] || right[key] !== scope[key]) return false;
  }
  return launcherIdentity(left.launcher, scope) && launcherIdentity(right.launcher, scope);
}

function mcpShape(entry, scope) {
  if (!plain(entry) || !validPath(entry.command) || !Array.isArray(entry.args)
    || entry.args.some(arg => typeof arg !== 'string') || !plain(entry.env)
    || entry.env.MINDMUX_HOME !== scope.home) return null;
  const args = entry.args;
  let launcher, rest;
  if (args.length === 5) {
    launcher = { kind: 'node-cli', command: entry.command, script: args[0] };
    rest = args.slice(1);
  } else if (args.length === 4) {
    launcher = { kind: 'runtime', command: entry.command };
    rest = args;
  } else return null;
  if (rest[0] !== '--project' || rest[1] !== scope.project || rest[2] !== 'mcp' || rest[3] !== 'serve'
    || !launcherIdentity(launcher, scope)) return null;
  return launcher;
}

/** Compare structured MCP entries, keeping every non-launcher property exact. */
export function equivalentMcpLauncher(actual, recorded, scope) {
  if (!validScope(scope) || !mcpShape(actual, scope) || !mcpShape(recorded, scope)) return false;
  // env, custom fields, timeout policy and tool selection must not change.
  const properties = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !['command', 'args'].includes(key)));
  if (!sameConfiguration(properties(actual), properties(recorded))) return false;
  // No transport alternatives may hide beside a recognized stdio launcher.
  if (['url', 'serverUrl', 'httpUrl', 'sseUrl', 'bearer_token_env_var', 'headers', 'http_headers', 'oauth'].some(key => own(actual, key))
    || (own(actual, 'type') && actual.type !== 'stdio')) return false;
  return true;
}
