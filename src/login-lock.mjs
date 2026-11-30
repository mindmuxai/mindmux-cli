import { acquireProcessLock, removeStaleProcessLock } from './process-lock.mjs';

// Login launch locks historically allow recovery of old empty directories.
export const acquireLoginLaunchLock = lock => acquireProcessLock(lock, { recoverEmpty: true });
export const removeStaleLoginLaunchLock = lock => removeStaleProcessLock(lock, { recoverEmpty: true });
