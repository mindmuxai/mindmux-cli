import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { BRAIN_FIELDS, brainInputSchema } from '../src/command-schema.mjs';
import { runBrainTool } from '../src/mcp-server.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-brain-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'); mkdirSync(root);
  return { root, env: { ...process.env, MINDMUX_HOME: join(dir, 'home'), MINDMUX_NO_UPDATE_CHECK: '1' } };
}
function cli(f, args, body = '', fail = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...(f.nodeArgs || []), bin, '--project', f.root, '--json', ...args], { env: f.env, timeout: 15000 }, (error, stdout, stderr) => {
      let result; try { result = JSON.parse(stdout); } catch { return reject(new Error(stderr || stdout)); }
      if (fail ? !error : error) return reject(new Error(stderr || stdout));
      resolve(result);
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(body);
  });
}

test('the CLI and facade use all six categories provided by brain.md', async t => {
  const require = createRequire(import.meta.url);
  const lib = await import(pathToFileURL(join(require.resolve('@mindmux/brain-md/package.json'), '..', 'skills/brain-page/lib/brain.mjs')).href);
  assert.deepEqual(BRAIN_FIELDS.category.enum, lib.PAGE_CATEGORIES);
  const f = fixture(t); await cli(f, ['init', '--local']);
  const created = await cli(f, ['brain', 'create', '--id', 'example-org', '--title', '示例组织', '--category', 'organization', '--source', '测试确认'], '本页记录测试组织，仅用于隔离验证。');
  assert.equal(created.category, 'organization');
  assert.equal((await cli(f, ['brain', 'read', created.id])).category, 'organization');
  const mcp = await runBrainTool(f.root, { operation: 'create', id: 'facade-org', title: '接口组织', category: 'organization', source: '测试确认', body: '本页验证 MCP facade 的组织类别。' });
  assert.equal(mcp.category, 'organization');
});

test('invalid new Root bodies fail before mutation and leave no recovery receipt', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  for (const body of ['缺少标题', '## 二级标题\n\n正文', '#标题\n\n正文', '# 只有标题', '# 标题\n<!-- hidden -->\n## 子标题\n---', '# ' + 'a'.repeat(201) + '\n正文']) {
    const failure = await cli(f, ['brain', 'update-root', 'background', '--expected-version', 'new'], body, true);
    assert.equal(failure.code, 'INVALID_ARGUMENT'); assert.equal(failure.outcome, 'not-started');
    assert.equal(failure.operationId, undefined);
    assert.equal(existsSync(join(f.root, 'brain/background.md')), false);
    assert.equal(existsSync(join(f.root, '.mindmux/cli/writes')), false);
  }
});

test('Root format validation also happens before any Cloud connection', async t => {
  const f = fixture(t); let requests = 0;
  const server = createServer((req, res) => { requests++; res.writeHead(500).end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  mkdirSync(join(f.root, '.mindmux'));
  writeFileSync(join(f.root, '.mindmux/preferences.json'), JSON.stringify({ cloudBrain: { enabled: true, brainId: 'test-only' }, mindmuxCli: { server: `http://127.0.0.1:${server.address().port}/mcp` } }));
  const failure = await cli(f, ['brain', 'update-root', 'background', '--expected-version', 'new'], '缺少 H1', true);
  assert.equal(failure.code, 'INVALID_ARGUMENT'); assert.equal(failure.outcome, 'not-started');
  assert.equal(requests, 0); assert.equal(failure.operationId, undefined);
  await assert.rejects(runBrainTool(f.root, { operation: 'update-root', slug: 'background', expectedVersion: 'new', body: '# 只有标题' }), { code: 'INVALID_ARGUMENT', outcome: 'not-started' });
  assert.equal(requests, 0);
});

test('valid Root updates preserve authored titles and reject invalid replacements without changing bytes', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  await cli(f, ['brain', 'update-root', 'background', '--expected-version', 'new'], '# 项目背景\n\n保留正文与 \\path 和 "引号"。');
  const before = await cli(f, ['brain', 'read-root', 'background']);
  const path = join(f.root, 'brain/background.md'), raw = readFileSync(path, 'utf8');
  const failure = await cli(f, ['brain', 'update-root', 'background', '--expected-version', before.version], '不能丢掉原 H1', true);
  assert.equal(failure.outcome, 'not-started'); assert.equal(readFileSync(path, 'utf8'), raw);
  const updated = await runBrainTool(f.root, { operation: 'update-root', slug: 'background', expectedVersion: before.version, body: '# 新背景\n\n保留正文与 \\path 和 "引号"。' });
  assert.notEqual(updated.version, before.version);
  assert.match((await cli(f, ['brain', 'read-root', 'background'])).body.trim(), /^# 新背景/);
});

test('local pre-H1 legacy Root migration remains compatible with brain.md', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const path = join(f.root, 'brain/background.md');
  // A historical file fixture, never a production hand-edit.
  writeFileSync(path, '---\nslug: background\ntitle: 历史标题\nrole: project background\nupdated: 2026-01-01\n---\n\n历史正文，无 H1。\n');
  const before = await cli(f, ['brain', 'read-root', 'background']);
  await cli(f, ['brain', 'update-root', 'background', '--expected-version', before.version], '兼容迁移后的正文。');
  const after = await cli(f, ['brain', 'read-root', 'background']);
  assert.equal(after.body.trim(), '# 历史标题\n\n兼容迁移后的正文。');
  const rejected = await cli(f, ['brain', 'update-root', 'background', '--expected-version', after.version], '迁移后必须携带标题。', true);
  assert.equal(rejected.code, 'INVALID_ARGUMENT'); assert.equal(rejected.outcome, 'not-started');
  assert.equal((await cli(f, ['brain', 'read-root', 'background'])).version, after.version);
});

test('Root schema describes its authored H1 without imposing it on ordinary Pages', () => {
  assert.match(brainInputSchema('update-root').properties.body.description, /H1/);
  assert.match(brainInputSchema('update-root').properties.body.description, /200/);
  assert.doesNotMatch(brainInputSchema('create').properties.body.description, /must.*H1/);
});

test('Root preflight stays bound to its original Brain across local, Cloud and A-B-A switches', async t => {
  for (const mode of ['local', 'cloud', 'a-b-a']) {
    const f = fixture(t), prefs = join(f.root, '.mindmux/preferences.json');
    const oldBrain = join(f.root, 'old-brain'), newBrain = join(f.root, 'new-brain');
    mkdirSync(join(oldBrain, 'pages'), { recursive: true });
    mkdirSync(join(newBrain, 'pages'), { recursive: true });
    mkdirSync(join(f.root, '.mindmux'));
    writeFileSync(prefs, JSON.stringify({ cloudBrain: { enabled: false }, brainRoot: oldBrain }));
    const path = join(oldBrain, 'background.md');
    const original = '---\nslug: background\ntitle: Private old title\nrole: project background\nupdated: 2026-01-01\n---\n\nOld knowledge without H1.\n';
    writeFileSync(path, original);
    const args = ['brain', 'update-root', 'background', '--expected-version', 'new'];
    const control = await cli(f, args, 'Replacement without heading.', true);
    assert.equal(control.code, 'VERSION_CONFLICT');
    const writes = join(f.root, '.mindmux/cli/writes'), before = readdirSync(writes).sort();
    // Inject another process's binding change at the actual async preflight /
    // connection boundary. No application source or real project is patched.
    const loader = join(f.root, 'switch-binding.mjs');
    writeFileSync(loader, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
let switched = false;
fs.readFileSync = function(file, ...args) {
  const value = read.call(this, file, ...args);
  if (!switched && String(file) === ${JSON.stringify(path)}) {
    switched = true;
    queueMicrotask(() => {
      const prefs = JSON.parse(read(${JSON.stringify(prefs)}, 'utf8'));
      prefs.brainRoot = ${JSON.stringify(newBrain)};
      prefs.mindmuxCli = { bindingRevision: 'changed-during-preflight' };
      fs.writeFileSync(${JSON.stringify(prefs)}, JSON.stringify(prefs));
      if (${JSON.stringify(mode)} === 'a-b-a') {
        prefs.brainRoot = ${JSON.stringify(oldBrain)};
        prefs.mindmuxCli.bindingRevision = 'changed-back-after-preflight';
        fs.writeFileSync(${JSON.stringify(prefs)}, JSON.stringify(prefs));
      }
      if (${JSON.stringify(mode)} === 'cloud') {
        prefs.cloudBrain = { enabled: true, brainId: 'no-production-brain' };
        prefs.mindmuxCli.server = 'http://127.0.0.1:1/mcp';
        fs.writeFileSync(${JSON.stringify(prefs)}, JSON.stringify(prefs));
      }
    });
  }
  return value;
};
syncBuiltinESMExports();
`);
    f.nodeArgs = ['--import', loader];
    const rejected = await cli(f, args, 'Replacement without heading.', true);
    assert.equal(rejected.code, 'BINDING_CHANGED', mode);
    assert.equal(rejected.outcome, 'not-started', mode);
    assert.equal(rejected.operationId, undefined, mode);
    assert.equal(readFileSync(path, 'utf8'), original, mode);
    assert.equal(existsSync(join(newBrain, 'background.md')), false, mode);
    assert.deepEqual(readdirSync(writes).sort(), before, mode);
  }
});
