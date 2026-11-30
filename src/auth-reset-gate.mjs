import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireProcessLock } from './process-lock.mjs';
import { homeDir } from './storage.mjs';
import { operationBudget } from './operation-budget.mjs';
import { CliError } from './errors.mjs';

// This gate lives outside auth/, so deleting credentials never deletes the gate.
// Hold it briefly while registering an auth operation, or throughout a reset's
// preflight and deletion. Never wait for a server lock while holding this gate.
export function tryAuthResetGate() {
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  const unlock = acquireProcessLock(join(homeDir(), 'auth-reset.lock'));
  if (!unlock) return undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    unlock();
  };
  process.once('exit', release);
  return release;
}

export function authBusyError() {
  return new CliError('AUTH_BUSY', 'CLI authentication is busy. Finish active authentication or cleanup, then retry. Run mmx doctor --support to inspect locks; do not delete a live process lock.', { retryable: true });
}

export async function acquireAuthResetGate({ waitMs = operationBudget()?.authWaitMs ?? 1500 } = {}) {
  const end = Date.now() + waitMs;
  for (;;) {
    operationBudget()?.signal.throwIfAborted();
    const release = tryAuthResetGate();
    if (release) return release;
    if (Date.now() >= end) throw authBusyError();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
