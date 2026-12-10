import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListRootsRequestSchema, ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { mergePreferences, writeJson } from '../src/storage.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mmx routing 'quoted' ")));
  const a = join(dir, 'a'), b = join(dir, 'b'), unbound = join(dir, 'unbound');
  for (const path of [a, b, unbound]) mkdirSync(path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, a, b, unbound, env: { ...process.env, MINDMUX_HOME: join(dir, 'home'), MINDMUX_PROJECT_HOST: '', MINDMUX_MCP_BINDING_KEY: '', MINDMUX_NO_UPDATE_CHECK: '1' } };
}
function cli(f, root, args, input = '', fail = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, '--project', root, '--json', ...args], { cwd: root, env: f.env, timeout: 20000 }, (error, stdout, stderr) => {
      if (Boolean(error) !== fail) return reject(new Error(stderr || stdout));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(stdout || stderr)); }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); }); child.stdin.end(input);
  });
}
async function connect(t, f, { cwd = f.a, project, roots, server } = {}) {
  let current = roots, requested = 0;
  const client = new Client({ name: 'routing-regression', version: '1' }, { capabilities: roots === undefined ? {} : { roots: { listChanged: true } } });
  if (roots !== undefined) client.setRequestHandler(ListRootsRequestSchema, () => {
    requested++;
    return { roots: current.map(path => ({ uri: path.startsWith('file:') ? path : pathToFileURL(path).href })) };
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, ...(project ? ['--project', project] : []), 'mcp', 'serve', ...(server ? ['--server', server] : [])], cwd, env: f.env, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  await client.connect(transport); t.after(() => client.close());
  return { client, requested: () => requested, roots: async value => { current = value; await client.sendRootsListChanged(); },
    raw: async (name, args) => { const result = await client.callTool({ name, arguments: args }); return { ...JSON.parse(result.content[0].text), isError: Boolean(result.isError) }; },
    call: async args => { const result = await client.callTool({ name: 'mindmux_brain', arguments: args }); return { ...JSON.parse(result.content[0].text), isError: Boolean(result.isError) }; } };
}
const create = id => ({ operation: 'create', id, title: '测试规则', category: 'decision', body: '用户确认的路由规则。', source: '隔离测试' });

test('global MCP uses client workspace B rather than startup A, follows roots changes, and never writes A implicitly', async t => {
  const f = fixture(t);
  for (const root of [f.a, f.b]) await cli(f, root, ['init', '--local']);
  const mcp = await connect(t, f, { roots: [f.b] });
  assert.equal((await mcp.call({ operation: 'status' })).directory, join(f.b, 'brain'));
  assert.equal((await mcp.call(create('only-b'))).isError, false);
  assert.equal((await cli(f, f.a, ['brain', 'list'])).pages.length, 0);
  assert.equal((await cli(f, f.b, ['brain', 'list'])).pages[0].id, 'only-b');
  await mcp.roots([f.a]);
  assert.equal((await mcp.call({ operation: 'status' })).directory, join(f.a, 'brain'));
  await mcp.roots([f.b]);
  assert.equal((await mcp.call({ operation: 'list' })).pages[0].id, 'only-b');
  assert.ok(mcp.requested() >= 4);
  // Canonicalized aliases are one root, not ambiguous workspaces.
  const alias = join(f.dir, 'b-alias'); symlinkSync(f.b, alias);
  await mcp.roots([f.b, alias]);
  assert.equal((await mcp.call({ operation: 'status' })).directory, join(f.b, 'brain'));
});

test('missing, empty, ambiguous or unavailable roots cannot fall back to startup Brain; pinned default is checked', async t => {
  const f = fixture(t);
  for (const root of [f.a, f.b]) await cli(f, root, ['init', '--local']);
  for (const roots of [undefined, [], [f.a, f.b], [join(f.dir, 'missing')], [pathToFileURL(f.b).href + '?bad=1']]) {
    const mcp = await connect(t, f, { roots });
    const result = await mcp.call(create('must-not-write'));
    assert.equal(result.isError, true); assert.match(result.code, /^WORKSPACE_/);
  }
  const pinned = await connect(t, f, { project: f.a, roots: [f.b] });
  assert.equal((await pinned.call({ operation: 'status' })).isError, true);
  await pinned.roots([f.a, f.b]);
  assert.equal((await pinned.call({ operation: 'status' })).directory, join(f.a, 'brain'));
  const noRoots = await connect(t, f, { project: f.a });
  assert.equal((await noRoots.call({ operation: 'status' })).directory, join(f.a, 'brain'));
  assert.equal((await cli(f, f.a, ['brain', 'list'])).pages.length, 0);
});

async function cloud(t, f) {
  const pages = new Map(), calls = []; let failRead, onList;
  const toolNames = ['resolve_brain', 'read_page', 'create_page', 'list_pages', 'read_brain_index', 'list_root_pages', 'search_pages', 'update_compiled_truth', 'append_timeline', 'archive_page', 'reindex_brain'];
  const server = createServer(async (req, res) => {
    const mcp = new Server({ name: 'route-cloud', version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => { await onList?.(); return { tools: toolNames.map(name => ({ name, inputSchema: { type: 'object', properties: { brainId: { type: 'string', minLength: 1 } }, required: ['brainId'] } })) }; });
    mcp.setRequestHandler(CallToolRequestSchema, async request => {
      const { name, arguments: args } = request.params; calls.push({ name, args });
      const reply = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      const failure = (message, code = 'FORBIDDEN') => ({ ...reply({ error: message, code }), isError: true });
      if (args.brainId === 'denied') return failure('Permission denied by Cloud');
      if (args.brainId === 'missing') return name === 'resolve_brain' ? reply({ status: 'unavailable' }) : failure('Not found', 'NOT_FOUND');
      const key = args.brainId + ':' + args.id;
      if (name === 'resolve_brain') return reply({ status: 'resolved', brain: { name: args.brainId } });
      if (name === 'read_page') {
        if (failRead === key) { failRead = null; return failure('Temporary read-back failure', 'UNAVAILABLE'); }
        return pages.has(key) ? reply(pages.get(key)) : failure('Page missing', 'NOT_FOUND');
      }
      if (name === 'create_page') {
        if (pages.has(key)) return failure('Already exists', 'CONFLICT');
        const page = { ...args, version: 1 }; pages.set(key, page); return reply(page);
      }
      if (['update_compiled_truth', 'append_timeline', 'archive_page'].includes(name)) {
        const current = pages.get(key);
        if (!current || (args.expectedVersion && current.version !== args.expectedVersion)) return failure('Version conflict', 'VERSION_CONFLICT');
        const page = { ...current, ...args, version: current.version + 1, ...(name === 'archive_page' ? { status: 'archived' } : {}) };
        pages.set(key, page); return reply(page);
      }
      const list = [...pages.entries()].filter(([key]) => key.startsWith(args.brainId + ':')).map(([, value]) => value);
      if (name === 'list_pages' || name === 'search_pages') return reply({ pages: list });
      if (name === 'list_root_pages') return reply({ rootPages: [] });
      return reply({ body: '# Index', pages: list, rootPages: [], count: list.length, generated: name === 'reindex_brain' });
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    let body = ''; for await (const chunk of req) body += chunk;
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  writeJson(join(f.env.MINDMUX_HOME, 'auth', createHash('sha256').update(endpoint).digest('hex') + '.json'), { tokens: { access_token: 'fixture-only', token_type: 'Bearer' } });
  for (const [root, brainId] of [[f.a, 'A'], [f.b, 'B']]) mergePreferences(root, { cloudBrain: { enabled: true, brainId }, mindmuxCli: { server: endpoint } });
  return { endpoint, calls, onList: value => { onList = value; }, pages, failRead: key => { failRead = key; } };
}

test('CLI and facade explicit Cloud access bypass only the default, preserve bindings, and never fall back on errors', async t => {
  const f = fixture(t), c = await cloud(t, f);
  const before = readFileSync(join(f.a, '.mindmux/preferences.json'), 'utf8');
  const mcp = await connect(t, f, { project: f.a });
  const saved = await mcp.call({ ...create('shared-id'), brainId: 'B' });
  assert.equal(saved.isError, false);
  assert.equal((await cli(f, f.a, ['brain', 'read', 'shared-id', '--brain-id', 'B'])).brainId, 'B');
  assert.equal((await mcp.call({ operation: 'read', id: 'shared-id', brainId: 'B' })).brainId, 'B');
  assert.equal(c.pages.has('A:shared-id'), false);
  assert.equal((await mcp.call({ operation: 'status' })).brainId, 'A');
  const tools = (await mcp.client.listTools()).tools;
  const raw = tools.find(tool => tool.name === 'read_page');
  assert.equal(raw.inputSchema.properties.brainId.const, undefined);
  assert.equal(raw.inputSchema.properties.brainId.minLength, 1);
  assert.equal(raw.inputSchema.required.includes('brainId'), false);
  assert.equal((await mcp.raw('read_page', { brainId: 'B', id: 'shared-id' })).brainId, 'B');
  for (const brainId of ['denied', 'missing', '']) {
    const result = await mcp.call({ ...create('must-not-fallback'), brainId });
    assert.equal(result.isError, true);
  }
  assert.equal(c.pages.has('A:must-not-fallback'), false);
  assert.equal(c.pages.has('B:must-not-fallback'), false);
  assert.equal(readFileSync(join(f.a, '.mindmux/preferences.json'), 'utf8'), before);
  assert.equal((await cli(f, f.a, ['brain', 'list', '--server', c.endpoint], '', true)).code, 'INVALID_ARGUMENT');
  assert.equal((await cli(f, f.unbound, ['brain', 'read', 'shared-id', '--brain-id', 'B', '--server', c.endpoint])).brainId, 'B');
  await cli(f, f.unbound, ['init', '--local']);
  assert.equal((await cli(f, f.unbound, ['brain', 'read', 'shared-id', '--brain-id', 'B', '--server', c.endpoint])).brainId, 'B');
});

test('global Cloud MCP defaults follow roots while explicit IDs work with missing/multiple/mismatched roots', async t => {
  const f = fixture(t), c = await cloud(t, f);
  const mcp = await connect(t, f, { roots: [f.b] });
  assert.equal((await mcp.call({ operation: 'status' })).brainId, 'B');
  assert.equal((await mcp.raw('create_page', { brainId: 'B', id: 'raw', title: 'Raw', category: 'decision', compiledTruth: 'B only', status: 'active' })).brainId, 'B');
  assert.equal((await mcp.raw('read_page', { id: 'raw' })).brainId, 'B');
  await mcp.roots([f.a]);
  assert.equal((await mcp.raw('read_page', { id: 'raw' })).isError, true);
  assert.equal((await mcp.raw('read_page', { id: 'raw', brainId: 'B' })).brainId, 'B');
  for (const roots of [undefined, [], [f.a, f.b]]) {
    const global = await connect(t, f, { roots, server: c.endpoint });
    assert.equal((await global.call({ operation: 'status' })).isError, true);
    assert.equal((await global.call({ operation: 'read', id: 'raw', brainId: 'B' })).brainId, 'B');
    assert.equal((await global.raw('read_page', { id: 'raw', brainId: 'B' })).brainId, 'B');
  }
  const pinned = await connect(t, f, { project: f.a, roots: [f.b] });
  assert.equal((await pinned.call({ operation: 'read', id: 'raw', brainId: 'B' })).brainId, 'B');
});

test('one review verifies same Page ID in different Brains; recovery never reads a different target', async t => {
  const f = fixture(t), c = await cloud(t, f);
  const context = await cli(f, f.a, ['hook', 'prompt', '--agent', 'codex'], JSON.stringify({ cwd: f.a, session_id: 'routing-review', turn_id: '1', prompt: '规则' }));
  const token = context.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  const mcp = await connect(t, f, { project: f.a });
  assert.equal((await mcp.call({ ...create('same-page'), reviewToken: token })).isError, false);
  assert.equal((await mcp.call({ ...create('same-page'), brainId: 'B', reviewToken: token })).isError, false);
  const records = readdirSync(join(f.a, '.mindmux/cli/writes')).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(f.a, '.mindmux/cli/writes', name))));
  const bRecord = records.find(record => record.selection.explicit);
  assert.equal(bRecord.selection.target.brainId, 'B');
  assert.equal((await mcp.call({ operation: 'recover', operationId: bRecord.id, reviewToken: token })).code, 'BINDING_CHANGED');
  assert.equal((await mcp.call({ operation: 'recover', operationId: bRecord.id, brainId: 'B', reviewToken: token })).state, 'verified');
  // Changing only B must invalidate saved, even though A has the same ID/version.
  c.pages.set('B:same-page', { ...c.pages.get('B:same-page'), version: 2 });
  assert.equal((await mcp.call({ operation: 'review', reviewToken: token, outcome: 'saved', reason: '已验证' })).isError, true);
  c.pages.set('B:same-page', { ...c.pages.get('B:same-page'), version: 1 });
  assert.equal((await mcp.call({ operation: 'review', reviewToken: token, outcome: 'saved', reason: '已验证' })).reviewed, true);
});

test('offline/global facade discovery works without a default or login; roots changes announce tool changes', async t => {
  const f = fixture(t);
  const mcp = await connect(t, f);
  assert.deepEqual((await mcp.client.listTools()).tools.map(tool => tool.name), ['mindmux_brain']);
  assert.equal(mcp.client.getServerCapabilities().tools.listChanged, true);
  const withRoots = await connect(t, f, { roots: [f.a] });
  let notified;
  const changed = new Promise(resolve => { notified = resolve; });
  const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  withRoots.client.setNotificationHandler(ToolListChangedNotificationSchema, () => notified());
  await withRoots.roots([f.b]);
  await Promise.race([changed, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Missing tools change notification')), 2000); timer.unref(); })]);
});

test('workspace endpoint wins over startup endpoint for explicit facade IDs; CLI-home endpoint is respected', async t => {
  const f = fixture(t), first = await cloud(t, f), second = await cloud(t, f);
  mergePreferences(f.a, { mindmuxCli: { server: first.endpoint } });
  mergePreferences(f.b, { mindmuxCli: { server: second.endpoint } });
  const mcp = await connect(t, f, { roots: [f.b] });
  assert.equal((await mcp.call({ ...create('endpoint-rule'), brainId: 'B' })).isError, false);
  assert.equal(first.pages.size, 0);
  assert.equal(second.pages.has('B:endpoint-rule'), true);
  assert.equal((await mcp.raw('read_page', { brainId: 'B', id: 'endpoint-rule' })).isError, false);
  assert.equal((await mcp.raw('read_page', { id: 'endpoint-rule' })).isError, false);
  assert.equal((await mcp.call({ operation: 'read', id: 'endpoint-rule', brainId: 'B', server: '' })).isError, true);
  assert.equal(first.pages.size, 0);
  writeJson(join(f.env.MINDMUX_HOME, 'config.json'), { server: second.endpoint });
  const target = await cli(f, f.unbound, ['brain', 'status', '--brain-id', 'B']);
  assert.equal(target.server, second.endpoint);
  assert.equal((await cli(f, f.unbound, ['brain', 'read', 'endpoint-rule', '--brain-id', 'B'])).brainId, 'B');
  // A local default retains its configured Cloud endpoint for explicit calls.
  await cli(f, f.a, ['init', '--local']);
  assert.equal((await cli(f, f.a, ['brain', 'status', '--brain-id', 'B'])).server, first.endpoint);
});

test('default and explicit writes to the same actual Brain replace one proof; completed covered-review retries are target-aware', async t => {
  const f = fixture(t), c = await cloud(t, f);
  mergePreferences(f.a, { cloudBrain: { enabled: true, brainId: 'A', name: 'Named default' } });
  const mcp = await connect(t, f, { project: f.a });
  const hook = async turn => {
    const context = await cli(f, f.a, ['hook', 'prompt', '--agent', 'codex'], JSON.stringify({ cwd: f.a, session_id: 'same-target-review', turn_id: turn, prompt: '规则' }));
    return context.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  };
  const token = await hook('1');
  assert.equal((await mcp.call({ ...create('same-target'), reviewToken: token })).isError, false);
  assert.equal((await mcp.call({ operation: 'update', id: 'same-target', brainId: 'A', expectedVersion: '1', summary: '已确认更新', body: '新的确定规则。', reviewToken: token })).isError, false);
  assert.equal((await mcp.call({ operation: 'review', reviewToken: token, outcome: 'saved', reason: '已验证' })).reviewed, true);
  const next = await hook('2');
  const review = { operation: 'review', reviewToken: next, outcome: 'already-covered', reason: '已覆盖', id: 'same-target' };
  assert.equal((await mcp.call(review)).reviewed, true);
  await cli(f, f.a, ['hook', 'stop', '--agent', 'codex'], JSON.stringify({ cwd: f.a, session_id: 'same-target-review', turn_id: '2' }));
  const before = c.calls.length;
  assert.equal((await mcp.call({ ...review, brainId: 'denied' })).isError, true);
  assert.equal(c.calls.length, before); // rejected as a closed receipt, never falsely accepted
  assert.equal((await mcp.call(review)).reviewed, true);
});

test('roots change during raw tool negotiation rejects the prepared request without a mutation', async t => {
  const f = fixture(t), c = await cloud(t, f);
  const mcp = await connect(t, f, { roots: [f.a] });
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  c.onList(async () => { entered(); await gate; });
  const pending = mcp.raw('create_page', { id: 'must-not-route', compiledTruth: 'Never dispatch', category: 'decision', title: 'test', status: 'active' });
  await started;
  await mcp.roots([f.b]);
  // A same-connection status round-trip ensures the notification was handled.
  assert.equal((await mcp.call({ operation: 'status' })).brainId, 'B');
  release();
  assert.equal((await pending).code, 'WORKSPACE_CHANGED');
  assert.equal(c.pages.size, 0);
});

test('a failed explicit read-back recovers only its original target and metadata project, without replay', async t => {
  const f = fixture(t), c = await cloud(t, f);
  c.failRead('B:recover-b');
  const mcp = await connect(t, f);
  const failed = await mcp.call({ ...create('recover-b'), brainId: 'B', server: c.endpoint });
  assert.equal(failed.isError, true); assert.ok(failed.operationId);
  assert.match(failed.next, /mcp-global/); assert.match(failed.next, /--brain-id 'B'/);
  const root = join(f.env.MINDMUX_HOME, 'mcp-global');
  const recovered = await cli(f, root, ['brain', 'recover', failed.operationId, '--brain-id', 'B', '--server', c.endpoint]);
  assert.equal(recovered.state, 'verified'); assert.equal(recovered.writeReplayed, false);
  const wrong = await cli(f, root, ['brain', 'recover', failed.operationId, '--brain-id', 'A', '--server', c.endpoint], '', true);
  assert.equal(wrong.code, 'BINDING_CHANGED');
  assert.equal(c.calls.filter(call => call.name === 'create_page').length, 1);
});

test('copyable recovery command preserves literal shell characters in project and CLI-home paths', async t => {
  const f = fixture(t);
  f.a = join(f.dir, "$HOME `printf SHOULD_NOT_EXPAND` 'back\\slash'"); mkdirSync(f.a);
  f.env.MINDMUX_HOME = join(f.dir, 'home-$HOME-`printf SHOULD_NOT_EXPAND`');
  const c = await cloud(t, f);
  c.failRead('B:shell-proof');
  const failed = await cli(f, f.a, ['brain', 'create', '--brain-id', 'B', '--id', 'shell-proof', '--title', 'Literal path', '--category', 'decision'], 'A confirmed rule.', true);
  assert.ok(failed.operationId);
  const command = failed.next.match(/^Run (.+) in the same project/)[1];
  const bindir = join(f.dir, 'bin'); mkdirSync(bindir); symlinkSync(bin, join(bindir, 'mmx'));
  const recovered = await new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-f', '-c', command], { cwd: f.unbound, env: { ...f.env, MINDMUX_HOME: 'intentionally-wrong', PATH: `${bindir}:${f.env.PATH}` } }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || stdout || error.message, { cause: error })); else resolve(JSON.parse(stdout));
    });
  });
  assert.equal(recovered.state, 'verified');
  assert.equal(c.calls.filter(call => call.name === 'create_page').length, 1);
});

test('explicit native handoff preserves the chosen target with and without a parent hook token', async t => {
  const f = fixture(t), c = await cloud(t, f);
  const context = await cli(f, f.a, ['hook', 'prompt', '--agent', 'codex'], JSON.stringify({ cwd: f.a, session_id: 'delegated-target', turn_id: '1', prompt: '规则' }));
  const token = context.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  const mcp = await connect(t, f, { project: f.a });
  const request = { operation: 'review', outcome: 'delegated', reason: '独立维护', brainId: 'B', reviewToken: token };
  const handoff = await mcp.call(request);
  assert.equal(handoff.brainId, 'B'); assert.equal(handoff.server, c.endpoint);
  assert.equal((await mcp.call(request)).reviewToken, handoff.reviewToken);
  assert.equal((await mcp.call({ ...request, brainId: 'A' })).isError, true);
  const standalone = await cli(f, f.unbound, ['brain', 'review', '--outcome', 'delegated', '--reason', '独立维护', '--brain-id', 'B', '--server', c.endpoint]);
  assert.equal(standalone.brainId, 'B');
  const worker = await cli(f, f.unbound, ['brain', 'create', '--id', 'worker-b', '--title', 'Worker', '--category', 'decision', '--brain-id', standalone.brainId, '--server', standalone.server, '--review-token', standalone.reviewToken], 'Confirmed worker knowledge.');
  assert.equal(worker.brainId, 'B');
  assert.equal((await cli(f, f.unbound, ['brain', 'review', '--outcome', 'saved', '--reason', '已验证', '--review-token', standalone.reviewToken])).reviewed, true);
});
