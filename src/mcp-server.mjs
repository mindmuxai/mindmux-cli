import { launcher } from './host-config.mjs';
import { BRAIN_OPERATIONS, BRAIN_FIELDS, brainInputSchema } from './command-schema.mjs';
import { CliError, errorResult, usageError } from './errors.mjs';
import { VERSION } from './version.mjs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './storage.mjs';
import { withCloud } from './cloud.mjs';
import { CLI_BIN } from './integrations.mjs';
import { selectBrain, cloudEndpoint } from './brain-target.mjs';
import { workspaceRouter } from './mcp-workspace.mjs';
import { MEMORY_POLICY } from './agent-policy.mjs';
import { assertBrainTarget, targetKey } from './target-key.mjs';
import { MODERN_AGENTS } from './modern-hosts.mjs';

const operations = Object.keys(BRAIN_OPERATIONS);
const brainTool = {
  name: 'mindmux_brain',
  description: `Read/write the project default Brain, or an explicitly specified Cloud brainId without rebinding. Cloud permissions apply. Use operation=status before proactive work without hook context. Bodies are plain Markdown, not JSON-escaped strings.
${MEMORY_POLICY}

## Review through this facade
When a hook supplies reviewToken, pass it on mutations, then operation=review before the final answer. Outcomes: saved (verified writes), no-changes, already-covered (requires id), deferred (failure), delegated (optional worker). Include a factual reason in the user's language. Raw Cloud writes cannot register token-bearing evidence. A standalone delegated handoff can omit the parent token; use its returned worker token. Review is local metadata, not a Page.`,
  inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: operations }, ...BRAIN_FIELDS },
    required: ['operation'], additionalProperties: false, dependentRequired: { server: ['brainId'] },
    oneOf: operations.map(operation => {
      const input = brainInputSchema(operation);
      return { ...input, properties: { operation: { const: operation }, ...input.properties }, required: ['operation', ...input.required] };
    }),
  },
};
export function runBrainTool(root, args = {}, bindingKey) {
  if (!operations.includes(args.operation)) throw usageError('Unknown Brain operation.');
  if (Object.keys(args).some(key => !['operation', ...BRAIN_OPERATIONS[args.operation].fields].includes(key))) throw usageError('Unknown Brain argument.');
  for (const [key, value] of Object.entries(args)) if (typeof value !== 'string') throw usageError(`${key} must be a string.`);
  // The CLI resolves project aliases before it checks the same binding key.
  root = realpathSync(root);
  bindingKey ??= selectBrain(root, args).bindingKey;
  const argv = [CLI_BIN, '--project', root, '--json', 'brain', args.operation];
  const positional = [];
  if (args.operation === 'recover') positional.push(args.operationId || '');
  if (['read', 'update', 'append', 'archive'].includes(args.operation)) positional.push(args.id || '');
  if (['read-root', 'update-root'].includes(args.operation)) positional.push(args.slug || '');
  if (['search', 'recall'].includes(args.operation)) positional.push(args.query || '');
  for (const key of ['brainId', 'server', 'id', 'title', 'category', 'status', 'source', 'expectedVersion', 'changeKind', 'summary', 'kind', 'reviewToken', 'outcome', 'reason']) {
    if (key === 'id' && !['create', 'review'].includes(args.operation)) continue;
    const flag = { brainId: 'brain-id', expectedVersion: 'expected-version', changeKind: 'change-kind', reviewToken: 'review-token' }[key] || key;
    if (args[key] !== undefined) argv.push(`--${flag}=${args[key]}`);
  }
  if (positional.length) argv.push('--', ...positional);
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, argv, { cwd: root, env: { ...process.env, MINDMUX_MCP_BINDING_KEY: bindingKey }, timeout: 25000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        let result;
        try { result = JSON.parse(stdout); } catch {}
        if (result?.status === 'error') {
          const failure = new CliError(result.code, result.error, { next: result.next, outcome: result.outcome, retryable: result.retryable });
          if (result.operationId) { failure.operationId = result.operationId; failure.recovery = result.recovery; }
          if (result.upstreamCode !== undefined) failure.upstreamCode = result.upstreamCode;
          return reject(failure);
        }
        return reject(new CliError('CLI_SUBPROCESS_FAILED', stderr.trim() || error.message, { outcome: 'unknown' }));
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('CLI returned invalid JSON.')); }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(args.body || '');
  });
}

export async function serveMcp(startupRoot, options = {}) {
  const host = MODERN_AGENTS.includes(process.env.MINDMUX_PROJECT_HOST) ? process.env.MINDMUX_PROJECT_HOST : undefined;
  const { oneOf, ...flatSchema } = brainTool.inputSchema;
  const advertisedTool = host === 'antigravity' ? { ...brainTool, inputSchema: flatSchema } : brainTool;
  const endpointFor = scope => cloudEndpoint(scope?.root ?? (options.pinned !== false ? startupRoot : undefined), options.server);
  const server = new Server({ name: 'mindmux-cli', version: VERSION }, { capabilities: { tools: { listChanged: true } },
    instructions: `MindMux Brain. Project bindings are defaults, not access restrictions. Use status to inspect the current default; an explicit brainId selects another Cloud Brain for that operation without rebinding. Never infer a default from the server process startup directory. Cloud tools share CLI login.
${MEMORY_POLICY}
Use the advertised schemas. If a hook supplies a reviewToken, include it on facade mutations and register the truthful review outcome. Raw Cloud tools cannot register this evidence.` });
  const router = workspaceRouter(server, startupRoot, options);
  server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    router.changed();
    void server.sendToolListChanged().catch(() => {});
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (host) return { tools: [advertisedTool] };
    let scope;
    try { scope = await router.workspace(); } catch { /* Tools remain discoverable without a default. */ }
    if (scope?.selection.target.kind === 'local') return { tools: [advertisedTool] };
    try { return await withCloud(endpointFor(scope), async call => {
      const { tools } = await call.listTools();
      return { tools: [brainTool, ...tools.filter(tool => tool.name !== brainTool.name).map(tool => {
        if (!tool.inputSchema?.properties?.brainId) return tool;
        // Keep the upstream schema/constraints. Omission requests the current
        // project default; an explicit ID is passed through without substitution.
        return { ...tool, inputSchema: { ...tool.inputSchema,
          required: (tool.inputSchema.required || []).filter(key => key !== 'brainId') } };
      })] };
    }); } catch {
      // The facade must remain discoverable before login and during Cloud
      // outages. Its calls report the actual error; no target is substituted.
      return { tools: [advertisedTool] };
    }
  });
  const record = (scope, selected, tool, operation) => {
    const client = server.getClientVersion()?.name;
    if (!client || client === 'mindmux-setup-check') return;
    try { writeJson(join(scope.root, '.mindmux/cli', host ? `last-mcp-${host}.json` : 'last-mcp-tool.json'), {
      time: new Date().toISOString(), targetKey: selected?.bindingKey || targetKey(scope.root),
      event: 'tool-call', status: 'success', client, tool, ...(host ? { agent: host } : {}), ...(operation ? { operation } : {}),
    }); } catch {}
  };
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const { name, arguments: args = {} } = request.params;
      if (name === brainTool.name) {
        const input = { ...args };
        if (host === 'antigravity') delete input.toolSummary;
        const scope = await router.workspace(input.brainId !== undefined);
        if (input.brainId !== undefined && input.server === undefined && options.server !== undefined) input.server = options.server;
        const selected = input.brainId !== undefined ? selectBrain(scope.root, input) : scope.selection;
        scope.check();
        const result = await runBrainTool(scope.root, input, selected.bindingKey);
        record(scope, selected, name, args.operation);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (host) throw new Error('Unknown tool.');
      const endpointScope = await router.workspace(true);
      const endpoint = endpointFor(endpointScope);
      return await withCloud(endpoint, async call => {
        const tool = (await call.listTools()).tools.find(tool => tool.name === name);
        if (!tool) throw new Error('Unknown Cloud tool.');
        let scope, selected, input = args;
        if (tool.inputSchema?.properties?.brainId) {
          const explicit = args.brainId !== undefined;
          scope = await router.workspace(explicit);
          if (explicit) {
            selected = selectBrain(scope.root, { brainId: args.brainId, server: endpoint });
          } else {
            selected = scope.selection;
            if (selected.target.kind !== 'cloud') throw usageError('This operation needs an explicit Cloud brainId; the project default is not Cloud.');
            if (selected.target.server !== endpoint) throw usageError('The project default uses another Cloud endpoint. Use the facade with an explicit brainId/server or a project-scoped connection.');
            input = { ...args, brainId: selected.target.brainId };
          }
          scope.check();
          if (!explicit) assertBrainTarget(scope.root, selected);
        }
        endpointScope.check();
        const result = await call.raw(name, input);
        if (!result.isError && scope) record(scope, selected, name);
        return result;
      });
    } catch (error) { return { isError: true, content: [{ type: 'text', text: JSON.stringify(errorResult(error)) }] }; }
  });
  await server.connect(new StdioServerTransport());
  return server;
}

// Legacy hosts share one launcher profile. Each modern host has its own
// project-scope environment and may expose a different tool schema.
export async function probeHostLaunchers(root, agents, probe = probeMcp) {
  const profiles = new Map();
  for (const agent of agents) {
    const profile = MODERN_AGENTS.includes(agent) ? agent : 'legacy';
    if (!profiles.has(profile)) profiles.set(profile, { agents: [], launch: launcher(root, agent) });
    profiles.get(profile).agents.push(agent);
  }
  return Promise.all([...profiles.values()].map(async ({ agents: hostAgents, launch }) => {
    try {
      const result = await probe(root, {}, launch);
      return { ...result, agents: hostAgents, connected: result.connected ?? result.recall === true };
    }
    catch (error) { return { agents: hostAgents, connected: false, error: error.message }; }
  }));
}

// Probe the exact launcher written to host config, without a model or a write.
export async function probeMcp(root, env = {}, launch = launcher(root)) {
  const client = new Client({ name: 'mindmux-setup-check', version: VERSION });
  const transport = new StdioClientTransport({ command: launch.command, args: launch.args, cwd: root, env: { ...process.env, ...launch.env, ...env }, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  try {
    await client.connect(transport, { timeout: 10000 });
    const { tools } = await client.listTools({}, { timeout: 20000 });
    const result = await client.callTool({ name: 'mindmux_brain', arguments: { operation: 'recall', query: 'project context' } }, undefined, { timeout: 25000 });
    if (result.isError) throw new Error(result.content?.find(item => item.type === 'text')?.text || 'Recall failed.');
    return { connected: true, toolCount: tools.length, recall: true };
  } finally { await client.close().catch(() => {}); }
}
