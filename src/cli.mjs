import { OPTIONS, schema, validateBrainArguments } from './command-schema.mjs';
import { CliError, usageError, errorResult } from './errors.mjs';
import { automation, setAutomation } from './automation.mjs';
import { VERSION } from './version.mjs';
import { parseArgs } from 'node:util';
import { resolve, join, basename } from 'node:path';
import { existsSync, rmSync, realpathSync } from 'node:fs';
import { binding, projectRoot, preferences, mergePreferences, ignoreRuntime, readJson, writeJson, homeDir } from './storage.mjs';
import { localCommand, withBrain, prepareRootBody } from './brain.mjs';
import { withCloud, withAuthLock, login, credentialPath } from './cloud.mjs';
import { connectProject } from './integrations.mjs';
import { runHook } from './hooks.mjs';
import { hookProjectMatches } from './hook-scope.mjs';
import { MODERN_AGENTS } from './modern-hosts.mjs';
import { recall } from './recall.mjs';
import { selectBrain, cloudEndpoint } from './brain-target.mjs';
import { contentHash } from './write-recovery.mjs';
import { reviewedWrite, finishReview, recoverReviewedWrite } from './review.mjs';

const HELP = `mmx — project Brain operations and agent integrations (v${VERSION})

Setup:
  mmx schema [COMMAND...]                  inspect command metadata as JSON (offline)
  mmx pause | resume                       manually pause/resume automatic memory in this project
  mmx --skill                              print the self-contained Agent Skill (Markdown; read-only)
  mmx skill guide [TOPIC]                 recall, write, review, recovery, setup or uninstall
  mmx skill disable --agent NAME           disable automatic registration without removing files
  mmx skill status [--json]               inspect user and project discovery files
  mmx skill install|update|uninstall --agent NAME [--scope user|project]
    Skill agents: codex, opencode, antigravity, cursor (shared), claude-code
  mmx setup --agent NAME                  install integrations and user Skill by default
  mmx setup --no-skill --agent NAME       disable automatic registration, keep existing files
  mmx setup --with-skill --agent NAME     explicitly re-enable user Skill registration
  mmx setup [--agent NAME[,NAME]]           login, choose Brain, install agent integration
    Setup agents: claude-code, codex, opencode (2.x), antigravity
  mmx setup --local --agent codex --yes     local Brain without Cloud login
  mmx setup --json                         return detailed setup results as JSON
  mmx setup -agent                        resumable Agent setup (alias: --non-interactive --json)
  mmx setup -agent --agent codex,opencode   multiple hosts, only if explicitly requested
  mmx login --non-interactive --json       start/reuse background browser authorization
  mmx login --status check --non-interactive --json  inspect background authorization
  mmx update [--check] [--yes] [--json]     upgrade and refresh all recorded managed projects
  mmx update --help                        show upgrade, Agent and manual recovery instructions
  mmx status [--online] [--json]            show configuration and observed activity
  mmx switch [--brain-id ID | --local]      choose another Brain; keep login and data
  mmx uninstall [--dry-run] [--keep-cli]    remove recorded connections, then uninstall; keep Brain/login
  mmx clean [--keep-login] [--yes]           reset local setup and data; keep Cloud data
  mmx remove [--agent NAME]                 remove setup entries; keep data and login
  mmx init --local                          initialize/reuse a local Brain
  mmx login [--server URL] [--no-open]       OAuth PKCE browser login
  mmx logout [--server URL]                 remove this CLI's saved credentials
  mmx brain bind --brain-id ID [--server URL]
  mmx brain bind --local                    explicitly choose the local Brain
  mmx project create --workspace-id ID --name NAME --confirm
  mmx connect --agent cursor|claude-code|codex
  mmx disconnect --agent NAME               remove only owned integration entries
  mmx doctor [--online] [--json]            diagnose configuration and connectivity
  mmx doctor --support                     print a local, redacted support report
  mmx doctor --fix [--yes]                  review and apply managed configuration repair

Brain (JSON output; uses the project default unless --brain-id ID is supplied):
  Add --brain-id ID to any Brain operation for explicit Cloud access, without rebinding.
  Optional --server URL requires --brain-id. Cloud permissions apply; errors never fall back.
  mmx brain status | list | roots
  mmx brain read ID | read-root SLUG
  mmx brain index | reindex
  mmx brain search QUERY | recall QUERY
  cat decision.md | mmx brain create --id ID --title TITLE --category decision [--status draft] [--source TEXT]
  cat decision.md | mmx brain update ID --expected-version VERSION [--change-kind substantive] --summary WHY [--source TEXT]
  cat corrected.md | mmx brain update ID --expected-version VERSION --change-kind correction
    Cloud corrections replace content without a Timeline entry. Local updates require a summary.
  mmx brain append ID --kind evidence --summary TEXT [--source TEXT]
  mmx brain archive ID
  mmx brain recover OPERATION_ID [--review-token TOKEN]  inspect a write without replaying it
  mmx brain review --review-token TOKEN --outcome saved|no-changes|already-covered|deferred|delegated --reason TEXT [--id ID]
    Codex hooks supply the token. Pass it to Brain mutations with --review-token TOKEN.
  cat root.md | mmx brain update-root SLUG --expected-version VERSION
    New local/cloud root: --expected-version new. Existing roots require their current version.
    Root body starts with # Title (1–200 characters), followed by meaningful content.

Cloud discovery and low-level access:
  mmx mcp serve                             stdio MCP sharing CLI authentication
  mmx workspace list | project list | brain discover
  mmx mcp tools
  mmx mcp call TOOL --args '{"key":"value"}'
    Low-level calls use your credentials and explicit arguments; they do not choose a Brain.

Run mmx without arguments in a terminal for the interactive menu.
All commands accept --project PATH. No automatic cloud-to-local fallback.
Cursor: startup context + prompt retrieval delivered at first tool call.
Claude Code: startup + prompt context. Codex: pre-answer review with verified write receipts.
Stop records memory status without blocking answers or forcing another turn.
`;

const UPDATE_HELP = `mmx update — upgrade MindMux CLI and refresh managed integrations

Run from a connected project, or pass --project PATH:
  mmx update                         check, confirm and upgrade with the owning npm/pnpm/mise installer
  mmx update --check                  check only; never install or change project files
  mmx update --check --json           machine-readable release check for agents
  mmx update --no-skill               disable automatic user Skill registration for refreshed hosts
  mmx update --yes --json             upgrade without a terminal prompt; inspect warnings and refresh results
  mmx update --refresh-integrations   refresh offline using this CLI; do not install or check a release
  mmx update --all-projects           explicit alias for the default recorded-project refresh scope
  mmx update --manager npm|pnpm|mise   select an installer only if it owns this installation

Updates register user Skills for successfully refreshed hosts unless disabled.
Updates provision an independent Node/CLI runtime and refresh Hook commands and MCP launchers, and remove legacy MindMux instruction blocks in the current
and recorded managed projects, even when this CLI is already current. Unrecorded
projects need the refresh command from their own directory. Partial failures are
reported per project; package installation alone does not prove integrations work.
Login, Brain bindings and Brain data are preserved. No setup or clean is needed.
Migrated hooks keep working after external npm/pnpm/mise upgrades using the last provisioned runtime.
A refresh is optional for continued operation after migration; use it to synchronize
new integration code. Legacy launchers need this one-time migration.

First migration from legacy releases (use the new runtime-capable release):
  npx --yes --package=@mindmux/cli@latest mmx update --refresh-integrations --json
Confirm runtimeReady is true and warnings are empty BEFORE replacing the old global package.
An isolated migration failure leaves the original package available. See docs/runtime.md.

Subsequent manual upgrades (use the original installer):
  npm install -g @mindmux/cli@latest
  # Or: pnpm add -g @mindmux/cli@latest
  # Optional: load newer integration code; the previous runtime keeps working.
  mmx update --refresh-integrations

Globally managed mise installations use mise's eligible release and policies; project
version requests are never changed. Source or unverified installations receive manual
upgrade guidance, but owned integrations are still refreshed using this running CLI.
External npm/pnpm/mise upgrades do not require mmx update to keep migrated hooks working.
For stale hook/MCP paths, prefer mmx update (agents: --yes --json), even when current.
Use mmx update --refresh-integrations for offline recovery or synchronization.
If legacy hooks already fail, invoke a runnable new CLI. Preserved
installation records permit path-only repairs, including manually edited version paths.
Do not install a second global copy or delete ownership records to bypass a conflict.
Do not use sudo automatically or replace a source checkout with a registry package.

After upgrading, restart affected agents/MCP services and review any changed hook
trust prompts. Run mmx --version and mmx doctor --online in the intended project.
Agents: inspect warnings and each project's refresh result before reporting success;
configuration checks do not prove that a running agent loaded or executed its hooks.
`;

async function stdin(limit = 1024 * 1024) {
  if (process.stdin.isTTY) throw usageError('Pipe content through stdin.');
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (Buffer.byteLength(value) > limit) throw usageError('stdin exceeds 1 MiB.');
  }
  return value;
}

// Only the one-shot hook command owns process termination. A cancelled HTTPS
// handshake can keep Node alive even after the MCP client has closed.
async function hookCommand(root, agent, event) {
  const remaining = ms => Math.max(0, ms - process.uptime() * 1000);
  let fallback = () => ({});
  let watchdog;
  const deadline = new Promise(resolve => {
    watchdog = setTimeout(() => resolve(fallback()), remaining(8000));
  });
  const work = async () => {
    let input;
    try { input = JSON.parse((await stdin()) || '{}'); }
    catch { return {}; }
    if (agent === 'opencode' && event === 'scope') return { matches: hookProjectMatches(root, input) };
    return runHook(root, agent, event, input, handler => { fallback = handler; });
  };

  // One writer for either outcome. Leave a second for pipe backpressure
  // and another for host overhead before Codex's 10-second deadline.
  const result = await Promise.race([work(), deadline]).finally(() => clearTimeout(watchdog));
  setTimeout(() => process.exit(0), remaining(9000));
  process.stdout.once('error', () => process.exit(0));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n', () => process.exit(0));
}

const output = value => console.log(JSON.stringify(value, null, 2));
const need = (value, name) => { if (typeof value !== 'string' || !value.trim()) throw usageError(`${name} is required.`); return value; };
const body = async () => need((await stdin()).trim(), 'Nonempty stdin');
function cloudVersion(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw usageError('--expected-version must be a positive integer for Cloud updates.');
  return Number(value);
}

export async function main(argv = process.argv.slice(2)) {
  const options = OPTIONS;
  // -agent is an exact single-dash alias, distinct from --agent NAME.
  // Do not rewrite option values or positional content after --.
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { args.push(...argv.slice(i)); break; }
    args.push(arg === '-agent' ? '--non-interactive' : arg);
    if (arg.startsWith('--') && options[arg.slice(2)]?.type === 'string' && i + 1 < argv.length) args.push(argv[++i]);
  }
  const { values: flags, positionals: pos } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (flags.skill) {
    if (pos.length || Object.keys(flags).some(key => !['skill', 'project'].includes(key))) throw usageError('Run mmx --skill by itself (optional --project PATH). Output is Markdown, not JSON.');
    const { readSkill } = await import('./skill.mjs');
    process.stdout.write(readSkill());
    return;
  }
  if (flags.scope !== undefined && pos[0] !== 'skill') throw usageError('--scope is for mmx skill commands.');
  if (flags['no-skill'] && (flags['with-skill'] || !['setup', 'update'].includes(pos[0]) || flags.check))
    throw usageError('--no-skill requires setup or update and excludes --with-skill and --check.');
  if (flags['with-skill'] && pos[0] !== 'setup') throw usageError('--with-skill is for mmx setup.');
  if (pos[0] === 'skill' && pos[1] === 'guide' && !flags.help) {
    if (pos.length > 3 || Object.keys(flags).some(key => key !== 'project')) throw usageError('Run mmx skill guide [TOPIC] for Markdown.');
    const { readGuide } = await import('./skill.mjs');
    process.stdout.write(readGuide(pos[2]));
    return;
  }
  if (flags['non-interactive']) flags.json = true;
  if (pos[0] === 'schema' && !flags.help) {
    if (Object.keys(flags).some(key => !['json', 'project', 'non-interactive'].includes(key))) throw usageError('Run mmx schema [COMMAND...] [--json].');
    output(schema(pos.slice(1))); return;
  }
  if (flags.version) { console.log(VERSION); return; }
  if ((flags.help && pos[0] === 'uninstall') || (pos[0] === 'help' && pos[1] === 'uninstall')) {
    console.log(`mmx uninstall — remove integrations before removing the CLI

  mmx uninstall                       preview scope, confirm, clean recorded projects, uninstall npm/pnpm package
  mmx uninstall --dry-run --json        inspect scope without changing files
  mmx uninstall --keep-cli              remove integrations, retain the executable
  mmx uninstall --yes --json            confirm without a terminal prompt
  mmx uninstall --manager npm|pnpm      select a manager only if it owns this installation

Brain data, bindings, login, runtime receipts and backups are retained. Cloud data is kept.
For optional data/login deletion, use the separate documented cleanup steps.
Each worktree needs cleanup. --keep-cli still covers all recorded projects;
use mmx remove for setup-managed connections in only the intended project.
Project discovery covers this project and setup projects recorded in this CLI home.
Full uninstall includes standalone user and project Skills in this home. --keep-cli keeps Skills.
Run --keep-cli in unrecorded connect-only projects first. Stop active agents.
Conflicts block package removal. Migrated independent MCP entries are restored.
Other installers need manual package removal after cleanup. A manual/blocked/package-failed
result exits unsuccessfully; completed project cleanup can remain. Preview/cancelled does
not mean uninstalled. Only uninstalled with packageRemoved=true confirms package removal.
--yes confirms without a prompt; --json prints structured results. --manager cannot be
combined with --keep-cli. Restart agents afterwards and check for other CLI copies.
For optional local data/login deletion and manual recovery, see docs/uninstall.md.`); return;
  }
  if ((flags.help && pos[0] === 'update') || (pos[0] === 'help' && pos[1] === 'update')) { console.log(UPDATE_HELP); return; }
  if (flags.help || pos[0] === 'help' || (!pos.length && (!process.stdin.isTTY || !process.stderr.isTTY || flags.json || flags.yes))) { console.log(HELP); return; }
  const callerCwd = process.cwd();
  let root;
  try { root = realpathSync(flags.project ? resolve(flags.project) : projectRoot()); process.chdir(root); }
  catch (cause) { throw new CliError('PROJECT_UNAVAILABLE', 'Project directory is unavailable.', { next: 'Use --project with an existing project directory.', cause }); }
  if (!pos.length) {
    const { runMenu } = await import('./menu.mjs');
    await runMenu(root, { run: async args => {
      process.exitCode = 0;
      return main(['--project', root, ...args]);
    } });
    return;
  }
  const [command, action, ...rest] = pos;
  if (command !== 'uninstall' && (flags['dry-run'] || flags['keep-cli'])) throw usageError('--dry-run and --keep-cli are supported only by mmx uninstall.');
  for (const key of ['title', 'summary', 'source']) {
    if (flags[key] && /[\r\n\0]/.test(flags[key])) throw usageError(`--${key} must be a single line without NUL characters.`);
  }
  if (command === 'uninstall') {
    if (action || rest.length) throw usageError('Run mmx uninstall --help for usage.');
    const { uninstall, formatUninstall } = await import('./uninstall.mjs');
    const result = await uninstall(root, flags);
    if (flags.json) output(result); else console.log(formatUninstall(result));
    if (['blocked', 'manual', 'package-failed'].includes(result.status)) process.exitCode = 1;
    return result;
  }
  if (command === 'skill') {
    if (rest.length) throw usageError('Unexpected Skill argument.');
    const { manageSkill } = await import('./skill-install.mjs');
    const result = manageSkill(root, action, flags);
    if (flags.json) output(result);
    else for (const item of result.skills || [result]) console.log([item.agents?.join(',') || item.agent, item.scope, item.state, item.preferences && JSON.stringify(item.preferences), item.path, item.error].filter(Boolean).join('  '));
    return;
  }
  if (command === 'update') {
    if (action || rest.length) throw usageError('Run mmx update [--check] [--yes] [--json] [--manager npm|pnpm|mise].');
    if (flags['refresh-integrations']) {
      if (flags.check || flags.manager) throw usageError('Integration refresh cannot be combined with update selection flags.');
      // Older updaters call this entry without --all-projects after installing a release.
      // Default to the full recorded scope so their first upgrade also repairs other projects.
      const result = await (await import('./update-projects.mjs')).refreshUpdateProjects(root, { allProjects: true, noSkill: flags['no-skill'] });
      if (flags.json) output(result);
      else {
        const { formatRefresh } = await import('./update.mjs');
        console.log(formatRefresh({ refresh: result }).trimStart());
        for (const warning of result.warnings || []) console.error(`Warning: ${warning}`);
        if (result.restartRequired) console.log('\nRestart agents/MCP services using this CLI home.');
      }
      if (result.warnings?.length) process.exitCode = 1;
      return;
    }
    const { update, formatUpdate } = await import('./update.mjs');
    const result = await update(root, flags);
    if (flags.json) output(result); else console.log(formatUpdate(result));
    if (result.status === 'manual') process.exitCode = 1;
    return result;
  }
  if (command === 'pause' || command === 'resume') {
    if (action || rest.length || Object.keys(flags).some(key => !['project', 'json'].includes(key))) throw usageError('Run mmx pause or mmx resume manually in the intended project.');
    const state = setAutomation(root, command === 'pause');
    const note = state.paused
      ? 'Automatic memory is paused for this project. Explicit Brain commands still work. Run mmx resume to restore automatic hooks. Already delivered context and dispatched operations cannot be recalled.'
      : 'Automatic memory is enabled for future hook events. Skipped tasks will not be replayed.';
    if (flags.json) output({ ...state, note }); else console.log(note);
    return;
  }
  const selectedServer = () => cloudEndpoint(root, flags.server);
  if (command === 'clean') {
    const { clean } = await import('./clean.mjs');
    const result = await clean(root, flags);
    if (flags.json) output(result);
    else if (result.cancelled) console.log('Cleanup cancelled.');
    else console.log(`\n✓ Local MindMux setup has been reset.${result.signedOut ? ' You are signed out of the CLI.' : ''}\nCloud Projects and Brains are kept.\n\nRun mmx setup to start again.`);
    return;
  }
  if (command === 'setup' || command === 'remove' || command === 'switch') {
    const { setup, removeSetup, switchBrain } = await import('./setup.mjs');
    const result = await (command === 'switch' ? switchBrain(root, flags) : command === 'setup' ? setup(root, flags) : removeSetup(root, flags));
    if (!flags.json) for (const item of result.skillResults || []) console.log('Skill ' + item.agent + ' — ' + (item.reason || item.action));
    if (result.skillErrors?.length) {
      process.exitCode = 1;
      if (!flags.json) for (const message of result.skillErrors) console.error(message);
    }
    if (result.status === 'error') {
      Object.assign(result, { ...errorResult(new Error(result.error)), ...result });
      process.exitCode = 1;
    }
    if (flags.json) output(result);
    else if (command === 'remove') console.log(result.removed.length ? `Removed connections for ${result.removed.join(', ')}. Brain data, binding and login are kept.` : result.note);
    else {
      const agents = result.agents.map(agent => ({ 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity CLI' })[agent] || agent).join(' and ');
      const project = result.binding.kind === 'cloud' ? result.binding.name : basename(result.project);
      const codexNote = result.agents.includes('codex') ? '\nIn Codex, trust this project and review the new or changed hooks with /hooks.' : '';
      const readiness = result.skillErrors?.length ? 'Project configured. Skill installation incomplete. Run mmx skill status --json.' : '✓ MindMux is ready.';
      console.log(`\n${readiness}\n\nProject: ${project}\nConfigured for: ${agents}\n\nRestart ${agents} in this project and approve any trust prompts to get started.${codexNote}`);
    }
    return;
  }
  if (command === 'mcp' && action === 'serve') {
    const host = MODERN_AGENTS.includes(process.env.MINDMUX_PROJECT_HOST) ? process.env.MINDMUX_PROJECT_HOST : undefined;
    if (host && !hookProjectMatches(root, { cwd: callerCwd })) {
      throw new Error('MindMux MCP launcher belongs to another project. Run mmx setup from this project to bind its own Brain.');
    }
    const { serveMcp } = await import('./mcp-server.mjs');
    await serveMcp(root, { pinned: Boolean(flags.project), server: flags.server }); return;
  }
  if (command === 'hook') return hookCommand(root, flags.agent, action);
  if (command === 'login') {
    const server = selectedServer();
    if (flags['non-interactive']) {
      const { startLoginSession, loginSession, publicLoginState } = await import('./login-session.mjs');
      output(publicLoginState(flags.status === 'check' ? loginSession(server) : await startLoginSession(server, { retry: true })));
      return;
    }
    await login(server, { open: !flags['no-open'], onAuthorized: () => writeJson(join(homeDir(), 'config.json'), { server }) });
    if (flags.json) output({ signedIn: true, server });
    return;
  }
  if (command === 'logout') {
    const { pendingLogin } = await import('./login-session.mjs');
    if (pendingLogin()) throw new Error('Browser authorization is pending. Complete it or wait for it to expire before signing out.');
    const server = selectedServer();
    await withAuthLock(server, async () => {
      if (pendingLogin()) throw new Error('Browser authorization is pending. Complete it or wait for it to expire before signing out.');
      rmSync(credentialPath(server), { force: true });
    });
    output({ signedOut: true, note: 'Removed this CLI’s local credentials. This does not revoke other clients or server grants.' }); return;
  }
  if (command === 'init') {
    if (!flags.local) throw usageError('Choose --local explicitly, or run brain bind --brain-id <id> for Cloud.');
    localCommand(root, ['init', '--no-wire']);
    mergePreferences(root, { cloudBrain: { ...preferences(root).cloudBrain, enabled: false } });
    ignoreRuntime(root);
    output({ initialized: true, binding: binding(root), next: 'mmx connect --agent cursor' }); return;
  }
  if (command === 'connect' || command === 'disconnect') {
    output(await connectProject(root, need(flags.agent, '--agent'), { remove: command === 'disconnect' })); return;
  }
  if (command === 'status') {
    const { status, formatStatus } = await import('./status.mjs');
    const report = await status(root, flags);
    if (flags.json) output(report); else console.log(formatStatus(report));
    if (report.live?.accessible === false || report.mcpProbe?.connected === false) process.exitCode = 1;
    return;
  }
  if (command === 'doctor') {
    if (flags.support) {
      if (flags.online || flags.fix || flags.yes) throw usageError('--support is local and read-only; do not combine it with --online, --fix or --yes.');
      const { supportReport } = await import('./support-report.mjs');
      output(supportReport(root)); return;
    }
    const { doctor, formatDoctor } = await import('./doctor.mjs');
    const report = await doctor(root, flags);
    if (flags.json) output(report);
    else {
      console.log(formatDoctor(report));
      if (report.repairResult) {
        const result = report.repairResult;
        console.log(result.applied ? '\n✓ Managed configuration repaired. Restart the configured agents.'
          : result.cancelled ? '\nRepair cancelled. No changes were made.'
          : `\n${result.error || result.reason}`);
      }
    }
    if (!report.healthy) process.exitCode = 1;
    return;
  }
  if ((command === 'workspace' && action === 'list') || (command === 'project' && action === 'list') || (command === 'brain' && action === 'discover')) {
    const tool = command === 'workspace' ? 'list_workspaces' : command === 'project' ? 'list_projects' : 'list_brains';
    output(await withCloud(selectedServer(), call => call(tool, flags['workspace-id'] ? { workspaceId: flags['workspace-id'] } : {}))); return;
  }
  if (command === 'project' && action === 'create') {
    const workspaceId = need(flags['workspace-id'], '--workspace-id'), name = need(flags.name, '--name');
    if (!flags.confirm) throw usageError('New projects are visible to all Workspace members. Pass --confirm after selecting this Workspace and Project name.');
    output(await withCloud(selectedServer(), call => call('create_project', { workspaceId, name, description: flags.description || '' }))); return;
  }
  if (command === 'mcp') {
    if (action === 'call') {
      let args;
      try { args = JSON.parse(flags.args || '{}'); } catch { throw usageError('--args must be valid JSON.'); }
      if (!args || Array.isArray(args) || typeof args !== 'object') throw usageError('--args must be a JSON object.');
      output(await withCloud(selectedServer(), call => call(need(rest[0], 'tool name'), args))); return;
    }
    if (action === 'tools') {
      const { listCloudTools } = await import('./cloud.mjs');
      output(await listCloudTools(selectedServer())); return;
    }
  }
  if (command === 'brain' && action === 'bind') {
    if (flags.local && flags['brain-id']) throw usageError('Choose --local or --brain-id, not both.');
    const prefs = preferences(root);
    if (flags.local) {
      localCommand(root, ['brain-dir']);
      mergePreferences(root, { cloudBrain: { ...prefs.cloudBrain, enabled: false } });
    } else {
      const brainId = need(flags['brain-id'], '--brain-id'), server = selectedServer();
      const result = await withCloud(server, call => call('resolve_brain', { brainId }));
      if (result.status !== 'resolved') throw new Error('Cloud Brain unavailable; binding was not changed.');
      mergePreferences(root, { cloudBrain: { enabled: true, brainId, name: result.brain?.name || brainId }, mindmuxCli: { ...prefs.mindmuxCli, server } });
    }
    ignoreRuntime(root); output(binding(root)); return;
  }
  const selection = command === 'brain' ? selectBrain(root, { brainId: flags['brain-id'], server: flags.server }) : undefined;
  if (command === 'brain' && process.env.MINDMUX_MCP_BINDING_KEY && selection.bindingKey !== process.env.MINDMUX_MCP_BINDING_KEY) {
    throw new CliError('BINDING_CHANGED', 'Brain selection changed after this MCP request started. Open a new connection.');
  }
  const mcpBinding = selection;
  if (command === 'brain' && action === 'status') {
    validateBrainArguments(action, rest, flags);
    output({ ...(mcpBinding?.target || binding(root)), automation: automation(root) }); return;
  }
  if (command === 'brain' && action === 'review') {
    validateBrainArguments(action, rest, flags);
    output(await finishReview(root, { token: flags['review-token'], outcome: flags.outcome, reason: flags.reason, id: flags.id }, mcpBinding)); return;
  }
  if (command === 'brain') {
    // Validate before opening a connection or waiting on stdin.
    validateBrainArguments(action, rest, flags);
    let content, expectedBinding = mcpBinding;
    if (['create', 'update', 'update-root'].includes(action)) content = await body();
    if (action === 'update-root') {
      const prepared = await prepareRootBody(root, rest[0], content, expectedBinding);
      content = prepared.body;
      expectedBinding = prepared.binding;
    }
    const result = await withBrain(root, async brain => {
      const mutate = (resource, run, intent = {}) => reviewedWrite(root, flags['review-token'], brain, resource, run, { operation: action, ...intent });
      switch (action) {
        case 'recover': return recoverReviewedWrite(root, flags['review-token'], brain, rest[0]);
        case 'index': return brain.index();
        case 'reindex': return brain.reindex();
        case 'list': return { pages: (await brain.list()).map(({ raw, compiledTruth, ...page }) => page) };
        case 'roots': return { rootPages: await brain.roots() };
        case 'read': return brain.read(need(rest[0], 'page id'));
        case 'read-root': return brain.readRoot(need(rest[0], 'root slug'));
        case 'search': return { pages: await brain.search(need(rest.join(' '), 'query')) };
        case 'recall': return recall(brain, rest.join(' '));
        case 'create': {
          const id = need(flags.id, '--id'), title = need(flags.title, '--title'), category = need(flags.category, '--category');
          return mutate({ kind: 'page', id }, () => brain.create({ id, title, category, status: flags.status || 'active', compiledTruth: content, creationSummary: flags.source || 'Captured through MindMux CLI' }), { bodyHash: contentHash(content), title, category, status: flags.status || 'active' });
        }
        case 'update': {
          const expected = need(flags['expected-version'], '--expected-version');
          const changeKind = flags['change-kind'] ?? 'substantive';
          if (changeKind === 'correction' && brain.target.kind !== 'cloud') throw usageError('Timeline-free correction is supported only for Cloud Brain. Local brain.md updates require --change-kind substantive and --summary.');
          const timeline = changeKind === 'substantive'
            ? { timelineEntry: { kind: 'decision', summary: need(flags.summary, '--summary'), source: flags.source || 'MindMux CLI' } }
            : {};
          return mutate({ kind: 'page', id: need(rest[0], 'page id') }, () => brain.update({ id: rest[0], compiledTruth: content,
            expectedVersion: brain.target.kind === 'cloud' ? cloudVersion(expected) : expected, changeKind, ...timeline }), { bodyHash: contentHash(content) });
        }
        case 'append': {
          const kind = flags.kind || 'evidence';
          return mutate({ kind: 'page', id: need(rest[0], 'page id') }, () => brain.append({ id: rest[0], entry: { kind, summary: need(flags.summary, '--summary'), source: flags.source || 'MindMux CLI' } }));
        }
        case 'archive': return mutate({ kind: 'page', id: need(rest[0], 'page id') }, () => brain.archive(rest[0]), { status: 'archived' });
        case 'update-root': {
          const expected = need(flags['expected-version'], '--expected-version');
          return mutate({ kind: 'root', id: need(rest[0], 'root slug') }, () => brain.updateRoot({ slug: rest[0], body: content,
            expectedVersion: brain.target.kind === 'cloud' && expected !== 'new' ? cloudVersion(expected) : expected }), { bodyHash: contentHash(content) });
        }
      }
    }, expectedBinding);
    output(result); return;
  }
  throw usageError('Unknown command. Run mmx schema or mmx help.');
}
