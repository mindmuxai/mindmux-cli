import { homeDir } from './storage.mjs';
// Only a private, owner-checked journal can authorize recovery. The project
// marker is a discovery hint; it never supplies file contents or commit state.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync, renameSync, chmodSync, rmSync } from 'node:fs';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { alive } from './process-lock.mjs';

const context = new AsyncLocalStorage();
const digest = content => content === null ? null : createHash('sha256').update(content).digest('hex');
const journalPath = root => join(root, '.mindmux/cli/transaction.json');
const privatePath = root => join(homeDir(), 'transactions', `${digest(root)}.json`);
export const hasProjectTransaction = root => existsSync(journalPath(root)) || existsSync(privatePath(root));
const managedPaths = new Set([
  '.gitignore', '.mindmux/preferences.json', '.mindmux/cli/setup.json', '.mindmux/cli/integrations.json',
  '.mcp.json', '.codex/config.toml', '.codex/hooks.json', '.codex/hooks/brain-session-start',
  '.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/brain-session-start',
  'AGENTS.md', 'CLAUDE.md', '.cursor/hooks.json', '.cursor/rules/mindmux.mdc',
  '.opencode/plugins/mindmux/index.ts', '.agents/mcp_config.json', '.agents/rules/mindmux.md',
]);
function guard(root, path) {
  const rel = relative(root, path);
  if (!isAbsolute(path) || !rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Transaction path escaped project.');
  for (let current = path; current !== root; current = dirname(current)) if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Transaction configuration symlink: ${current}`);
}
function privateGuard(root) {
  const path = privatePath(root); guard(homeDir(), path);
  for (const current of [join(homeDir(), 'transactions'), path]) {
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info && (process.getuid && info.uid !== process.getuid())) throw new Error('Private configuration journal is not owned by this user.');
    if (info && (info.mode & 0o022)) throw new Error('Private configuration journal has unsafe writable permissions. Restore private CLI home permissions before retrying.');
  }
  return path;
}
function atomic(path, content, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, { mode }); chmodSync(temp, mode); renameSync(temp, path);
}
export function recordFileChange(path, content) { context.getStore()?.(resolve(path), content); }
function validateFiles(root, files) {
  if (!Array.isArray(files)) throw new Error('Invalid private configuration journal files.');
  const seen = new Set();
  for (const file of files) {
    if (typeof file.path !== 'string' || !managedPaths.has(relative(root, file.path)) || seen.has(file.path)) throw new Error('Transaction contains a path outside managed configuration.');
    guard(root, file.path); seen.add(file.path);
    if ((file.content !== null && typeof file.content !== 'string') || (file.content !== null && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)) || !Array.isArray(file.allowed) || !file.allowed.length || !file.allowed.every(hash => hash === null || /^[a-f0-9]{64}$/.test(hash))) throw new Error('Invalid private configuration journal file record.');
  }
}
function validateJournal(root, journal) {
  if (journal.schema !== 2 || journal.project !== root || !['pending', 'complete'].includes(journal.state) || !/^[a-f0-9-]{36}$/.test(journal.id || '') || !Number.isSafeInteger(journal.pid) || journal.pid <= 0) throw new Error('Invalid private configuration journal. Preserve it and restore from backup before retrying.');
  validateFiles(root, journal.files);
}
function restore(root, journal) {
  validateJournal(root, journal);
  for (const file of journal.files) {
    const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null;
    if (!file.allowed.includes(digest(current))) throw new Error(`Configuration changed after interrupted transaction: ${file.path}. Preserve edits and restore from backup ${journal.backup}.`);
  }
  for (const file of [...journal.files].reverse()) {
    if (file.content === null) rmSync(file.path, { force: true });
    else atomic(file.path, file.content, file.mode);
  }
}
function cleanup(root, saved) {
  // Remove the untrusted hint first. A crash can then leave only a private
  // complete journal, which is independently discoverable and safe to clean.
  rmSync(journalPath(root), { force: true }); rmSync(saved, { force: true });
}
export function recoverProjectTransaction(root) {
  const path = journalPath(root), saved = privateGuard(root); guard(root, path);
  if (!hasProjectTransaction(root)) return;
  if (!existsSync(saved)) throw new Error('Project recovery marker has no trusted private journal. Retry with the original MINDMUX_HOME or preserve the marker for inspection; project-provided recovery data will not be replayed.');
  const journal = JSON.parse(readFileSync(saved, 'utf8')); validateJournal(root, journal);
  if (journal.state === 'complete') { cleanup(root, saved); return; }
  if (alive(journal.pid)) throw new Error('A configuration transaction owner is still active. Retry after it finishes.');
  restore(root, journal);
  atomic(saved, JSON.stringify({ ...journal, state: 'complete', outcome: 'rolled-back' }));
  cleanup(root, saved);
}
export function beginFileTransaction(root, files, backup) {
  const path = journalPath(root), saved = privateGuard(root); guard(root, path);
  if (hasProjectTransaction(root)) throw new Error('An interrupted configuration transaction needs recovery before continuing.');
  const journal = { schema: 2, id: randomUUID(), state: 'pending', project: root, pid: process.pid, backup, files: files.map(file => ({ ...file, allowed: [digest(file.content)] })) };
  validateJournal(root, journal);
  const save = () => atomic(saved, `${JSON.stringify(journal)}\n`);
  save(); atomic(path, JSON.stringify({ schema: 2, home: homeDir(), journal: digest(root) }));
  let completed = false;
  const finish = outcome => {
    // The commit point is exclusively in the private journal. Project marker
    // tampering cannot commit, discard or change the recovery decision.
    atomic(saved, JSON.stringify({ ...journal, state: 'complete', outcome }));
    completed = true;
    try { cleanup(root, saved); return { cleanupPending: false }; }
    catch { return { cleanupPending: true }; }
  };
  return {
    run: callback => context.run((target, content) => {
      const file = journal.files.find(file => file.path === target);
      if (!file) return;
      if (completed) throw new Error('Configuration transaction is already complete.');
      const hash = digest(content);
      if (!file.allowed.includes(hash)) { file.allowed.push(hash); save(); }
    }, callback),
    rollback: () => { if (completed) return; restore(root, journal); return finish('rolled-back'); },
    commit: () => finish('committed'),
  };
}
