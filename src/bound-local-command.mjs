import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brainBin, localBrainLibrary } from './brain.mjs';
import { binding } from './storage.mjs';
import { assertBrainTarget } from './target-key.mjs';
import { CliError } from './errors.mjs';

// Load the same instance that the brain.md executable will use. Its directory
// is captured at module initialization and cannot follow a subsequent rebind.
const root = process.cwd();
const expectedBinding = { target: binding(root), bindingKey: process.env.MINDMUX_LOCAL_BINDING_KEY };
assertBrainTarget(root, expectedBinding);
const { BRAIN_DIR } = await localBrainLibrary();
assertBrainTarget(root, expectedBinding);
if (expectedBinding.target.kind !== 'local' || resolve(BRAIN_DIR) !== expectedBinding.target.directory) {
  throw new CliError('BINDING_CHANGED', 'Local Brain directory changed before running the operation.');
}
process.argv[1] = brainBin;
await import(pathToFileURL(brainBin).href);
