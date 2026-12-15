import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { realpathSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync, rmSync, readdirSync } from 'node:fs';
import { manageSkill, recordedSkills, refreshSkills } from '../src/skill-install.mjs';
import { acquireProcessLock } from '../src/process-lock.mjs';
import { setup } from '../src/setup.mjs';
import { doctor } from '../src/doctor.mjs';
import { uninstall } from '../src/uninstall.mjs';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mindmux skills ')));
  const saved = { ...process.env };
  const home = join(temp, 'cli'), root = join(temp, 'project');
  mkdirSync(root);
  Object.assign(process.env, { HOME: temp, MINDMUX_HOME: home, CLAUDE_CONFIG_DIR: join(temp, 'claude') });
  delete process.env.MINDMUX_HOOK_GUIDANCE;
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(temp, { recursive: true, force: true });
  });
  const cli = (...args) => execFileSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  // Each hook is a separate CLI process. The local Brain library captures
  // its project at import time and must never be reused across fixtures.
  const hook = (agent, input) => JSON.parse(execFileSync(process.execPath, [bin, 'hook', 'prompt', '--agent', agent], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ cwd: root, ...input }),
  }));
  return { temp, home, root, cli, hook };
}
const codex = { agent: 'codex', scope: 'project' };
test('offline discovery and topic guides need no setup, credentials or valid preferences', t => {
  const { cli, root, home } = fixture(t);
  for (const topic of ['recall', 'write', 'review', 'recovery', 'setup', 'uninstall']) {
    const guide = cli('skill', 'guide', topic);
    assert.match(guide, /^# MindMux CLI/);
    if (['write', 'review', 'recovery'].includes(topic)) assert.match(guide, /--review-token/);
  }
  assert.equal(cli('skill', 'guide'), cli('--skill'));
  assert.throws(() => cli('skill', 'guide', 'unknown'));
  assert.equal(JSON.parse(cli('skill', 'status', '--json')).skills.length, 4);
  assert.equal(existsSync(home), false);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(JSON.parse(cli('schema', 'skill', 'install')).inputSchema.required[0], 'agent');
  assert.throws(() => cli('skill', 'install', '--agent', 'unsupported'));
  const result = JSON.parse(cli('skill', 'install', '--agent', 'codex', '--scope', 'project', '--json'));
  assert.equal(result.state, 'current');
  const text = readFileSync(join(result.path, 'SKILL.md'), 'utf8');
  assert.match(text, /name: mindmux-cli/);
  assert.match(text, /mmx --skill/);
  assert.ok(Buffer.byteLength(text) < 3072);
  assert.ok(existsSync(join(result.path, 'references/install.md')));
  assert.equal(existsSync(join(root, '.mindmux')), false);
});

test('preserves foreign ownership, edits, unrelated files and directory links', t => {
  const { root, temp } = fixture(t);
  const item = manageSkill(root, 'install', codex);
  assert.deepEqual(manageSkill(root, 'install', codex), item);
  assert.throws(() => manageSkill(root, 'install', codex, join(temp, 'other')), /unowned/);
  const path = join(item.path, 'SKILL.md'), original = readFileSync(path);
  writeFileSync(path, 'custom');
  for (const action of ['install', 'update', 'uninstall']) assert.throws(() => manageSkill(root, action, codex), /modified/);
  const warnings = [];
  assert.deepEqual(refreshSkills(process.env.MINDMUX_HOME, root, warnings), []);
  assert.equal(warnings.length, 1);
  assert.equal(readFileSync(path, 'utf8'), 'custom');
  writeFileSync(path, original);
  writeFileSync(join(item.path, 'other'), 'user data');
  manageSkill(root, 'uninstall', codex);
  assert.deepEqual(readdirSync(item.path), ['other']);
  symlinkSync(temp, join(root, '.claude'));
  assert.throws(() => manageSkill(root, 'install', { agent: 'claude-code', scope: 'project' }), /symlink/);
});

test('different homes contend on one destination and interrupted updates are repairable', t => {
  const { root, temp, home } = fixture(t);
  const agent = { agent: 'claude-code' };
  const item = manageSkill(root, 'install', agent);
  const release = acquireProcessLock(join(item.path, '..', '.mindmux-cli.lock'));
  try { assert.throws(() => manageSkill(root, 'install', agent, join(temp, 'another')), /active/); }
  finally { release(); }
  const dir = join(home, 'skill-installations'), file = join(dir, readdirSync(dir)[0]);
  const record = JSON.parse(readFileSync(file));
  writeFileSync(file, JSON.stringify({ ...record, pending: 'update' }));
  rmSync(join(item.path, 'SKILL.md'));
  assert.equal(recordedSkills()[0].state, 'interrupted');
  assert.equal(refreshSkills(home, root, [])[0].state, 'current');
  assert.deepEqual(refreshSkills(home, root, []), []);
});

test('project transaction precedes optional user discovery, repair and uninstall respect scope', async t => {
  const { root, temp } = fixture(t);
  const flags = { local: true, yes: true, json: true, agent: 'claude-code', 'with-skill': true };
  await assert.rejects(setup(root, flags, { probe: async () => { throw new Error('probe failed'); } }), /probe failed/);
  assert.deepEqual(recordedSkills(), []);
  const probe = async () => ({ recall: true });
  const result = await setup(root, flags, { probe });
  const path = join(temp, 'claude/skills/mindmux-cli/SKILL.md');
  assert.equal(result.skills[0].state, 'current');
  rmSync(path);
  const report = await doctor(root, { fix: true, yes: true, json: true }, { probe });
  assert.equal(report.repairResult.applied, true);
  assert.ok(existsSync(path));
  const original = readFileSync(path);
  writeFileSync(path, 'custom');
  const partial = await setup(root, flags, { probe });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.installed, true);
  const deps = { detect: async () => ({ kind: 'manual' }) };
  assert.equal((await uninstall(root, { 'dry-run': true }, deps)).status, 'blocked');
  writeFileSync(path, original);
  assert.equal((await uninstall(root, { 'dry-run': true }, deps)).skills.length, 1);
  assert.ok(existsSync(path));
  await uninstall(root, { 'keep-cli': true, yes: true }, deps);
  assert.ok(existsSync(path));
  assert.equal((await uninstall(root, { yes: true }, deps)).status, 'manual');
  assert.equal(existsSync(path), false);
});

test('compact guidance is opt-in, preserves review, adds selected knowledge within budget', t => {
  const { root, cli, hook } = fixture(t);
  cli('init', '--local');
  for (let i = 0; i < 3; i++) execFileSync(process.execPath, [bin, 'brain', 'create', '--id', 'memory-' + i,
    '--title', 'OAuth design ' + i, '--category', 'decision', '--source', 'test'], { cwd: root, input: 'OAuth '.repeat(400) });
  const prompt = id => hook('codex', { prompt: 'OAuth', turn_id: id, session_id: id }).hookSpecificOutput.additionalContext;
  const legacy = prompt('a');
  manageSkill(root, 'install', codex);
  assert.doesNotMatch(prompt('b'), /Selected bodies:/);
  process.env.MINDMUX_HOOK_GUIDANCE = 'compact';
  const compact = prompt('c');
  assert.match(compact, /Selected bodies: budget-limited/);
  assert.match(compact, /--review-token/);
  assert.match(compact, /--skill/);
  assert.match(compact, /--project/);
  assert.ok(Buffer.byteLength(compact) <= 9500);
  assert.equal((compact.match(/Page \[\[memory-/g) || []).length, 3);
  assert.ok(compact.split('## Retrieved Brain context')[1].length > legacy.split('## Retrieved Brain context')[1].length);
});

test('older management CLI preserves newer Skill revisions, even on repair or reinstall', t => {
  const { home, root, cli } = fixture(t);
  const item = manageSkill(root, 'install', codex);
  const dir = join(home, 'skill-installations'), file = join(dir, readdirSync(dir)[0]);
  const record = JSON.parse(readFileSync(file));
  writeFileSync(file, JSON.stringify({ ...record, revision: record.revision + 1 }));
  const path = join(item.path, 'SKILL.md');
  writeFileSync(path, 'future version');
  const warnings = [];
  assert.deepEqual(refreshSkills(home, root, warnings), []);
  assert.match(warnings[0], /newer/);
  for (const action of ['install', 'update', 'uninstall']) assert.throws(() => manageSkill(root, action, codex), /newer/);
  assert.equal(readFileSync(path, 'utf8'), 'future version');
  process.env.CLAUDE_CONFIG_DIR = 'relative';
  assert.equal(JSON.parse(cli('status', '--json')).skills.find(item => item.agent === 'claude-code').state, 'conflict');
});

test('a reused project or a new home cannot inherit an old ownership record', t => {
  const { root, home, temp } = fixture(t);
  const first = manageSkill(root, 'install', codex);
  rmSync(first.path, { recursive: true });
  const warnings = [];
  assert.deepEqual(refreshSkills(home, root, warnings), []);
  assert.match(warnings[0], /detached/);
  assert.equal(existsSync(first.path), false);
  const second = join(temp, 'second');
  const replacement = manageSkill(root, 'install', codex, second);
  assert.notEqual(replacement.owner, first.owner);
  assert.equal(manageSkill(root, 'uninstall', codex).state, 'forgotten');
  assert.deepEqual(recordedSkills(second), [replacement]);
  assert.deepEqual(recordedSkills(home), []);
});

test('uninstall holds the Skill lifecycle lock through package removal', async t => {
  const { root, home } = fixture(t);
  manageSkill(root, 'install', codex);
  let attempted = false;
  const result = await uninstall(root, { yes: true, json: true }, {
    detect: async () => ({ kind: 'global', manager: 'npm', path: home, globalRoot: home }),
    run: async () => {
      attempted = true;
      assert.throws(() => manageSkill(root, 'install', codex), /active/);
      return home;
    }
  });
  assert.equal(attempted, true);
  assert.equal(result.status, 'uninstalled');
  assert.deepEqual(recordedSkills(home), []);
  assert.equal(existsSync(join(home, 'skills.lock')), false);
});

test('compact Claude Code recall works without Skill and respects pause and unbound scope', t => {
  const { cli, hook } = fixture(t);
  process.env.MINDMUX_HOOK_GUIDANCE = 'compact';
  const prompt = () => hook('claude-code', { session_id: 'claude', prompt: 'unrelated' });
  assert.match((prompt()).hookSpecificOutput.additionalContext, /Skip proactive memory silently/);
  cli('init', '--local');
  const context = (prompt()).hookSpecificOutput.additionalContext;
  assert.match(context, /Selected bodies: none/);
  assert.match(context, /--skill/);
  assert.doesNotMatch(context, /--review-token/);
  cli('pause', '--json');
  assert.deepEqual(prompt(), {});
  assert.equal(JSON.parse(cli('brain', 'status')).automation.paused, true);
});

test('shared discovery registers multiple hosts once and keeps other registrations on removal', async t => {
  const { root } = fixture(t);
  for (const scope of ['project', 'user']) {
    const agents = ['opencode', 'codex', 'antigravity', 'cursor'];
    const items = agents.map(agent => manageSkill(root, 'install', { agent, scope }));
    assert.equal(new Set(items.map(item => item.owner)).size, 1);
    assert.deepEqual(items.at(-1).agents, agents);
    const remaining = manageSkill(root, 'uninstall', { agent: 'opencode', scope });
    assert.deepEqual(remaining.agents, agents.slice(1));
    assert.equal(manageSkill(root, 'uninstall', { agent: 'opencode', scope }).state, 'current');
    assert.ok(existsSync(join(remaining.path, 'SKILL.md')));
  }
  assert.equal(recordedSkills().length, 2);
  const result = await uninstall(root, { yes: true, json: true }, { detect: async () => ({ kind: 'manual' }) });
  assert.equal(result.status, 'manual');
  assert.deepEqual(recordedSkills(), []);
});

test('detached shared registration only forgets the requested host', t => {
  const { root } = fixture(t);
  const installed = manageSkill(root, 'install', codex);
  manageSkill(root, 'install', { ...codex, agent: 'cursor' });
  rmSync(installed.path, { recursive: true });
  const release = agent => manageSkill(root, 'uninstall', { ...codex, agent });
  assert.deepEqual(release('opencode').agents, ['codex', 'cursor']);
  assert.deepEqual(release('codex').agents, ['cursor']);
  assert.equal(release('cursor').state, 'forgotten');
  assert.equal(existsSync(installed.path), false);
});
