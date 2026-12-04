import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { recall } from '../src/recall.mjs';
import { renderIndex } from '../src/brain-index.mjs';
import { withOperationBudget } from '../src/operation-budget.mjs';
import { CliError, errorResult } from '../src/errors.mjs';
import { verifiedWrite, recoverWrite, contentHash } from '../src/write-recovery.mjs';
import { binding, writeJson, mergePreferences } from '../src/storage.mjs';
import { beginReview, reviewedWrite, finishReview, recoverReviewedWrite, pendingDelegations } from '../src/review.mjs';
import { targetKey } from '../src/target-key.mjs';
import { withBrain } from '../src/brain.mjs';
import { formatStatus } from '../src/status.mjs';
import { runBrainTool } from '../src/mcp-server.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const transient = () => Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
const pages = [{ id: 'authentication', title: 'Authentication', summary: 'Use OAuth', status: 'active' }];
function brainFixture(extra = {}) {
  return { target: { kind: 'cloud', brainId: 'fixture' }, index: async () => ({ pages, rootPages: [], body: renderIndex(pages), source: 'current-pages' }),
    search: async () => [], read: async () => ({ version: 1, page: { compiledTruth: 'Use OAuth' } }), ...extra };
}
test('optional search/root/page transport failures retain available current navigation and bodies', async () => {
  const search = await recall(brainFixture({ search: async () => { throw transient(); } }), 'authentication');
  assert.equal(search.partial, true); assert.deepEqual(search.pageIds, ['authentication']); assert.match(search.context, /Use OAuth/);
  assert.ok(search.warnings.every(item => item.stage === 'search'));
  const root = await recall(brainFixture({ index: async () => ({ pages, rootPages: [{ slug: 'background' }], body: renderIndex(pages) }), readRoot: async () => { throw transient(); } }), 'authentication');
  assert.deepEqual(root.pageIds, ['authentication']); assert.equal(root.warnings[0].stage, 'roots');
  const page = await recall(brainFixture({ read: async () => { throw transient(); } }), 'authentication');
  assert.deepEqual(page.pageIds, []); assert.equal(page.count, 1); assert.match(page.context, /Use OAuth/); assert.match(page.context, /partial/);
  assert.ok(Buffer.byteLength(page.context) <= 8192);
});
test('permission, authentication, binding and untyped tool errors cannot be masked by successful siblings', async () => {
  for (const error of [new CliError('AUTH_REQUIRED', 'Login'), Object.assign(new Error('Denied'), { status: 403 }),
    Object.assign(new Error('Denied'), { code: 'ECONNRESET', cause: { status: 401 } }), new CliError('BINDING_CHANGED', 'Changed'), new Error('untyped legacy tool failure')]) {
    await assert.rejects(recall(brainFixture({ search: async () => { throw error; } }), 'authentication'), error);
  }
  await assert.rejects(recall(brainFixture({ index: async () => { throw transient(); } }), 'authentication'), /connection reset/);
});
test('a consumed optional-read budget returns the fetched index instead of starting more requests', async () => {
  let searches = 0, reads = 0;
  const result = await withOperationBudget(1, () => recall(brainFixture({ index: async () => {
    await new Promise(resolve => setTimeout(resolve, 10)); return { pages, rootPages: [], body: renderIndex(pages) };
  }, search: async () => { searches++; return []; }, read: async () => { reads++; } }), 'authentication'));
  assert.equal(searches, 0); assert.equal(reads, 0); assert.equal(result.partial, true); assert.match(result.context, /Use OAuth/);
});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mmx-resilient-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'); mkdirSync(root);
  return { dir, root, env: { ...process.env, MINDMUX_HOME: join(dir, 'home'), MINDMUX_NO_UPDATE_CHECK: '1' } };
}
async function cli(f, args, input = '', fail = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, '--project', f.root, '--json', ...args], { env: f.env, timeout: 20000 }, (error, stdout, stderr) => {
      let result; try { result = JSON.parse(stdout); } catch { return reject(new Error(stderr || stdout)); }
      if (fail ? !error : error) return reject(new Error(stderr || stdout));
      resolve(result);
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
}
const hookInput = (f, turn_id = 'one', extra = {}) => JSON.stringify({ cwd: f.root, session_id: 'session', turn_id, prompt: 'Confirmed durable policy', ...extra });
const hook = (f, event, turn = 'one', extra = {}) => cli(f, ['hook', '--agent', 'codex', event], hookInput(f, turn, extra));
const parentToken = async f => (await hook(f, 'prompt')).hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
const review = (f, token, outcome, fail = false) => cli(f, ['brain', 'review', '--review-token', token, '--outcome', outcome, '--reason', '用户确认的知识维护'], '', fail);
const create = (f, token, id = 'delegate-rule', fail = false) => cli(f, ['brain', 'create', '--id', id, '--title', '测试规则', '--category', 'decision', ...(token ? ['--review-token', token] : [])], '用户已确认的规则，用于测试原生子 Agent 维护。', fail);

test('a native maintenance receipt survives normal parent Stop/new turns and closes after verified completion', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const parent = await parentToken(f);
  const delegated = await review(f, parent, 'delegated');
  assert.equal(delegated.saved, false); assert.equal(delegated.reviewed, false); assert.notEqual(delegated.reviewToken, parent);
  assert.deepEqual(await review(f, parent, 'delegated'), delegated);
  assert.deepEqual(await hook(f, 'stop'), {});
  assert.equal((await cli(f, ['status'])).receipts.find(item => item.event === 'stop').status, 'review-delegated');
  await hook(f, 'prompt', 'two');
  assert.match((await create(f, parent, 'old-parent', true)).error, /stale/);
  await create(f, delegated.reviewToken);
  // Facade uses the same token-bearing path; no CLI child model is launched.
  const result = await runBrainTool(f.root, { operation: 'review', reviewToken: delegated.reviewToken, outcome: 'no-changes', reason: 'must fail after a write' }).catch(error => error);
  assert.ok(result instanceof Error);
  await review(f, delegated.reviewToken, 'saved');
  assert.match((await create(f, delegated.reviewToken, 'late-write', true)).error, /stale|closed/);
  assert.ok((await cli(f, ['status'])).maintenance.some(item => item.status === 'saved'));
});
test('standalone native handoff is optional, cannot recurse and does not save a Brain Page itself', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const grant = await cli(f, ['brain', 'review', '--outcome', 'delegated', '--reason', '用户确认后选择原生子 Agent']);
  assert.equal((await cli(f, ['brain', 'list'])).pages.length, 0);
  assert.match((await review(f, grant.reviewToken, 'delegated', true)).error, /must not delegate again/);
  await review(f, grant.reviewToken, 'no-changes');
  assert.equal((await cli(f, ['status'])).maintenance[0].status, 'no-changes');
  await create(f, undefined, 'direct-rule');
  assert.equal((await cli(f, ['brain', 'list'])).pages.length, 1);
});

test('a handed-off worker token is required on mutations to register a verified save', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const grant = await cli(f, ['brain', 'review', '--outcome', 'delegated', '--reason', '用户确认独立知识维护']);
  const page = await create(f, undefined, 'worker-rule');
  assert.match((await review(f, grant.reviewToken, 'saved', true)).error, /No verified write/);
  // Follow the Skill's worker path: carry the handed-off token on the mutation.
  await cli(f, ['brain', 'update', page.id, '--expected-version', page.version, '--summary', '子 Agent 使用独立凭据更新', '--review-token', grant.reviewToken], '用户已确认的规则，已由独立维护凭据完成更新。');
  assert.equal((await review(f, grant.reviewToken, 'saved')).reviewed, true);
  assert.equal((await cli(f, ['status'])).maintenance[0].status, 'saved');
});

test('a parent with verified writes continues direct maintenance instead of delegating', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const parent = await parentToken(f);
  const page = await create(f, parent, 'parent-rule');
  assert.equal((await review(f, parent, 'delegated', true)).code, 'INVALID_ARGUMENT');
  assert.deepEqual((await cli(f, ['status'])).maintenance, []);
  await cli(f, ['brain', 'update', page.id, '--expected-version', page.version, '--summary', '主 Agent 继续维护', '--review-token', parent], '用户已确认的规则，由主 Agent 在原凭据下继续维护。');
  assert.equal((await review(f, parent, 'saved')).reviewed, true);
  assert.deepEqual(await hook(f, 'stop'), {});
});

test('a parent with a failed write retries directly and cannot delegate after recovery', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const page = await create(f, undefined, 'failed-parent-rule');
  const parent = await parentToken(f);
  const failed = await cli(f, ['brain', 'update', page.id, '--expected-version', 'stale', '--summary', '旧版本写入', '--review-token', parent], 'must not overwrite', true);
  assert.equal(failed.code, 'VERSION_CONFLICT');
  assert.equal((await review(f, parent, 'delegated', true)).code, 'INVALID_ARGUMENT');
  const current = await cli(f, ['brain', 'read', page.id]);
  assert.equal(current.version, page.version);
  await cli(f, ['brain', 'update', page.id, '--expected-version', current.version, '--summary', '读取当前版本后直接恢复', '--review-token', parent], '用户已确认的规则，由主 Agent 按读取版本恢复维护。');
  assert.equal((await review(f, parent, 'delegated', true)).code, 'INVALID_ARGUMENT');
  assert.deepEqual((await cli(f, ['status'])).maintenance, []);
  assert.equal((await review(f, parent, 'saved')).reviewed, true);
});

test('pause, binding changes, expiry and parent interruption invalidate delegated tokens', async t => {
  for (const action of ['pause', 'binding', 'expiry', 'interrupt']) {
    const f = fixture(t); await cli(f, ['init', '--local']); const parent = await parentToken(f);
    const delegated = await review(f, parent, 'delegated');
    if (action === 'pause') { await cli(f, ['pause']); await cli(f, ['resume']); }
    if (action === 'binding') mergePreferences(f.root, { brainRoot: 'another-brain' });
    if (action === 'expiry') {
      const token = JSON.parse(readFileSync(join(f.root, '.mindmux/cli/reviews/tokens', delegated.reviewToken + '.json')));
      const path = join(f.root, '.mindmux/cli/reviews', token.session + '.json');
      const state = JSON.parse(readFileSync(path)); state.expiresAt = 0; writeFileSync(path, JSON.stringify(state));
    }
    if (action === 'interrupt') await hook(f, 'interrupt');
    // Append validates the token before mutation and requires no existing Page read.
    const result = await cli(f, ['brain', 'append', 'delegate-rule', '--review-token', delegated.reviewToken, '--summary', 'must not save'], '', true);
    assert.match(result.error, /stale|closed|another Brain|ENOENT|selected/);
  }
});
function fakeWriteBrain(f, value = { version: 1, compiledTruth: 'old' }) {
  writeJson(join(f.root, '.mindmux/preferences.json'), { cloudBrain: { enabled: false } });
  return { target: binding(f.root), read: async () => value, value };
}
test('lost write responses are inspected but never replayed or claimed as verified saves', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  let mutations = 0;
  const failure = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, async () => {
    mutations++; brain.value.compiledTruth = 'new'; brain.value.version = 2; throw transient();
  }, { operation: 'update', bodyHash: contentHash('new') }).catch(error => error);
  assert.equal(mutations, 1); assert.equal(failure.recovery.state, 'content-matches'); assert.equal(failure.outcome, 'unknown');
  assert.equal(errorResult(failure).operationId, failure.operationId);
  const recovered = await recoverWrite(f.root, brain, failure.operationId);
  assert.equal(recovered.recovery.state, 'content-matches'); assert.equal(mutations, 1);
  const stored = readFileSync(join(f.root, '.mindmux/cli/writes', failure.operationId + '.json'), 'utf8');
  assert.ok(!stored.includes('compiledTruth')); assert.equal(JSON.parse(stored).intent.bodyHash, contentHash('new'));
});
test('an acknowledged write whose read-back failed can be recovered into its original active review', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  const state = await beginReview(f.root, { session_id: 's', turn_id: 'one' });
  const read = brain.read; brain.read = async () => { throw transient(); };
  let writes = 0;
  const failure = await reviewedWrite(f.root, state.token, brain, { kind: 'page', id: 'rule' }, async () => {
    writes++; brain.value.version = 2; brain.value.compiledTruth = 'new'; return { version: 2 };
  }, { operation: 'update', bodyHash: contentHash('new') }).catch(error => error);
  assert.ok(failure.operationId); assert.equal(failure.recovery.state, 'verification-pending');
  brain.read = read;
  const recovery = await recoverReviewedWrite(f.root, state.token, brain, failure.operationId);
  assert.equal(recovery.state, 'verified'); assert.equal(writes, 1);
  const saved = JSON.parse(readFileSync(join(f.root, '.mindmux/cli/reviews', state.session + '.json')));
  assert.equal(saved.writes[0].version, 2); assert.equal(saved.error, undefined);
  const other = await beginReview(f.root, { session_id: 'other', turn_id: 'one' });
  await assert.rejects(recoverReviewedWrite(f.root, other.token, brain, failure.operationId), /not issued with this review token/);
  brain.value.version = 3;
  assert.equal((await recoverWrite(f.root, brain, failure.operationId)).recovery.state, 'conflict');
});
test('unknown append responses and changed binding cannot authorize a duplicate write or false recovery', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  let writes = 0;
  const failure = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, async () => { writes++; throw transient(); }, { operation: 'append' }).catch(error => error);
  assert.equal(failure.recovery.state, 'unknown');
  assert.equal((await recoverWrite(f.root, brain, failure.operationId)).recovery.state, 'unknown'); assert.equal(writes, 1);
  mergePreferences(f.root, { brainRoot: 'changed' });
  await assert.rejects(recoverWrite(f.root, brain, failure.operationId), { code: 'BINDING_CHANGED' });
});

test('Cloud frontmatter metadata is verified without mistaking the API envelope for a mismatch', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  brain.read = async () => ({ version: 1, page: { frontmatter: { title: '规则', category: 'decision', status: 'active' }, compiledTruth: '正文' } });
  const result = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, async () => ({ version: 1 }), { operation: 'create', title: '规则', category: 'decision', status: 'active', bodyHash: contentHash('正文') });
  assert.equal(result.proof.version, 1);
  const wrong = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'wrong' }, async () => ({ version: 1 }), { operation: 'create', title: '错误标题' }).catch(error => error);
  assert.equal(wrong.code, 'WRITE_VERIFICATION_FAILED');
});

test('stale tokenless adapters cannot write or recover after a binding change, including A-B-A', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  brain.bindingKey = targetKey(f.root);
  let writes = 0, reads = 0;
  const run = async () => { writes++; return { version: 1 }; };
  const originalRead = brain.read;
  brain.read = async () => { reads++; return originalRead(); };
  const operation = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, run, { operation: 'update', bodyHash: contentHash('old') });
  mergePreferences(f.root, { brainRoot: 'other-brain' });
  await assert.rejects(verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, run), { code: 'BINDING_CHANGED' });
  await assert.rejects(recoverWrite(f.root, brain, operation.operationId), { code: 'BINDING_CHANGED' });
  mergePreferences(f.root, { brainRoot: undefined });
  assert.deepEqual(binding(f.root), brain.target);
  await assert.rejects(verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, run), { code: 'BINDING_CHANGED' });
  await assert.rejects(recoverWrite(f.root, brain, operation.operationId), { code: 'BINDING_CHANGED' });
  assert.equal(writes, 1); assert.equal(reads, 1);
});

test('production local adapter retains the binding generation from acquisition', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  // withBrain's local adapter requires its project as the working directory.
  const root = realpathSync(f.root);
  const previous = process.cwd(); process.chdir(root);
  try {
    await withBrain(root, async brain => {
      const key = brain.bindingKey;
      assert.equal(key, targetKey(root));
      mergePreferences(root, { brainRoot: 'other' });
      mergePreferences(root, { brainRoot: undefined });
      assert.notEqual(key, targetKey(root));
      let writes = 0;
      await assert.rejects(verifiedWrite(root, undefined, brain, { kind: 'page', id: 'rule' }, async () => { writes++; }), { code: 'BINDING_CHANGED' });
      assert.equal(writes, 0);
    });
  } finally { process.chdir(previous); }
});

test('a binding change while a mutation is in flight cannot produce a verified save', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  brain.bindingKey = targetKey(f.root);
  let reads = 0;
  brain.read = async () => { reads++; return brain.value; };
  const failure = await verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, async () => {
    mergePreferences(f.root, { brainRoot: 'other' });
    return { version: 1 };
  }, { operation: 'update' }).catch(error => error);
  assert.equal(failure.code, 'BINDING_CHANGED');
  assert.equal(failure.outcome, 'unknown');
  assert.equal(failure.recovery.state, 'verification-pending');
  assert.equal(reads, 0);
});

test('recovery cannot inspect or overwrite metadata while the original write is in flight', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  let reads = 0;
  brain.read = async () => { reads++; return brain.value; };
  const writing = verifiedWrite(f.root, undefined, brain, { kind: 'page', id: 'rule' }, async () => {
    await gate; return { version: 1 };
  }, { operation: 'update', bodyHash: contentHash('old') });
  const id = readdirSync(join(f.root, '.mindmux/cli/writes')).find(name => name.endsWith('.json')).slice(0, -5);
  try {
    await assert.rejects(recoverWrite(f.root, brain, id), { code: 'OPERATION_BUSY' });
    assert.equal(reads, 0);
  } finally { finish(); await writing; }
  const { recovery, record } = await recoverWrite(f.root, brain, id);
  assert.equal(recovery.state, 'verified'); assert.equal(record.responseReceived, true);
  assert.equal(reads, 2);
});

test('recovering an old success cannot clear a newer unknown write on the same Page', async t => {
  const f = fixture(t), brain = fakeWriteBrain(f);
  const state = await beginReview(f.root, { session_id: 's', turn_id: 'one' });
  await reviewedWrite(f.root, state.token, brain, { kind: 'page', id: 'rule' }, async () => ({ version: 1 }), { operation: 'update', bodyHash: contentHash('old') });
  const path = join(f.root, '.mindmux/cli/reviews', state.session + '.json');
  const old = JSON.parse(readFileSync(path)).writes[0].operationId;
  const failure = await reviewedWrite(f.root, state.token, brain, { kind: 'page', id: 'rule' }, async () => { throw transient(); }, { operation: 'append' }).catch(error => error);
  assert.ok(failure.operationId);
  assert.equal((await recoverReviewedWrite(f.root, state.token, brain, old)).state, 'verified');
  const current = JSON.parse(readFileSync(path));
  assert.equal(current.failures.length, 1);
  assert.equal(current.failures[0].operationId, failure.operationId);
  assert.ok(current.error);
  await assert.rejects(finishReview(f.root, { token: state.token, outcome: 'saved', reason: 'must remain unresolved' }), /operation failed/);
});

test('text-mode mutation errors expose their recovery command without replay', async t => {
  const f = fixture(t); await cli(f, ['init', '--local']);
  const page = await create(f);
  const result = await new Promise(resolve => {
    const child = execFile(process.execPath, [bin, '--project', f.root, 'brain', 'update', page.id, '--expected-version', 'stale', '--summary', 'conflict'], { env: f.env }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin.end('must not replace the original body');
  });
  assert.ok(result.error); assert.equal(result.stdout, '');
  assert.match(result.stderr, /brain recover [a-f0-9-]{36}/);
  assert.match((await cli(f, ['brain', 'read', page.id])).compiledTruth, /用户已确认/);
});

test('maintenance status keeps active work and five recent finished receipts with nonsecret IDs', async t => {
  const f = fixture(t); fakeWriteBrain(f);
  const key = targetKey(f.root);
  const now = Date.now();
  for (let i = 0; i < 9; i++) {
    const session = String(i).repeat(64), token = 'a'.repeat(64);
    writeJson(join(f.root, '.mindmux/cli/reviews', session + '.json'), {
      kind: 'delegation', session, token, targetKey: key, automationRevision: 'initial', status: i === 8 ? 'active' : 'completed',
      createdAt: new Date(now + i).toISOString(), expiresAt: now + 60000, receipt: i === 8 ? undefined : { outcome: 'no-changes' },
    });
  }
  const items = pendingDelegations(f.root);
  assert.equal(items.length, 6); assert.equal(items[0].status, 'pending');
  assert.deepEqual(items.slice(1).map(item => item.id), [7, 6, 5, 4, 3].map(i => String(i).repeat(12)));
  assert.ok(items.every(item => item.createdAt && item.expiresAt && !('token' in item)));
  const text = formatStatus({ binding: { kind: 'unbound' }, maintenance: items, mcp: [], integrations: [], receipts: [], adoption: '' });
  assert.match(text, /1 pending, 5 no-changes/);
  assert.ok(!text.includes('no-changes, no-changes'));
});
