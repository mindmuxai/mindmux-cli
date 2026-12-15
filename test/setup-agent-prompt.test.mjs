import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSetupPrompts } from '../src/prompts.mjs';
import { setup } from '../src/setup.mjs';

test('setup installs only Codex and OpenCode selected with the real checkbox prompt', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-agent-checkbox-')));
  const root = join(dir, 'project'), bin = join(dir, 'bin');
  mkdirSync(root); mkdirSync(bin);
  // Only Claude is detected. The user deselects it and selects a previously
  // unavailable combination, including a host not found on PATH.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const saved = Object.fromEntries(['PATH', 'MINDMUX_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { PATH: bin, MINDMUX_HOME: join(dir, 'home'), CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude') });
  const input = new PassThrough(), output = new PassThrough();
  output.end = () => output;
  let screen = '';
  output.on('data', chunk => { screen += chunk.toString(); });
  t.after(() => {
    input.destroy(); output.destroy();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const result = setup(root, { local: true, json: true }, {
    prompts: createSetupPrompts({ input, output }),
    codexHooks: () => ({ supported: true, enabled: true, message: 'Fixture hooks enabled.' }),
    probe: async () => ({ connected: true, recall: true }),
  });
  for (let tries = 0; !screen.includes('Which agents') && tries < 200; tries++) await setTimeout(5);
  assert.match(screen, /Claude Code \(detected\)/);
  input.write(' '); // Deselect Claude Code.
  input.write('\x1b[B'); input.write(' '); // Select Codex.
  input.write('\x1b[B'); input.write(' '); // Select OpenCode.
  input.write('\r');
  const installed = await result;
  assert.equal(installed.installed, true);
  assert.deepEqual(installed.agents, ['codex', 'opencode']);
  const manifest = JSON.parse(readFileSync(join(root, '.mindmux/cli/setup.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.agents), ['codex', 'opencode']);
  assert.ok(existsSync(join(root, '.codex/hooks.json')));
  assert.ok(existsSync(join(root, '.opencode/plugins/mindmux/index.ts')));
  assert.equal(existsSync(join(root, '.claude/settings.local.json')), false);
  assert.equal(existsSync(join(root, '.agents/mcp_config.json')), false);
  assert.equal(existsSync(join(root, '.mindmux/cli/setup.lock')), false);
});
