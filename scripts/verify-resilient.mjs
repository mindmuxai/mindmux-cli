// Opt-in live verification. Uses one explicitly selected existing Brain only.
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { withCloud } from '../src/cloud.mjs';
import { DEFAULT_SERVER, writeJson } from '../src/storage.mjs';
const { values } = parseArgs({ options: { 'brain-id': { type: 'string' }, output: { type: 'string' }, confirm: { type: 'boolean' } } });
if (!values.confirm || !values['brain-id'] || !values.output) throw new Error('Pass --brain-id ID --output PATH --confirm for one authorized test Brain.');
const brainId = values['brain-id'], output = resolve(values.output), project = join(output, 'project');
mkdirSync(project, { recursive: true });
const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const created = [], calls = [], checks = [];
const run = async (args, input = '', { root = project, env = {}, fail = false } = {}) => new Promise((resolveRun, reject) => {
  const child = execFile(process.execPath, [bin, '--project', root, '--json', ...args], { env: { ...process.env, MINDMUX_NO_UPDATE_CHECK: '1', ...env }, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    let result; try { result = JSON.parse(stdout); } catch { return reject(new Error(stderr || stdout)); }
    if (fail ? !error : error) return reject(new Error(JSON.stringify(result)));
    resolveRun(result);
  });
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); }); child.stdin.end(input);
});
const check = async (name, work) => { await work(); checks.push(name); console.log('PASS ' + name); };
const target = await run(['brain', 'bind', '--brain-id', brainId]);
assert.equal(target.brainId, brainId);
writeJson(join(output, 'target.json'), target);
// Keep the proxy on one live upstream session. Reconnecting for every read
// would consume the per-call deadline before the requested fault is reached.
await withCloud(DEFAULT_SERVER, verifyWithProxy);
async function verifyWithProxy(upstream) {
  const tools = await upstream.listTools();
  const allowed = new Set(['resolve_brain', 'read_brain_index', 'list_pages', 'list_root_pages', 'read_page', 'read_root_page', 'search_pages', 'create_page', 'update_compiled_truth', 'append_timeline', 'archive_page']);
  const prefix = 'mmx-workflow-' + new Date().toISOString().slice(0, 10).replaceAll('-', '') + '-' + randomUUID().slice(0, 8);
  let fault = {}, http;
  const transports = new Set();
  http = createServer(async (req, res) => {
    const mcp = new Server({ name: 'scoped-live-fault-proxy', version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.tools.filter(tool => allowed.has(tool.name)) }));
    mcp.setRequestHandler(CallToolRequestSchema, async request => {
      const { name, arguments: args = {} } = request.params;
      if (!allowed.has(name) || args.brainId !== brainId) throw new Error('Refusing tool or Brain outside the authorized live test.');
      if (['create_page', 'update_compiled_truth', 'append_timeline', 'archive_page'].includes(name) && !String(args.id).startsWith(prefix)) throw new Error('Refusing mutation of a pre-existing Page.');
      calls.push({ name, brainId: args.brainId, ...(args.id ? { id: args.id } : {}) });
      const temporary = () => ({ isError: true, structuredContent: { code: 503, error: 'Simulated temporary read failure' }, content: [{ type: 'text', text: 'Simulated temporary read failure' }] });
      if (fault.search && name === 'search_pages') return temporary();
      if (fault.read === args.id && name === 'read_page') { fault.read = undefined; return temporary(); }
      const result = await upstream.raw(name, args);
      if (!result.isError && name === 'update_compiled_truth' && fault.afterWrite === args.id) {
        fault.read = args.id; fault.afterWrite = undefined;
      }
      if (!result.isError && name === 'update_compiled_truth' && fault.lostResponse === args.id) {
        fault.lostResponse = undefined;
        return { isError: true, structuredContent: { code: 'WRITE_RESPONSE_LOST', error: 'Simulated lost write response' }, content: [{ type: 'text', text: 'Simulated lost write response' }] };
      }
      return result;
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    transports.add(transport);
    res.on('close', () => { transports.delete(transport); transport.close(); mcp.close(); });
    try {
      await mcp.connect(transport);
      let body = ''; for await (const chunk of req) body += chunk;
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    } catch (error) { if (!res.headersSent) res.writeHead(500).end('Scoped test proxy failed.'); }
  });
  await new Promise(resolveServer => http.listen(0, '127.0.0.1', resolveServer));
  const proxyUrl = `http://127.0.0.1:${http.address().port}/mcp`, proxyRoot = join(output, 'fault-project'), proxyHome = join(output, 'fault-home');
  writeJson(join(proxyRoot, '.mindmux/preferences.json'), { cloudBrain: { enabled: true, brainId }, mindmuxCli: { server: proxyUrl } });
  writeJson(join(proxyHome, 'auth', createHash('sha256').update(proxyUrl).digest('hex') + '.json'), { tokens: { access_token: 'local-fault-proxy-only', token_type: 'Bearer' } });
  const proxied = { root: proxyRoot, env: { MINDMUX_HOME: proxyHome } };
  const newPage = async (suffix, token) => {
    const id = prefix + '-' + suffix; created.push(id);
    const result = await run(['brain', 'create', '--id', id, '--title', 'CLI 工作流隔离验证', '--category', 'reference', '--source', '用户授权在指定测试项目验证 CLI', ...(token ? ['--review-token', token] : [])], '本页仅用于 CLI 工作流隔离验证，不代表产品决策。读取时请注意这是测试数据。');
    return { id, result };
  };
  try {
    const page = await newPage('network');
    await check('read/write verification uses the selected existing Brain', async () => {
      assert.equal((await run(['brain', 'read', page.id])).version, page.result.version);
      const index = await run(['brain', 'index']); assert.ok(index.pages.some(item => item.id === page.id));
    });
    await check('partial recall preserves the current index after injected search failures', async () => {
      fault.search = true;
      const result = await run(['brain', 'recall', prefix], '', proxied);
      assert.equal(result.partial, true); assert.ok(result.count > 0); assert.match(result.context, /CLI 工作流隔离验证/);
      fault.search = false;
    });
    await check('an acknowledged write can recover a failed read-back without replay', async () => {
      fault.afterWrite = page.id;
      const before = calls.filter(call => call.name === 'update_compiled_truth').length;
      const failure = await run(['brain', 'update', page.id, '--expected-version', String(page.result.version), '--summary', '验证读回失败恢复'], '本页验证写入已确认后读取暂时失败的恢复路径，不代表产品决策。', { ...proxied, fail: true });
      assert.equal(failure.recovery.state, 'verification-pending');
      const recovered = await run(['brain', 'recover', failure.operationId], '', proxied);
      assert.equal(recovered.state, 'verified'); assert.equal(recovered.writeReplayed, false);
      assert.equal(calls.filter(call => call.name === 'update_compiled_truth').length - before, 1);
    });
    await check('a committed write with a lost response remains unknown and is never replayed', async () => {
      const current = await run(['brain', 'read', page.id]);
      fault.lostResponse = page.id;
      const before = calls.filter(call => call.name === 'update_compiled_truth').length;
      const failure = await run(['brain', 'update', page.id, '--expected-version', String(current.version), '--summary', '验证响应丢失不会重放'], '本页验证响应丢失后的保守核实路径，不代表产品决策。', { ...proxied, fail: true });
      assert.equal(failure.recovery.state, 'content-matches'); assert.equal(failure.outcome, 'unknown');
      assert.equal((await run(['brain', 'recover', failure.operationId], '', proxied)).state, 'content-matches');
      assert.equal(calls.filter(call => call.name === 'update_compiled_truth').length - before, 1);
      assert.match((await run(['brain', 'read', page.id])).page.compiledTruth, /响应丢失/);
    });
    await check('delegated maintenance survives parent Stop and writes with a separate receipt', async () => {
      const input = { cwd: project, session_id: prefix, turn_id: 'one', prompt: '测试用户已确认的知识维护' };
      const context = await run(['hook', 'prompt', '--agent', 'codex'], JSON.stringify(input));
      const token = context.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
      const delegation = await run(['brain', 'review', '--review-token', token, '--outcome', 'delegated', '--reason', '测试可选原生子 Agent 的维护凭据']);
      assert.equal(delegation.saved, false); assert.notEqual(delegation.reviewToken, token);
      assert.deepEqual(await run(['hook', 'stop', '--agent', 'codex'], JSON.stringify(input)), {});
      await newPage('delegated', delegation.reviewToken);
      assert.equal((await run(['brain', 'review', '--review-token', delegation.reviewToken, '--outcome', 'saved', '--reason', '已写入并读回核对测试数据'])).reviewed, true);
      assert.ok((await run(['status'])).maintenance.some(item => item.status === 'saved'));
    });
    writeJson(join(output, 'results.json'), { passed: true, brainId, projectName: target.name, checks, createdPageIds: created, proxyCalls: calls });
  } finally {
    fault = {};
    for (const id of created) {
      try { await run(['brain', 'archive', id]); console.log('Archived test Page ' + id); } catch (error) { console.error('Cleanup needs attention for ' + id + ': ' + error.message); }
    }
    for (const transport of transports) await transport.close();
    await new Promise(resolveServer => { http.close(resolveServer); http.closeAllConnections(); });
    rmSync(proxyHome, { recursive: true, force: true });
  }
}
