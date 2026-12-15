import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { usageError } from './errors.mjs';

// These hosts discover the same cross-tool directory. Keep one file set
// and a list of requests so removing one registration preserves the others.
export const sharedAgents = ['codex', 'opencode', 'antigravity', 'cursor'];
export const skillAgents = [...sharedAgents, 'claude-code'];
export const skillLocations = ['codex', 'claude-code'];
export const skillScopes = ['user', 'project'];

export function skillTarget(root, agent, scope) {
  if (!skillAgents.includes(agent) || !skillScopes.includes(scope))
    throw usageError('Choose a supported Skill agent and --scope user or project.');
  const project = scope === 'project' ? root : undefined;
  if (scope === 'project' && (!project || !isAbsolute(project))) throw usageError('A project Skill requires an absolute project path.');
  const base = project || homedir();
  const custom = !project && agent === 'claude-code' && process.env.CLAUDE_CONFIG_DIR;
  if (custom && !isAbsolute(custom)) throw usageError('CLAUDE_CONFIG_DIR must be absolute.');
  const config = custom ? resolve(custom) : join(base, agent === 'claude-code' ? '.claude' : '.agents');
  // Darwin exposes the standard temp and config roots through /private.
  const canonical = process.platform === 'darwin' ? config.replace(/^\/(var|tmp|etc)(?=\/|$)/, '/private/$1') : config;
  return { agent, scope, project, path: join(canonical, 'skills', 'mindmux-cli') };
}
