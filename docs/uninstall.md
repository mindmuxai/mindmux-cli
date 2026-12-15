# Full uninstall

[Back to README](../README.md) · [Documentation](README.md)

**Remove project integrations before uninstalling the CLI.** Uninstalling the npm/pnpm package alone leaves hooks and MCP launchers pointing at a missing executable. Stop active agents and finish or cancel pending browser authorization and Brain writes before cleanup.

Full uninstall also removes all recorded user and project Skills in this CLI home, including standalone installs. `--keep-cli` preserves Skills. Use `mmx skill uninstall --agent NAME --scope user|project` for discovery-only removal.

## Unified uninstall (recommended)

Run this from a connected project:

```bash
mmx uninstall
```

The arrow-key confirmation shows the scope. The command removes owned hooks, rules, legacy instruction blocks and setup-managed MCP launchers from the current project and existing projects/worktrees identified from this CLI home's backups, then uninstalls the running global npm/pnpm package using its owning installer. Brain data, bindings, CLI login, runtime receipts, the shared integration runtime and recovery backups are retained. Migrated independent MCP entries are restored and may become active again.

```bash
mmx uninstall --dry-run --json  # Inspect all known projects without changing files.
mmx uninstall --keep-cli        # Remove integrations but keep the program installed.
mmx uninstall --yes --json      # Confirm without a terminal prompt; inspect the status.
mmx uninstall --manager npm     # Select npm only if it owns this installation.
```

Discovery is limited to this CLI home and the current project; it does not scan your disk. **Before the final uninstall, run `mmx uninstall --keep-cli` in any unrecorded connect-only projects or projects using another `MINDMUX_HOME`.** Stop active agents first. Setup and public connect/disconnect in this CLI respect uninstall's project locks; older clients or manual configuration edits may not. Missing historical directories are skipped; uninspectable projects, ownership conflicts or cleanup failures block package removal. Each project's configuration cleanup uses a backup and rollback; successful cleanup in other projects is retained if a later project fails.

`--dry-run` returns `preview` when checks pass, or `blocked` for inspection conflicts; neither changes files. Cancellation makes no changes. JSON results include per-project cleanup and package-removal status. `uninstalled` confirms the owning global package entry was removed; `integrations-removed` means `--keep-cli` was used. `blocked`, `manual` and `package-failed` exit unsuccessfully. A package-manager failure leaves completed integration cleanup intact; follow the reported instructions rather than rerunning setup.

For mise, source, project dependencies or an unrecognized/ambiguous owning manager, the command cleans integrations and returns `manual` with the package kept. Use the [original installer](#5-uninstall-the-executable-last) for the final removal. If npm and pnpm both resolve to the running global package, select its owner explicitly with `--manager`. It does not use `sudo`, delete a source checkout, remove other installed CLI copies or revoke Cloud authorization. Restart agents and follow the [verification checklist](#6-verify-the-uninstall). Optional data/login deletion remains a separate choice below.

## 1. Remove integrations in every project and worktree

For manual removal in a project connected with `mmx setup`, run:

```bash
cd /path/to/connected/project
mmx remove
```

Repeat in **every connected project and worktree**, including nested projects with their own setup. The manual `remove`, `disconnect` and `clean` commands act on the current project; they do not uninstall integrations across all recorded projects. The unified `mmx uninstall` command above handles recorded projects together. Configuration backups under the CLI home's `backups/` directory can help identify previous setup locations, but do not provide a complete inventory: connect-only installations may not have backups. Do not delete those backups yet.

Choose the cleanup scope deliberately:

| Command | Scope | What is retained |
| --- | --- | --- |
| `mmx remove` | All setup-managed agents in the current project; `--agent codex` limits it to one agent | Brain data, binding, CLI login, runtime state and unrelated configuration |
| `mmx disconnect --agent NAME` | Hooks, rules and legacy instruction blocks owned by the CLI for one agent | Brain data, binding, login and setup-managed MCP configuration |
| `mmx clean` | Current project's managed integrations, binding, runtime caches/receipts, local Brain data and configuration backups; shared update-check cache and, by default, all CLI login credentials/settings | Cloud data, unrelated configuration and other projects' backups |

For integrations installed only with `mmx connect`, disconnect each agent you connected:

```bash
# Run only for agents connected in this project.
mmx disconnect --agent claude-code
mmx disconnect --agent codex
mmx disconnect --agent cursor
```

`disconnect` alone does not remove the MCP launcher installed by setup; use `remove` for a setup installation. Neither command removes independently installed global brain.md integrations.

**Migration restores earlier configuration.** If setup replaced an existing remote MCP entry using `--migrate`, removal restores it and removes setup's project overrides for suppressed Codex servers. An older/global Cloud MCP may therefore become active again. If you want to remove that connection too, review and remove it separately using its original installer or the agent's MCP controls.

If cleanup reports modified MCP configuration, missing ownership records, unknown historical hooks or a malformed file, stop and use the [recovery instructions](#if-the-cli-is-already-gone-or-cleanup-reports-a-conflict). Do not delete `.mindmux/` or backups to bypass the error; they contain ownership and restoration records.

## 2. Verify hooks and MCP configuration

Inspect these files relative to **each project root**. Empty configuration files or hook arrays can remain after `remove`/`disconnect`; the important check is that CLI-owned entries are gone and unrelated configuration is intact.

| Agent | CLI-managed locations | What to check |
| --- | --- | --- |
| Claude Code | `.mcp.json`; `.claude/settings.local.json`; legacy `.claude/settings.json` | The CLI launcher under `mcpServers.mindmux` is removed or the previous MCP restored. No CLI-owned commands remain in `SessionStart`, `UserPromptSubmit` or `Stop`. |
| Codex | `.codex/config.toml`; `.codex/hooks.json` | The CLI launcher under `mcp_servers.mindmux_cli` is removed or the previous MCP restored. No CLI-owned `SessionStart`, `UserPromptSubmit`, `Stop` or `Interrupt` commands remain. |
| OpenCode 2.x | `.opencode/plugins/mindmux/index.ts` | The removed project plugin no longer registers the MindMux MCP or injects context. |
| Antigravity CLI | `.agents/mcp_config.json`; `.agents/rules/mindmux.md` | The MindMux MCP entry and managed rule are removed. Other MCP entries are preserved. |
| Cursor | `.cursor/hooks.json`; `.cursor/rules/mindmux.mdc` | No CLI-owned `sessionStart`, `beforeSubmitPrompt`, `preToolUse` or `stop` commands/rules remain. `connect` does not install a Cursor MCP server; remove separately installed MCP entries through Cursor. |

Older CLI releases also wrote blocks between `<!-- BEGIN mindmux-cli -->` and `<!-- END mindmux-cli -->` in `AGENTS.md` / `CLAUDE.md`; cleanup removes recognized owned blocks while preserving user instructions. Current Claude Code and Codex setup is hook-only.

Restart the agent after cleanup. In Codex, inspect `/hooks` for duplicate handlers from global or inline TOML configuration as well as project hooks. In Claude Code, inspect `/hooks` and the agent's MCP list for local/global duplicates. Check Cursor's hook/MCP settings as applicable. Project cleanup does not edit global agent configuration, independently installed skills or unrelated integrations. Leave shared Codex hook-enabling settings intact if other tools use hooks.

## 3. Decide whether to keep local data

The default `remove` workflow preserves your knowledge. You can leave the local Brain and binding on disk after uninstalling the program.

For a complete local reset instead, **back up the local Brain first**, then run this while the CLI is still installed in each project you want to reset:

```bash
mmx clean --keep-login
```

This deletes local Brain data and project configuration backups, not just caches. Review the interactive confirmation. A configured Brain outside the project requires explicit `--include-external-data`; confirm its path before proceeding. Without `--keep-login`, `clean` also signs out every server in the current CLI home, affecting other projects that share it. See [reset scope and safeguards](setup.md#reset-for-testing).

Project state includes `.mindmux/preferences.json` (binding and possibly other preferences) and `.mindmux/cli/` (setup/integration records, session context caches, automation/review state and `writes/` recovery receipts). `clean` removes CLI-owned preferences and runtime state, preserves unrelated preferences, and removes empty directories. It does not blindly delete all of `.mindmux/`. An unchanged generated `BRAIN.md` scaffold is removed with local Brain data; modified scaffolds are retained. Session caches can contain recalled Brain content.

Setup-added `.gitignore` rules are retained. After all project integrations are removed, review the Git diff and remove only exact ignore entries you no longer need. Do not delete a shared `.gitignore`, `.mindmux/` directory, agent configuration file or Brain directory wholesale.

## 4. Remove global CLI state if desired

First finish removing integrations from every project using this CLI home. To remove local credentials for a selected server without deleting data/backups:

```bash
mmx logout
# For each additional server you used:
mmx logout --server https://your-server.example/mcp
```

The CLI home is `~/.mindmux-cli/`, or the directory selected by `MINDMUX_HOME`. Each separately configured home needs its own review. It contains `auth/`, saved server settings in `config.json`, update-check state and project configuration backups under `backups/`. `clean` removes only the current project's backups; `remove` retains backups for recovery.

If you want no remaining CLI state, stop all agents/MCP services using that home, resolve pending operations, back up anything needed for recovery, then manually delete **only that verified, dedicated CLI home**. This signs out every project sharing it and removes all its backups. Do not delete the home until project cleanup and configuration verification have succeeded; do not substitute your user home or a shared directory. CLI state deletion does not remove independently installed agent skills or settings.

## 5. Uninstall the executable last

Use the installer that owns each installed copy. For the standard global installation:

```bash
npm uninstall -g @mindmux/cli
# Or, if installed with pnpm:
pnpm remove -g @mindmux/cli
```

For a project dependency, run `npm uninstall @mindmux/cli` or `pnpm remove @mindmux/cli` in the package that declares it, after removing integrations that rely on it. Review the resulting package manifest/lockfile changes.

For a mise npm-backend installation, inspect `mise ls` and the applicable project/global mise configuration. For example, if the configured tool is `npm:@mindmux/cli`:

```bash
# Remove the request from the scope where it was configured:
mise unuse npm:@mindmux/cli
# Or, for a global request:
mise unuse --global npm:@mindmux/cli
```

Use the actual tool identity shown by mise if it differs. Check other configuration scopes for remaining requests. [mise unuse](https://mise.jdx.dev/cli/unuse.html) removes configuration requests and prunes unused installations; [mise uninstall](https://mise.jdx.dev/cli/uninstall.html) removes installed versions without editing configuration. For leftover installed versions, preview `mise uninstall --all npm:@mindmux/cli --dry-run` before removing them. Do not use `mise implode`, which removes mise itself and other tools.

For a source checkout installed globally with npm/pnpm, use the matching global uninstall command above before deleting the checkout. For an `npm link` installation, use `npm unlink -g @mindmux/cli`. If you manually created a shell alias, wrapper or symlink, remove only that item after checking its target. Do not remove a Node installation or a package manager to uninstall MindMux.

## 6. Verify the uninstall

Open a new terminal, or clear your shell's command cache (`rehash` in zsh; `hash -r` in bash), then run:

```bash
command -v mmx
command -v mindmux
```

Neither should resolve to an unwanted CLI copy. The second check is for legacy/manual aliases. If a command still resolves, inspect `type -a mmx` / `type -a mindmux` and remove the remaining installation with its owning manager. Test from previously connected projects too, since mise selection and local dependencies may vary by directory.

Confirm CLI-owned hook/MCP entries are absent in every project/worktree, then restart the agents and MCP services. Starting a session, submitting a prompt and finishing a turn should no longer run MindMux hooks or show missing-executable errors. An installed executable being absent alone does not prove hooks were removed. A restored independent Cloud MCP is a separate connection, as described above.

## If the CLI is already gone or cleanup reports a conflict

The preferred recovery is to reinstall using the original package manager, keep the existing `.mindmux/` records and CLI home, then repeat the removal steps above. If the owning install is broken or the configuration still conflicts:

1. Stop affected agents. Back up the relevant JSON/TOML files, legacy instruction files and ownership records before editing; keep backups private because configuration can contain credentials.
2. Compare `.mindmux/cli/setup.json` (installed/original MCP entries), `.mindmux/cli/integrations.json` (recorded hook commands), and matching configuration backups in the CLI home. Old launch commands may reference retired version directories or `bin/mindmux.mjs`; current ones invoke `$MINDMUX_HOME/runtime/mmx`, `--project`, then `hook --agent …` or `mcp serve`. A name or path substring alone is not proof of ownership.
3. Remove only confirmed CLI hook handlers from the files in the table. A hook group can contain other tools' commands: remove the individual owned handler, preserving siblings, matchers and group settings; remove a group only when empty. Do not delete entire event arrays or all hooks.
4. Remove only the confirmed CLI MCP launcher, or restore the recorded original MCP entry if migrating back. In Codex, the `# BEGIN mindmux-cli MCP` / `# END mindmux-cli MCP` block can also contain suppression overrides for older servers: reconcile those with the recorded originals rather than blindly deleting tables outside the block. If ownership/originals cannot be established, review with the project maintainer instead of guessing.
5. Remove recognized legacy instruction blocks only between their exact paired markers. Preserve the rest of `AGENTS.md` and `CLAUDE.md`. Remove a Cursor rule file only after verifying it is CLI-owned and contains no user additions.
6. Validate edited JSON/TOML using an appropriate parser or the agent's configuration validation, then repeat the restart and verification checklist. Review global/inline duplicates separately. Only after configuration recovery succeeds should you delete remaining CLI state or uninstall the reinstalled package.

## Cloud data and authorization

Local removal, `clean`, `logout` and package uninstall **do not delete Cloud Projects or Brains**. `logout` deletes local credentials; it is not server-side grant revocation and does not end browser sessions.

For Cloud data management, open [MindMux Cloud](https://app.mindmux.ai/), select the correct Workspace, then open **Settings → Projects → the project's ⋯ menu**. Project management requires owner/admin permissions. Archive and Delete, when available in your deployed version, are separate actions: archiving hides the Project and is not permanent data deletion. Read the selected action's confirmation and check the Project identity before proceeding; other Workspace members may depend on it. If permanent deletion is not offered, contact MindMux support rather than assuming Archive erased the data.

For server-side revocation of the CLI's OAuth authorization, [contact MindMux support](mailto:hello@mindfly.dev). The authorization service implements OAuth token revocation, but this CLI does not call it, and this guide does not assume an account-level revoke screen exists. Do not send credentials, tokens or auth files in chat/support reports. Deleting a local credential file or signing out of a browser is not proof that the server-side grant was revoked.

The shared integration runtime is retained by uninstall/clean for unrecorded projects and active sessions. After disconnecting every project/worktree and stopping agents/MCP services, it can be removed manually. See [runtime lifecycle](runtime.md).
