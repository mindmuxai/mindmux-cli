import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJson, homeDir } from './storage.mjs';
import { guardPath } from './host-config.mjs';
import { assertBrainTarget } from './target-key.mjs';
import { operationTargetKey, targetSelection } from './brain-target.mjs';
import { acquireProcessLock } from './process-lock.mjs';
import { CliError } from './errors.mjs';

export const contentHash = value => createHash('sha256').update(String(value).trim()).digest('hex');
export const versionOf = value => value?.version ?? value?.page?.version ?? value?.rootPage?.version;
const shellArg = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const directory = root => join(root, '.mindmux/cli/writes');
const file = (root, id) => {
  if (!/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(id || '')) throw new CliError('INVALID_ARGUMENT', 'A valid write operation ID is required.');
  const path = join(directory(root), `${id}.json`); guardPath(root, path); return path;
};
export async function readResource(brain, resource) {
  const value = await (resource.kind === 'root' ? brain.readRoot(resource.id) : brain.read(resource.id));
  const version = versionOf(value);
  if (version === undefined || version === null) throw new Error('Brain read did not provide a version for verification.');
  return { value, proof: { ...resource, version } };
}
function matchesIntent(value, intent = {}) {
  const page = value.page ?? value.rootPage ?? value;
  if (intent.bodyHash !== undefined) {
    const body = page.compiledTruth ?? page.body;
    if (typeof body !== 'string' || contentHash(body) !== intent.bodyHash) return false;
  }
  const metadata = page.frontmatter ?? page;
  for (const key of ['title', 'category', 'status']) if (intent[key] !== undefined && metadata[key] !== intent[key]) return false;
  // An append has no unique server receipt unless a response version was received.
  return intent.operation === 'append' ? null : true;
}
function assertTarget(root, record, brain) {
  if (record.targetKey !== operationTargetKey(root, brain)) throw new CliError('BINDING_CHANGED', 'Write operation belongs to a different project binding. No recovery was attempted.', { next: 'Inspect the original binding; never redirect a pending operation to another Brain.' });
}
function inspect(record, current) {
  const matches = matchesIntent(current.value, record.intent);
  const sameVersion = (record.returnedVersion ?? record.verifiedVersion) !== undefined && String(record.returnedVersion ?? record.verifiedVersion) === String(current.proof.version);
  const verified = record.responseReceived && sameVersion && matches !== false;
  return { operationId: record.id, resource: record.resource, state: record.state === 'not-started' ? 'not-started' : verified ? 'verified' : record.responseReceived ? 'conflict' : matches === true ? 'content-matches' : 'unknown',
    version: current.proof.version, matchesIntent: matches, writeReplayed: false,
    ...(verified ? { proof: { ...current.proof, ...record.selection } } : {}),
    next: verified ? 'The acknowledged write is verified at this version.' : 'Read the complete current resource and reconcile. Content matching alone does not prove which request wrote it; do not blindly repeat creates or Timeline appends.' };
}
function persist(root, record) { writeJson(file(root, record.id), { ...record, updatedAt: new Date().toISOString() }); }
export async function verifiedWrite(root, token, brain, resource, run, intent) {
  assertBrainTarget(root, brain);
  const record = { id: randomUUID(), targetKey: operationTargetKey(root, brain), selection: targetSelection(brain), resource, intent: intent || {}, responseReceived: false,
    ...(token ? { reviewTokenHash: contentHash(token) } : {}), state: 'started', createdAt: new Date().toISOString() };
  guardPath(root, directory(root)); mkdirSync(directory(root), { recursive: true, mode: 0o700 });
  const release = acquireProcessLock(join(directory(root), `${record.id}.lock`));
  if (!release) throw new Error('Write operation is busy.');
  // Persist intent before sending a mutation. No body or conversation is stored.
  try {
    persist(root, record);
    try {
      assertTarget(root, record, brain);
      assertBrainTarget(root, brain);
      const result = await run();
      record.responseReceived = true;
      record.returnedVersion = versionOf(result);
      record.state = 'verification-pending'; persist(root, record);
      assertTarget(root, record, brain);
      assertBrainTarget(root, brain);
      const current = await readResource(brain, resource);
      assertTarget(root, record, brain);
      // Some APIs do not return a version; content checks plus read-back still
      // support the existing successful-write proof, but recovery stays conservative.
      if ((record.intent.operation === 'append' && record.returnedVersion === undefined) || ((record.returnedVersion ?? record.verifiedVersion) !== undefined && String(record.returnedVersion ?? record.verifiedVersion) !== String(current.proof.version)) || matchesIntent(current.value, record.intent) === false) {
        throw new CliError('WRITE_VERIFICATION_FAILED', 'Brain changed before write verification or returned content differs from the submitted intent.', { outcome: 'unknown' });
      }
      record.verifiedVersion = current.proof.version;
      record.state = 'verified'; persist(root, record);
      return { result, proof: { ...current.proof, ...record.selection }, operationId: record.id };
    } catch (cause) {
      record.state = record.responseReceived ? 'verification-pending' : cause instanceof CliError && cause.outcome === 'not-started' ? 'not-started' : 'unknown'; persist(root, record);
      let recovery;
      // A lost mutation response may still have committed. Inspect once, never
      // replay the mutation and never turn matching content into claimed success.
      if (!record.responseReceived && record.state !== 'not-started') {
        try {
          assertTarget(root, record, brain); assertBrainTarget(root, brain);
          const current = await readResource(brain, resource);
          assertTarget(root, record, brain); assertBrainTarget(root, brain);
          recovery = inspect(record, current);
        } catch {}
      }
      const error = new CliError(cause instanceof CliError ? cause.code : 'WRITE_FAILED', `${record.responseReceived ? 'Write completed but verification failed' : record.state === 'not-started' ? 'Write was rejected before mutation' : 'Write failed; its outcome may be unknown'}: ${cause.message}`, {
        outcome: record.state === 'not-started' ? 'not-started' : 'unknown', cause, next: `Run env ${shellArg(`MINDMUX_HOME=${homeDir()}`)} mmx --project ${shellArg(root)} brain recover ${record.id}${brain.explicit ? ` --brain-id ${shellArg(brain.target.brainId)} --server ${shellArg(brain.target.server)}` : ''} in the same project to inspect the result without replaying the write. Resolve conflicts before another mutation.`,
      });
      error.operationId = record.id;
      error.recovery = recovery || { operationId: record.id, state: record.state, writeReplayed: false };
      throw error;
    }
  } finally { release(); }
}
export async function recoverWrite(root, brain, id) {
  assertBrainTarget(root, brain);
  const path = file(root, id);
  if (!existsSync(path)) throw new CliError('OPERATION_NOT_FOUND', 'Unknown write operation in this project.');
  const release = acquireProcessLock(join(directory(root), `${id}.lock`));
  if (!release) throw new CliError('OPERATION_BUSY', 'The original write or another recovery is still active.', { next: 'Wait for the active operation to finish before inspecting it again.' });
  try {
    // Read authoritative metadata only after excluding the original writer.
    const record = readJson(path, {});
    if (record.id !== id || !record.resource) throw new CliError('OPERATION_NOT_FOUND', 'Unknown write operation in this project.');
    assertTarget(root, record, brain);
    assertBrainTarget(root, brain);
    const current = await readResource(brain, record.resource);
    assertTarget(root, record, brain);
    assertBrainTarget(root, brain);
    const recovery = inspect(record, current);
    record.state = recovery.state; persist(root, record);
    return { recovery, record };
  } finally { release(); }
}
