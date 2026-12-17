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
  assert.match(text, /Respect MCP-only instructions/);
  assert.match(text, /start with .*mmx brain status --json.*when shell access and CLI use are allowed/);
  assert.match(text, /Never switch tools to bypass a denial or access Brain files directly/);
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

test('compact updates use known IDs without skipping fresh reads or token review', t => {
  const { root, cli, hook } = fixture(t);
  cli('init', '--local');
  execFileSync(process.execPath, [bin, 'brain', 'create', '--id', 'maple', '--title', 'Maple', '--category', 'decision'],
    { cwd: root, input: 'Maple cache lifetime is 47 seconds.' });
  const skill = readFileSync(join(manageSkill(root, 'install', codex).path, 'SKILL.md'), 'utf8');
  assert.match(skill, /go directly to .*brain read ID/);
  assert.match(skill, /when the target is unclear/);
  assert.match(skill, /Otherwise use .*skill guide write/);
  const prompt = id => hook('codex', { prompt: 'Maple', session_id: id, turn_id: id }).hookSpecificOutput.additionalContext;
  const full = prompt('full');
  assert.match(full, /Before every Page update.*brain read <id>/);
  process.env.MINDMUX_HOOK_GUIDANCE = 'compact';
  const compact = prompt('compact');
  assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(full) / 2);
  assert.match(compact, /Selected bodies: included/);
  assert.match(compact, /Page \[\[maple\]\].*version/);
  assert.match(compact, /47 seconds/);
  assert.doesNotMatch(compact, /run brain index for the complete directory/);
  assert.match(compact, /brain read ID.*brain update ID --expected-version VERSION.*full revised body.*Read back to verify/);
  const tokens = [...compact.matchAll(/--review-token (\S+)/g)].map(m => m[1]);
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0], tokens[1]);
  assert.match(compact, /saved only for verified token-bearing writes/);
  assert.match(compact, /Never replay uncertain writes/);
  delete process.env.MINDMUX_HOOK_GUIDANCE;
  assert.match(prompt('restored'), /run brain index for the complete directory/);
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

test('Agent setup preserves intent and opt-out through repeated registration and refresh', async t => {
  const { root, cli, temp } = fixture(t);
  const call = (...args) => JSON.parse(cli(...args, '-agent'));
  assert.throws(() => call('setup', '--with-skill', '--no-skill'));
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(call('setup', '--no-skill').resumeFlags, ['-agent', '--no-skill']);
  assert.equal(call('schema', 'setup').inputSchema.properties['no-skill'].type, 'boolean');
  const flags = { local: true, json: true, 'non-interactive': true, agent: 'codex' };
  const run = extra => setup(root, { ...flags, ...extra }, { probe: async () => ({ recall: true }) });
  const path = join(temp, '.agents/skills/mindmux-cli');
  assert.equal((await run({ 'no-skill': true })).skillResults[0].reason, 'disabled');
  assert.equal((await run()).skillResults[0].reason, 'disabled');
  assert.equal(existsSync(path), false);
  assert.equal((await run({ 'with-skill': true })).skillResults[0].action, 'installed');
  assert.equal((await run()).skillResults[0].action, 'unchanged');
  assert.equal(call('skill', 'uninstall', '--agent', 'codex').registered, false);
  assert.equal(call('update', '--refresh-integrations').skillResults[0].reason, 'disabled');
  assert.equal(existsSync(path), false);
  assert.equal(call('skill', 'install', '--agent', 'codex').preferences.codex, 'enabled');
  assert.equal(call('update', '--refresh-integrations', '--no-skill').skillResults[0].reason, 'disabled');
  assert.ok(existsSync(path));
  writeFileSync(join(path, 'SKILL.md'), 'edit');
  const partial = await run({ 'with-skill': true });
  assert.equal(partial.installed, true);
  assert.equal(partial.status, 'partial');
  assert.match(partial.skillResults[0].next, /skill status --agent codex/);
  assert.equal(readFileSync(join(path, 'SKILL.md'), 'utf8'), 'edit');
});

test('migrate only successfully refreshed hosts, deduplicate and respect external and project copies', async t => {
  const { root, home, temp } = fixture(t);
  const { refreshUpdateProjects } = await import('../src/update-projects.mjs');
  const other = join(temp, 'other');
  mkdirSync(other);
  const plan = { projects: [root, other, join(temp, 'failed')], warnings: [] };
  const refresh = async project => {
    if (project.endsWith('failed')) throw new Error('failed project');
    return { refreshed: true, agents: ['codex', 'cursor', 'claude-code'] };
  };
  const migrate = () => refreshUpdateProjects(root, { home, plan }, { refresh });
  const external = join(temp, 'claude/skills/mindmux-cli');
  mkdirSync(external, { recursive: true });
  const first = await migrate();
  assert.deepEqual(first.skillResults.map(item => item.action), ['installed', 'registered', 'skipped']);
  assert.equal(first.skillResults[2].reason, 'external');
  assert.equal(first.skills.length, 1);
  assert.equal(first.restartRequired, true);
  assert.equal((await migrate()).skills, undefined);
  assert.deepEqual(readdirSync(external), []);
  rmSync(external, { recursive: true });
  for (const project of [root, other]) manageSkill(project, 'install', { agent: 'claude-code', scope: 'project' });
  assert.equal((await migrate()).skillResults[2].reason, 'project');
  assert.equal(existsSync(external), false);
});

test('versioned references migrate across additions and removals without claiming foreign files', async t => {
  const { root, temp, home } = fixture(t);
  const { cpSync, symlinkSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const { digest, skillBundle } = await import('../src/skill-bundle.mjs');
  const manifest = structuredClone(skillBundle().manifest);
  const baseRevision = manifest.revision;
  const source = join(bin, '../..');
  symlinkSync(join(source, 'node_modules'), join(temp, 'node_modules'));
  const name = 'references/future.md';
  async function release(id, extra) {
    const pkg = join(temp, String(id));
    for (const f of ['src', 'skills', 'package.json']) cpSync(join(source, f), join(pkg, f), { recursive: true });
    mkdirSync(join(pkg, 'docs/agent'), { recursive: true });
    if (extra) writeFileSync(join(pkg, 'skills/mindmux-cli', name), extra);
    manifest.revision = id;
    manifest.releases[id] = { ...manifest.releases[baseRevision], ...(extra ? { [name]: digest(extra) } : {}) };
    writeFileSync(join(pkg, 'docs/agent/skill-manifest.json'), JSON.stringify(manifest));
    return (await import(pathToFileURL(join(pkg, 'src/skill-install.mjs')))).manageSkill;
  }
  const installed = manageSkill(root, 'install', codex);
  const path = join(installed.path, name);
  const add = await release(baseRevision + 1, 'reference');
  writeFileSync(path, 'foreign');
  assert.throws(() => add(root, 'update', codex), /modified/);
  rmSync(path);
  assert.equal(add(root, 'update', codex).revision, baseRevision + 1);
  assert.throws(() => manageSkill(root, 'update', codex), /newer/);
  const retire = await release(baseRevision + 2);
  writeFileSync(path, 'edit');
  assert.throws(() => retire(root, 'update', codex), /modified/);
  writeFileSync(path, 'reference');
  assert.equal(retire(root, 'update', codex).revision, baseRevision + 2);
  assert.equal(existsSync(path), false);
  const dir = join(home, 'skill-installations'), file = join(dir, readdirSync(dir)[0]);
  const record = JSON.parse(readFileSync(file));
  record.allowed['SKILL.md'] = [digest('other build')];
  writeFileSync(file, JSON.stringify(record));
  assert.throws(() => retire(root, 'update', codex), /checksum/);
});

test('Agent preference failures must never recommend installing, and moved homes cannot duplicate ownership', async t => {
  const { temp, root, home, cli } = fixture(t);
  const { configureSkills } = await import('../src/skill-install.mjs');
  const agent = 'claude-code';
  manageSkill(root, 'install', { agent });
  const release = acquireProcessLock(join(home, 'skills.lock'));
  try {
    const [result] = configureSkills([{ project: root, agents: [agent] }], 'disabled');
    assert.match(result.next, /skill disable/);
    assert.doesNotMatch(result.next, /skill install/);
  } finally { release(); }
  assert.equal(JSON.parse(cli('skill', 'disable', '--agent', agent, '-agent')).preference, 'disabled');
  process.env.CLAUDE_CONFIG_DIR = join(temp, 'moved');
  assert.throws(() => manageSkill(root, 'install', { agent }), /destination changed/);
  assert.equal(existsSync(process.env.CLAUDE_CONFIG_DIR), false);
});
