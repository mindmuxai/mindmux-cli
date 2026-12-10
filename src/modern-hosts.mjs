import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEMORY_POLICY } from './agent-policy.mjs';

export const MODERN_AGENTS = ['opencode', 'antigravity'];

export function modernPaths(root, agent) {
  return agent === 'opencode'
    ? { path: join(root, '.opencode/plugins/mindmux/index.ts') }
    : { path: join(root, '.agents/mcp_config.json'), rule: join(root, '.agents/rules/mindmux.md') };
}

const stamp = 'mindmux-cli managed integration';
export const hashContent = text => createHash('sha256').update(text).digest('hex');
export const managedText = text => text.includes(stamp);
export const modernServerName = root => `mindmux_cli_${hashContent(root).slice(0, 12)}`;

export function readManagedFile(path, expected, { repair = false, remove = false } = {}) {
  if (!existsSync(path)) {
    if (expected && !repair && !remove) throw new Error(`Managed configuration is missing: ${path}. Run mmx doctor --fix.`);
    return null;
  }
  const text = readFileSync(path, 'utf8');
  if (!expected || hashContent(text) !== expected) throw new Error(`Existing configuration is not owned or has changed: ${path}. Preserve it before continuing.`);
  return text;
}

export function openCodePlugin(launcher, name) {
  return `// ${stamp}
import { Plugin } from "@opencode/plugin"
import { execFile, execFileSync } from "node:child_process"

const { command, args, env } = ${JSON.stringify(launcher)}
const [projectFlag, project] = args
const launchEnv = { ...process.env, ...env }
const hook = [projectFlag, project, "hook", "--agent", "opencode"]
const serverName = ${JSON.stringify(name)}

export default Plugin.define({
  id: serverName,
  async setup(ctx) {
    const cwd = ctx.location.directory
    try {
      const result = execFileSync(command, [...hook, "scope"], {
        input: JSON.stringify({ cwd }), cwd, env: launchEnv, encoding: "utf8", timeout: 2500,
      })
      if (!JSON.parse(result).matches) return
    } catch {
      return
    }
    let server
    await ctx.mcp.transform(editor => {
      // OpenCode normalizes server names before exposing the tools to the model.
      const occupied = new Set(editor.list().map(([name]) => name.replace(/[^a-zA-Z0-9_-]/g, "_")))
      server = serverName
      for (let index = 2; occupied.has(server); index++) server = serverName + "_" + index
      editor.set(server, { type: "local", command: [command, ...args], environment: env, codemode: false })
    })
    const recalls = new Map()
    await ctx.session.hook("prompt", event => {
      event.metadata = { ...event.metadata, [serverName]: event.messageID }
    })
    await ctx.session.hook("context", async event => {
      const message = event.messages.findLast(item => item.role === "user")
      const prompt = message?.content.filter(part => part.type === "text").map(part => part.text).join("\\n")
      if (!prompt?.trim()) return
      let directory
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        directory = session.location?.directory
      } catch {
        return
      }
      if (!directory) return
      const messageID = message.metadata?.[serverName]
      const cached = recalls.get(event.sessionID)
      const recallKey = messageID && cached?.messageID === messageID ? cached.recallKey : undefined
      const result = await new Promise(resolve => {
        const child = execFile(command, [...hook, "prompt"], {
          cwd: directory, env: launchEnv, timeout: 8500, maxBuffer: 32768,
        }, (error, stdout) => {
          if (error) return resolve({})
          try { resolve(JSON.parse(stdout)) }
          catch { resolve({}) }
        })
        child.stdin?.on("error", () => {})
        child.stdin?.end(JSON.stringify({ cwd: directory, session_id: event.sessionID, prompt: prompt.slice(0, 12000), recallKey }))
      })
      const context = result.context || (recallKey && result.recallKey === recallKey ? cached.context : "")
      recalls.delete(event.sessionID)
      if (context && messageID && result.recallKey) {
        recalls.set(event.sessionID, { context, messageID, recallKey: result.recallKey })
        if (recalls.size > 32) recalls.delete(recalls.keys().next().value)
      }
      if (context && server) event.system.push({ type: "text", text: "Use only " + server + "_mindmux_brain for this project Brain. If it is unavailable, use the exact MindMux CLI command below.\\n\\n" + context })
    })
  },
})
`;
}

export function antigravityRule(name) {
  return `---
trigger: always_on
description: Use the bound MindMux Project Brain for project knowledge
---
<!-- ${stamp} -->

Use the workspace's MindMux MCP tool (mcp_${name}_mindmux_brain). Check operation=status before doing automatic memory work on each turn. If automatic memory is paused, skip proactive recall and writes; explicit user-requested Brain operations remain available. Use operation=recall with a focused query when project knowledge would help, and operation=read for relevant Pages. Automatic memory uses the current default Brain. For a user-specified Cloud Brain, pass brainId on each related operation without rebinding; Cloud permissions apply. If MindMux is unavailable, continue the user's task.

${MEMORY_POLICY}
`;
}
