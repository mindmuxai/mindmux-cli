import { binding, preferences, readJson, homeDir, serverUrl, DEFAULT_SERVER } from './storage.mjs';
import { join } from 'node:path';
import { targetKey, explicitTargetKey } from './target-key.mjs';
import { usageError } from './errors.mjs';

// A project binding is a default, not an authorization boundary. Explicit
// targets are immutable for this operation; Cloud remains the authority.
export const cloudEndpoint = (root, value) => serverUrl(value ?? (root ? preferences(root).mindmuxCli?.server : undefined) ?? readJson(join(homeDir(), 'config.json'), {}).server ?? DEFAULT_SERVER);
export function selectBrain(root, { brainId, server } = {}) {
  if (server !== undefined && brainId === undefined) throw usageError('--server requires --brain-id for Brain operations.');
  if (brainId !== undefined) {
    if (typeof brainId !== 'string' || !brainId.trim() || /[\s\0]/.test(brainId)) throw usageError('brainId must be a non-empty ID without whitespace.');
    const target = { kind: 'cloud', brainId, server: cloudEndpoint(root, server) };
    return { target, bindingKey: explicitTargetKey(target), explicit: true };
  }
  return { target: binding(root), bindingKey: targetKey(root) };
}
export const operationTargetKey = (root, brain) => brain.explicit ? explicitTargetKey(brain.target) : targetKey(root);
export const targetSelection = brain => brain.target ? { target: brain.target, bindingKey: brain.bindingKey, explicit: brain.explicit === true } : {};

// Resource identity is independent of whether the caller used the default or
// named the same Brain explicitly. Keep selectors separately for safe recovery.
export const resourceTarget = (root, proof) => proof.target || binding(root);
export const targetIdentity = target => target.kind === 'cloud' ? [target.kind, target.server, target.brainId] : [target.kind, target.directory];
export const sameResource = (root, a, b) => a.kind === b.kind && a.id === b.id
  && JSON.stringify(targetIdentity(resourceTarget(root, a))) === JSON.stringify(targetIdentity(resourceTarget(root, b)));
