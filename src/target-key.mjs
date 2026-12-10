import { createHash } from 'node:crypto';
import { binding, preferences } from './storage.mjs';
import { CliError } from './errors.mjs';
export const targetKey = root => createHash('sha256').update(JSON.stringify([binding(root), preferences(root).mindmuxCli?.bindingRevision || null])).digest('hex');

export const explicitTargetKey = target => createHash('sha256').update(JSON.stringify(['explicit-cloud', target.server, target.brainId])).digest('hex');

export function assertBrainTarget(root, brain) {
  // An explicitly selected Cloud target does not follow project rebinding.
  // Its permissions are checked by Cloud, not by the local default binding.
  if (brain.explicit === true && brain.target?.kind === 'cloud' && brain.bindingKey === explicitTargetKey(brain.target)) return;
  if (JSON.stringify(brain.target) !== JSON.stringify(binding(root))
    || (brain.bindingKey !== undefined && brain.bindingKey !== targetKey(root))) {
    throw new CliError('BINDING_CHANGED', 'Brain binding changed after this connection was opened. This connection cannot be reused.', {
      next: 'Open a new connection to the explicitly selected Brain; never reuse a stale connection.',
    });
  }
}
