// Let the pinned brain.md uninstaller compute its changes in an isolated copy.
// Apply those changes through parent journal-aware writes, never by a child
// mutating the actual project outside the write-ahead transaction.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { localCommand } from './brain.mjs';
import { guardPath } from './host-config.mjs';
import { writeAtomic, removeFile } from './storage.mjs';
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
export function planLegacyHookRemoval(root, agent) {
  const folder = agent === 'codex' ? '.codex' : '.claude';
  const names = [join(folder, agent === 'codex' ? 'hooks.json' : 'settings.json'), join(folder, 'hooks/brain-session-start')];
  for (const name of names) guardPath(root, join(root, name));
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-legacy-hook-plan-')));
  const original = names.map(name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : null);
  let translated;
  try {
    for (const [index, name] of names.entries()) if (original[index] !== null) {
      mkdirSync(dirname(join(temp, name)), { recursive: true }); writeFileSync(join(temp, name), original[index], { mode: 0o600 });
    }
    if (agent === 'codex' && original[0]) {
      const data = JSON.parse(original[0]); let changed = false;
      const expected = `sh ${quote(join(realpathSync(root), names[1]))} codex`; translated = `sh ${quote(join(temp, names[1]))} codex`;
      for (const group of data.hooks?.SessionStart || []) for (const hook of group.hooks || []) {
        if (hook.type === 'command' && hook.command === expected) { hook.command = translated; changed = true; }
      }
      if (changed) writeFileSync(join(temp, names[0]), JSON.stringify(data), { mode: 0o600 });
    }
    localCommand(temp, ['uninstall-hooks', '--agent', agent]);
    const actions = names.map((name, index) => ({ path: join(root, name), before: original[index], content: existsSync(join(temp, name)) ? readFileSync(join(temp, name), 'utf8') : null }));
    if (translated && actions[0].content && JSON.parse(actions[0].content).hooks?.SessionStart?.some(group => group.hooks?.some(hook => hook.command === translated))) throw new Error('brain.md hook migration could not be planned safely.');
    return actions.filter(action => action.content !== action.before);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
export function applyLegacyHookRemoval(actions) {
  for (const action of actions) {
    const current = existsSync(action.path) ? readFileSync(action.path, 'utf8') : null;
    if (current !== action.before) throw new Error(`Legacy hook configuration changed during migration: ${action.path}`);
    if (action.content === null) removeFile(action.path); else writeAtomic(action.path, action.content);
  }
}
