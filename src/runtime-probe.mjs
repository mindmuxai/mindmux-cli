// Executed by the candidate's own Node before shared activation. All writes are
// confined to a disposable local Brain; no user login, binding or Cloud access.
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bin = fileURLToPath(new URL('../bin/mmx.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'mmx-candidate-probe-')), root = join(dir, 'project');
mkdirSync(root);
const env = { PATH: '', HOME: dir, MINDMUX_HOME: join(dir, 'home'), CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), MINDMUX_NO_UPDATE_CHECK: '1' };
const cli = (args, input) => JSON.parse(execFileSync(process.execPath, [bin, '--project', root, ...args], {
  env, cwd: root, input, encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024,
}));
const client = new Client({ name: 'mindmux-runtime-validation', version: '1' });
try {
  cli(['init', '--local']);
  cli(['brain', 'create', '--id', 'runtime-validation', '--title', 'Runtime validation', '--category', 'decision', '--source', 'Disposable runtime validation'], 'Runtime validation content.');
  const page = cli(['brain', 'read', 'runtime-validation']);
  if (!page.compiledTruth.includes('Runtime validation content.')) throw new Error('Candidate Brain read failed.');
  cli(['brain', 'update', 'runtime-validation', '--expected-version', String(page.version), '--summary', 'Validate replacement'], 'Updated runtime validation content.');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, '--project', root, 'mcp', 'serve'], env, cwd: root, stderr: 'pipe' }), { timeout: 5000 });
  const tools = await client.listTools({}, { timeout: 5000 });
  if (!tools.tools.some(tool => tool.name === 'mindmux_brain')) throw new Error('Candidate MCP tools are unavailable.');
  for (const args of [{ operation: 'read', id: 'runtime-validation' }, { operation: 'recall', query: 'validation' }]) {
    const result = await client.callTool({ name: 'mindmux_brain', arguments: args }, undefined, { timeout: 5000 });
    if (result.isError) throw new Error('Candidate MCP Brain operation failed.');
    if (args.operation === 'read' && !result.content.some(item => item.text?.includes('Updated runtime validation content.'))) throw new Error('Candidate MCP read returned incorrect data.');
  }
  const hook = cli(['hook', '--agent', 'claude-code', 'session-start'], JSON.stringify({ cwd: root, session_id: 'runtime-validation' }));
  if (!hook.hookSpecificOutput?.additionalContext) throw new Error('Candidate hook context was not delivered.');
  console.log('runtime-functional-validation-ok');
} finally {
  await client.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
