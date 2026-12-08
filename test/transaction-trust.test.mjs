import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { beginFileTransaction } from '../src/file-transaction.mjs';
import { acquireProjectLock } from '../src/project-lock.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-transaction-trust-'))), root = join(dir, 'project'), home = join(dir, 'home');
  mkdirSync(join(root, '.mindmux/cli'), { recursive: true });
  const previous = process.env.MINDMUX_HOME; process.env.MINDMUX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.MINDMUX_HOME; else process.env.MINDMUX_HOME = previous; rmSync(dir, { recursive: true, force: true }); });
  return { root, home, dir, marker: join(root, '.mindmux/cli/transaction.json'), saved: join(home, 'transactions', sha(root) + '.json') };
}
async function pendingTransaction(t, f) {
  const file = join(f.root, '.mcp.json'); writeFileSync(file, 'original configuration');
  const ready = join(f.dir, 'ready');
  const program = `import {acquireProjectLock} from ${JSON.stringify(pathToFileURL(join(repo, 'src/project-lock.mjs')).href)}; import {beginFileTransaction} from ${JSON.stringify(pathToFileURL(join(repo, 'src/file-transaction.mjs')).href)}; import {writeAtomic} from ${JSON.stringify(pathToFileURL(join(repo, 'src/storage.mjs')).href)}; import {writeFileSync} from 'node:fs'; acquireProjectLock(${JSON.stringify(f.root)});const tx=beginFileTransaction(${JSON.stringify(f.root)},[{path:${JSON.stringify(file)},content:'original configuration',mode:0o600}],'isolated backup');tx.run(()=>writeAtomic(${JSON.stringify(file)},'partial configuration'));writeFileSync(${JSON.stringify(ready)},'');setInterval(()=>{},60000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: { ...process.env, MINDMUX_HOME: f.home }, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const deadline = Date.now() + 10000;
  while (!existsSync(ready)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('Child transaction failed to start.');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  return file;
}

test('project-only inline journal cannot overwrite or delete ordinary project files', t => {
  const f = fixture(t), victim = join(f.root, 'source.txt'); writeFileSync(victim, 'keep source');
  for (const content of ['forged replacement', null]) {
    writeFileSync(f.marker, JSON.stringify({ schema: 1, project: f.root, pid: 2147483647, files: [{ path: victim, content, mode: 0o600, allowed: [sha('keep source')] }] }));
    assert.throws(() => acquireProjectLock(f.root), /no trusted private journal/);
    assert.equal(readFileSync(victim, 'utf8'), 'keep source'); assert.equal(existsSync(f.marker), true);
  }
});

for (const forged of ['commit', 'inline', 'malformed']) test(`project ${forged} marker cannot override the private pending decision`, async t => {
  const f = fixture(t), config = await pendingTransaction(t, f), victim = join(f.root, 'source.txt'); writeFileSync(victim, 'keep source');
  if (forged === 'commit') writeFileSync(f.marker, JSON.stringify({ schema: 2, home: f.home, journal: sha(f.root), committed: true }));
  if (forged === 'inline') writeFileSync(f.marker, JSON.stringify({ schema: 1, pid: 2147483647, project: f.root, files: [{ path: victim, content: 'forged', mode: 0o600, allowed: [sha('keep source')] }] }));
  if (forged === 'malformed') writeFileSync(f.marker, '{malformed');
  const release = acquireProjectLock(f.root); release();
  assert.equal(readFileSync(config, 'utf8'), 'original configuration'); assert.equal(readFileSync(victim, 'utf8'), 'keep source');
  assert.equal(existsSync(f.saved), false); assert.equal(existsSync(f.marker), false);
});

test('private recovery rejects unmanaged paths before changing any file', async t => {
  const f = fixture(t), config = await pendingTransaction(t, f), victim = join(f.root, 'source.txt'); writeFileSync(victim, 'keep source');
  const journal = JSON.parse(readFileSync(f.saved)); journal.files.push({ path: victim, content: 'forged', mode: 0o600, allowed: [sha('keep source')] });
  writeFileSync(f.saved, JSON.stringify(journal));
  assert.throws(() => acquireProjectLock(f.root), /outside managed configuration/);
  assert.equal(readFileSync(config, 'utf8'), 'partial configuration'); assert.equal(readFileSync(victim, 'utf8'), 'keep source'); assert.equal(existsSync(f.saved), true);
});

test('unmanaged transaction paths are rejected before a private journal is created', t => {
  const f = fixture(t), path = join(f.root, 'package.json'); writeFileSync(path, '{}');
  assert.throws(() => beginFileTransaction(f.root, [{ path, content: '{}', mode: 0o600 }], 'backup'), /outside managed configuration/);
  assert.equal(existsSync(f.saved), false); assert.equal(readFileSync(path, 'utf8'), '{}');
});

test('recovery refuses a private journal made writable by other users', async t => {
  const f = fixture(t), config = await pendingTransaction(t, f);
  const { chmodSync } = await import('node:fs'); chmodSync(f.saved, 0o666);
  assert.throws(() => acquireProjectLock(f.root), /unsafe writable permissions/);
  assert.equal(readFileSync(config, 'utf8'), 'partial configuration'); assert.equal(existsSync(f.saved), true);
});
