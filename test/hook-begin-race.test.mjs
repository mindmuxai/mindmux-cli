import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const cliUrl = new URL('../src/cli.mjs', import.meta.url).href;
const session = 'fixture-session', turn = 'fixture-turn';
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-hook-begin-race-'))), root = join(dir, 'project'); mkdirSync(root);
  const env = { ...process.env, MINDMUX_HOME: join(dir, 'home') };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, [bin, '--project', root, 'init', '--local'], { env, stdio: 'ignore' });
  const cli = (args, input = '') => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, '--project', root, ...args], { env, timeout: 10000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr || error.message));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(args[0] === 'hook' ? JSON.stringify({ cwd: root, session_id: session, turn_id: turn, prompt: 'hello', ...input }) : input);
  });
  const state = () => JSON.parse(readFileSync(join(root, '.mindmux/cli/reviews', createHash('sha256').update(session).digest('hex') + '.json')));
  return { dir, root, env, cli, state };
}

// Pause precisely before the selected session-lock acquisition. This reproduces
// an OS scheduling gap, without changing the hook/review implementation.
async function pausedHook(t, f, event, acquisition, input = {}) {
  const resume = join(f.dir, `resume-${event}`);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.mkdirSync; let acquisitions = 0;
    fs.mkdirSync = function(path, ...args) {
      if (String(path).includes('/reviews/') && String(path).endsWith('.lock') && ++acquisitions === ${acquisition}) {
        fs.writeSync(1, 'paused-before-review-lock\\n');
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(${JSON.stringify(resume)})) {
          if (Date.now() > deadline) throw new Error('Fixture hook was not resumed');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    const { main } = await import(${JSON.stringify(cliUrl)});
    await main(['--project', ${JSON.stringify(f.root)}, 'hook', '--agent', 'codex', ${JSON.stringify(event)}]);
  `], { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit'); t.after(() => child.kill('SIGKILL'));
  child.stdin.end(JSON.stringify({ cwd: f.root, session_id: session, turn_id: turn, prompt: 'hello', ...input }));
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error(errors || 'Hook exited before the lock seam'); })]);
  return async () => {
    writeFileSync(resume, 'continue'); const [code] = await exited; assert.equal(code, 0, errors);
    return JSON.parse(output.slice(output.indexOf('\n') + 1));
  };
}

test('an older prompt cannot replace a newer generation while waiting to begin review', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const resume = await pausedHook(t, f, 'prompt', 2, { turn_id: 'old-turn' });
  const newer = await f.cli(['hook', '--agent', 'codex', 'prompt'], { turn_id: 'new-turn' });
  const token = newer.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  const older = await resume();
  assert.deepEqual(older, {}, 'the obsolete prompt must not emit knowledge or a replacement token');
  assert.equal(f.state().turnId, 'new-turn');
  assert.equal(f.state().token, token, 'the token already delivered to the newer turn must remain valid');
});

for (const event of ['stop', 'interrupt']) test(`a delayed ${event} cannot close a replacement review after pause and resume`, { timeout: 15000 }, async t => {
  const f = fixture(t);
  await f.cli(['hook', '--agent', 'codex', 'prompt']);
  const resume = await pausedHook(t, f, event, 1);
  await f.cli(['pause', '--json']); await f.cli(['resume', '--json']);
  const newer = await f.cli(['hook', '--agent', 'codex', 'prompt']);
  const token = newer.hookSpecificOutput.additionalContext.match(/--review-token ([a-f0-9]{64})/)[1];
  assert.deepEqual(await resume(), {});
  assert.equal(f.state().token, token);
  assert.equal(f.state().status, 'active', 'the old Stop must not close the newly active review');
  assert.equal((await f.cli(['brain', 'review', '--review-token', token, '--outcome', 'no-changes', '--reason', 'No durable fixture knowledge'])).reviewed, true);
});

test('beginReview cannot re-arm a hook captured before an automation revision change', async t => {
  const f = fixture(t); await f.cli(['hook', '--agent', 'codex', 'prompt']);
  const previous = f.state();
  await f.cli(['pause', '--json']); await f.cli(['resume', '--json']);
  const { beginReview } = await import('../src/review.mjs');
  const result = await beginReview(f.root, { session_id: session, turn_id: turn }, {
    expectedTarget: previous.targetKey, expectedGeneration: previous.token, expectedRevision: previous.automationRevision,
  });
  assert.equal(result, null);
  assert.equal(f.state().token, previous.token, 'an obsolete hook must not create a new review under the resumed policy');
});
