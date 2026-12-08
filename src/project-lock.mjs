import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireProcessLock } from './process-lock.mjs';
import { recoverProjectTransaction, hasProjectTransaction } from './file-transaction.mjs';
import { guardPath } from './host-config.mjs';

export function acquireProjectLock(root) {
  const path = join(root, '.mindmux/cli/setup.lock'); guardPath(root, path);
  mkdirSync(join(root, '.mindmux/cli'), { recursive: true, mode: 0o700 });
  // Legacy unowned empty locks are not proof of a dead owner. Never delete a
  // possibly live old installer's lock just because it has existed for a while.
  const release = acquireProcessLock(path);
  if (!release) throw new Error(`Another setup/remove/refresh is active in ${root}. An unowned legacy lock requires inspection before recovery.`);
  try { recoverProjectTransaction(root); return release; }
  catch (error) { release(); throw error; }
}

// Mutating lifecycle commands recover before ownership preflight, which may
// otherwise see an interrupted transaction's deliberately intermediate state.
export function recoverPendingProject(root) {
  const path = join(root, '.mindmux/cli/transaction.json'); guardPath(root, path);
  if (!hasProjectTransaction(root)) return;
  const release = acquireProjectLock(root); release();
}
