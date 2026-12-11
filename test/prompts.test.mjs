import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { createSetupPrompts } from '../src/prompts.mjs';

function terminal(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  // Like process.stderr, this destination stays open between prompts.
  output.end = () => output;
  let screen = '';
  output.on('data', chunk => { screen += chunk.toString(); });
  t.after(() => { input.destroy(); output.destroy(); });
  const waitFor = async text => {
    for (let i = 0; i < 200; i++) {
      if (screen.includes(text)) return;
      await setTimeout(5);
    }
    assert.fail(`Prompt did not display: ${text}`);
  };
  return { prompts: createSetupPrompts({ input, output }), input, waitFor, screen: () => screen };
}

test('agent checkboxes allow Codex plus OpenCode while deselecting detected Claude Code', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const result = prompts.agents(['claude-code']);
  await waitFor('Which agents');
  input.write(' '); // Deselect detected Claude Code.
  input.write('\x1b[B'); // Down: Claude Code -> Codex.
  input.write(' ');
  input.write('\x1b[B'); // Down: Codex -> OpenCode.
  input.write(' ');
  input.write('\r');
  assert.equal(await result, 'codex,opencode');
});

test('detected agents are visibly preselected and returned once in menu order', async t => {
  const { prompts, input, waitFor, screen } = terminal(t);
  const result = prompts.agents(['antigravity', 'codex', 'opencode', 'codex', 'unknown']);
  await waitFor('Which agents');
  assert.match(screen(), /Codex \(detected\)/);
  assert.match(screen(), /OpenCode 2.x \(detected\)/);
  assert.match(screen(), /Antigravity CLI \(detected\)/);
  assert.doesNotMatch(screen(), /Claude Code \(detected\)|Claude Code and Codex|OpenCode and Antigravity|All detected agents/);
  input.write('\r');
  assert.equal(await result, 'codex,opencode,antigravity');
});

test('no detection requires an explicit selection and empty submission can be corrected', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const result = prompts.agents([]);
  await waitFor('Which agents'); input.write('\r');
  await waitFor('Select at least one agent.');
  input.write('\x1b[B'); input.write(' '); input.write('\r');
  assert.equal(await result, 'codex');
});

test('all four detected agents can be accepted without combination presets', async t => {
  const { prompts, input, waitFor, screen } = terminal(t);
  const result = prompts.agents(['claude-code', 'codex', 'opencode', 'antigravity']);
  await waitFor('Which agents');
  assert.doesNotMatch(screen(), /All detected agents|Claude Code and Codex|OpenCode and Antigravity/);
  input.write('\r');
  assert.equal(await result, 'claude-code,codex,opencode,antigravity');
});

test('deselecting every detected agent requires a new selection', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const result = prompts.agents(['claude-code']);
  await waitFor('Which agents'); input.write(' '); input.write('\r');
  await waitFor('Select at least one agent.');
  input.write('\x1b[A'); // Up wraps to Antigravity.
  input.write(' '); input.write('\r');
  assert.equal(await result, 'antigravity');
});

test('Workspace choices preserve identity and support Down, Up, and Enter', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const first = { id: 'first' }, second = { id: 'second' };
  const result = prompts.choose('Select a Workspace:', [
    { name: 'First Workspace', value: first }, { name: 'Second Workspace', value: second },
  ]);
  await waitFor('First Workspace');
  input.write('\x1b[B'); input.write('\x1b[A'); input.write('\r');
  assert.equal(await result, first);
});

test('creation confirmation defaults to cancel and requires selecting Confirm', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const cancelled = prompts.confirm('Cancel by default?');
  await waitFor('Cancel by default?'); input.write('\r');
  assert.equal(await cancelled, false);
  const confirmed = prompts.confirm('Explicit creation?');
  await waitFor('Explicit creation?'); input.write('\x1b[B'); input.write('\r');
  assert.equal(await confirmed, true);
});

test('empty, duplicate, and overlong names can be corrected without exiting the prompt', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const result = prompts.projectName([{ name: 'Existing Project' }]);
  await waitFor('New Project name:'); input.write('\r');
  await waitFor('Enter a Project name.');
  input.write(' existing PROJECT '); input.write('\r');
  await waitFor('A Project with this name already exists.');
  input.write('x'.repeat(201)); input.write('\r');
  await waitFor('Use at most 200 characters.');
  input.write('  mindmux-cli  '); input.write('\r');
  assert.equal(await result, 'mindmux-cli');
});

test('Ctrl+C cancels the prompt rather than accepting a selection', async t => {
  const { prompts, input, waitFor } = terminal(t);
  const result = prompts.agents([]);
  const cancelled = assert.rejects(result, error => error.name === 'ExitPromptError');
  await waitFor('Which agents'); input.write('\x03');
  await cancelled;
});
