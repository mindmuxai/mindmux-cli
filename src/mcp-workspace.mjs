import { realpathSync, statSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { homeDir, binding } from './storage.mjs';
import { targetKey, assertBrainTarget } from './target-key.mjs';
import { hookProjectMatches } from './hook-scope.mjs';
import { CliError } from './errors.mjs';

const workspaceError = (code, message) => new CliError(code, message, {
  next: 'Use a project-scoped MCP connection with mmx --project PATH mcp serve, or explicitly specify brainId for Cloud access. Do not guess a default Brain.',
});

// Resolve per request, never by changing the server process cwd. A notification
// invalidates an in-flight lookup; an already-dispatched write keeps its target.
export function workspaceRouter(server, startupRoot, { pinned = true } = {}) {
  let generation = 0;
  const snapshots = new Map();
  if (pinned) snapshots.set(startupRoot, { target: binding(startupRoot), bindingKey: targetKey(startupRoot) });
  const changed = () => { generation++; };
  async function workspace(explicit = false) {
    const epoch = generation;
    const check = () => { if (generation !== epoch) throw workspaceError('WORKSPACE_CHANGED', 'Client workspaces changed while preparing this request. Retry with the intended target.'); };
    const supported = server.getClientCapabilities()?.roots;
    let roots;
    if (supported) {
      try {
        const result = await server.listRoots({}, { timeout: 5000 });
        check();
        roots = [...new Set(result.roots.map(item => {
          const uri = new URL(item.uri);
          if (uri.protocol !== 'file:' || uri.search || uri.hash) throw new Error('Expected a file URI.');
          const root = realpathSync(fileURLToPath(uri));
          if (!statSync(root).isDirectory()) throw new Error('Expected a workspace directory.');
          return root;
        }))];
      } catch (error) {
        if (!explicit) throw workspaceError('WORKSPACE_UNAVAILABLE', `Client workspace roots could not be confirmed: ${error.message}`);
      }
    }
    check();
    let root;
    if (pinned && (explicit || !supported || roots?.some(path => hookProjectMatches(startupRoot, { cwd: path })))) root = startupRoot;
    else if (!pinned && roots?.length === 1) root = roots[0];
    else if (!explicit) throw workspaceError(roots?.length > 1 ? 'WORKSPACE_AMBIGUOUS' : 'WORKSPACE_REQUIRED',
      pinned ? 'This MCP default belongs to another project than the client workspace.' : 'No unique client workspace is available. The MCP process startup directory is not a project selection.');
    if (!root) {
      // Explicit Cloud access needs no project binding. Keep recovery metadata
      // in CLI home rather than polluting the unrelated startup repository.
      root = join(homeDir(), 'mcp-global');
      mkdirSync(root, { recursive: true, mode: 0o700 });
      root = realpathSync(root);
    }
    let selection;
    if (!explicit) {
      if (!snapshots.has(root)) snapshots.set(root, { target: binding(root), bindingKey: targetKey(root) });
      selection = snapshots.get(root);
      assertBrainTarget(root, selection);
    }
    return { root, selection, check };
  }
  return { workspace, changed };
}
