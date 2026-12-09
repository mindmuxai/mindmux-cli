import { launcher } from './host-config.mjs';
import { BRAIN_OPERATIONS, BRAIN_FIELDS, brainInputSchema } from './command-schema.mjs';
import { CliError, errorResult, usageError } from './errors.mjs';
import { VERSION } from './version.mjs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { requireBinding, writeJson } from './storage.mjs';
import { withCloud } from './cloud.mjs';
import { CLI_BIN } from './integrations.mjs';
import { MEMORY_POLICY } from './agent-policy.mjs';
import { assertBrainTarget, targetKey } from './target-key.mjs';
import { MODERN_AGENTS } from './modern-hosts.mjs';

const operations = Object.keys(BRAIN_OPERATIONS);
const brainTool = {
  name: 'mindmux_brain',
  description: `Read/write only the Brain bound to this project. Use operation=status before proactive work without hook context. Bodies are plain Markdown, not JSON-escaped strings.
${MEMORY_POLICY}

## Review through this facade
When a hook supplies reviewToken, pass it on mutations, then operation=review before the final answer. Outcomes: saved (verified writes), no-changes, already-covered (requires id), deferred (failure), delegated (optional worker). Include a factual reason in the user's language. Raw Cloud writes cannot register token-bearing evidence. A standalone delegated handoff can omit the parent token; use its returned worker token. Review is local metadata, not a Page.`,
  inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: operations }, ...BRAIN_FIELDS },
    required: ['operation'], additionalProperties: false,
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
  bindingKey ??= targetKey(root);
  const argv = [CLI_BIN, '--project', root, '--json', 'brain', args.operation];
  const positional = [];
  if (args.operation === 'recover') positional.push(args.operationId || '');
  if (['read', 'update', 'append', 'archive'].includes(args.operation)) positional.push(args.id || '');
  if (['read-root', 'update-root'].includes(args.operation)) positional.push(args.slug || '');
  if (['search', 'recall'].includes(args.operation)) positional.push(args.query || '');
  for (const key of ['id', 'title', 'category', 'status', 'source', 'expectedVersion', 'changeKind', 'summary', 'kind', 'reviewToken', 'outcome', 'reason']) {
    if (key === 'id' && !['create', 'review'].includes(args.operation)) continue;
    const flag = { expectedVersion: 'expected-version', changeKind: 'change-kind', reviewToken: 'review-token' }[key] || key;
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

export async function serveMcp(root) {
  const host = MODERN_AGENTS.includes(process.env.MINDMUX_PROJECT_HOST) ? process.env.MINDMUX_PROJECT_HOST : undefined;
  const target = requireBinding(root);
  // Antigravity adds toolSummary to the outer schema. A strict oneOf branch would reject it.
  const { oneOf, ...flatSchema } = brainTool.inputSchema;
  const advertisedTool = host === 'antigravity' ? { ...brainTool, inputSchema: flatSchema } : brainTool;
  const key = targetKey(root);
  const ensureTarget = () => assertBrainTarget(root, { target, bindingKey: key });
  const server = new Server({ name: 'mindmux-cli', version: VERSION }, { capabilities: { tools: {} },
    instructions: `MindMux Project Brain. The explicit binding is ${target.kind === 'cloud' ? target.brainId : target.directory}. Cloud tools share CLI login.
${MEMORY_POLICY}
Use the advertised schemas for parameters. If a hook supplies a reviewToken, include it on facade mutations and register the truthful review outcome before the final answer. Raw Cloud tools cannot register this evidence.` });
  ensureTarget();
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    ensureTarget();
    if (host || target.kind !== 'cloud') return { tools: [advertisedTool] };
    return withCloud(target.server, async call => {
      const { tools } = await call.listTools();
      ensureTarget();
      return { tools: [brainTool, ...tools.filter(tool => tool.name !== brainTool.name).map(tool => {
        if (!tool.inputSchema?.properties?.brainId) return tool;
        return { ...tool, inputSchema: { ...tool.inputSchema,
          properties: { ...tool.inputSchema.properties, brainId: { type: 'string', const: target.brainId, default: target.brainId } },
          required: (tool.inputSchema.required || []).filter(key => key !== 'brainId') } };
      })] };
    });
  });
  const record = (tool, operation) => {
    const client = server.getClientVersion()?.name;
    if (!client || client === 'mindmux-setup-check') return;
    // Diagnostics must never turn a completed write into an apparent failure.
    try { writeJson(join(root, '.mindmux/cli', host ? `last-mcp-${host}.json` : 'last-mcp-tool.json'), {
      time: new Date().toISOString(), targetKey: key,
      event: 'tool-call', status: 'success', client, tool, ...(host ? { agent: host } : {}), ...(operation ? { operation } : {}),
    }); } catch {}
  };
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      ensureTarget();
      const { name, arguments: args = {} } = request.params;
      if (name === brainTool.name) {
        const input = { ...args };
        if (host === 'antigravity') delete input.toolSummary;
        const result = await runBrainTool(root, input, key);
        record(name, args.operation);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (host || target.kind !== 'cloud') throw new Error('Unknown tool.');
      const result = await withCloud(target.server, async call => {
        const tool = (await call.listTools()).tools.find(tool => tool.name === name);
        ensureTarget();
        if (!tool) throw new Error('Unknown Cloud tool.');
        if (tool.inputSchema?.properties?.brainId) {
          if (args.brainId !== undefined && args.brainId !== target.brainId) throw new Error('Tool brainId differs from the project binding. Rebind explicitly.');
          return call.raw(name, { ...args, brainId: target.brainId });
        }
        return call.raw(name, args);
      });
      if (!result.isError) record(name);
      return result;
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
