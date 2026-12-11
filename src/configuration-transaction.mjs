// Shared project configuration transactions for setup and connect-only repair.
import { beginFileTransaction } from './file-transaction.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homeDir, writeJson } from './storage.mjs';
import { guardPath } from './host-config.mjs';

export function snapshot(root, paths) {
  return paths.map(path => {
    guardPath(root, path);
    return { path, content: existsSync(path) ? readFileSync(path, 'utf8') : null, mode: existsSync(path) ? statSync(path).mode & 0o777 : null };
  });
}
export async function transaction(root, files, run) {
  for (const file of files) {
    guardPath(root, file.path);
    const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null;
    if (current !== file.content) throw new Error(`Configuration changed during preparation: ${file.path}. Retry without overwriting the external edit.`);
  }
  const backup = join(homeDir(), 'backups', createHash('sha256').update(root).digest('hex'), `${Date.now()}-${randomUUID()}.json`);
  writeJson(backup, { project: root, createdAt: new Date().toISOString(), files });
  const journal = beginFileTransaction(root, files, backup);
  const interrupted = () => {
    try { journal.rollback(); } catch (error) { console.error(`Interrupted setup rollback failed: ${error.message}. Backup: ${backup}`); }
  };
  process.prependOnceListener('exit', interrupted);
  try {
    const result = await journal.run(run);
    const completion = journal.commit();
    process.removeListener('exit', interrupted);
    return { ...result, backup, ...(completion.cleanupPending ? { cleanupPending: true, warnings: [...(result.warnings || []), 'Configuration committed; private journal cleanup is pending. Restore CLI home permissions and retry.'] } : {}) };
  }
  catch (error) {
    process.removeListener('exit', interrupted);
    try { journal.rollback(); } catch (rollback) { throw new Error(`${error.message}; rollback failed: ${rollback.message}. Backup: ${backup}`); }
    throw new Error(`${error.message} Project configuration restored. Backup: ${backup}`);
  }
}
