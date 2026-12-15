# Installation

[Back to README](../README.md) · [Documentation](README.md)

## Requirements

- Node.js 22 or later.
- macOS or Linux. Generated hook commands use POSIX shell quoting; native Windows shells are not supported yet.
- A supported agent installed locally. Unified setup supports Claude Code, Codex, OpenCode 2.x, and Antigravity CLI. Cursor integration is available separately through `connect`.

## Install from npm

Install the published package globally to make `mmx` available in your terminal:

```bash
npm install -g @mindmux/cli
```

Or with pnpm:

```bash
pnpm add -g @mindmux/cli
```

If pnpm reports a missing global bin directory, run `pnpm setup`, reopen your terminal, and retry.

If a registry mirror returns 404 for a newly published version, retry against the official npm registry:

```bash
npm install -g @mindmux/cli --registry=https://registry.npmjs.org
# Or:
pnpm add -g @mindmux/cli --registry=https://registry.npmjs.org
```

Then run setup inside the project you want to connect:

```bash
cd /path/to/your/project
mmx setup
```

`npm install @mindmux/cli` without `-g` installs a project dependency; it does not add a global `mmx` command. For the standard CLI workflow, use the global installation above.

## Uninstall

Run `mmx uninstall` to remove current/recorded project integrations and then the owning global npm/pnpm package, preserving Brain data and login. Use `mmx uninstall --dry-run --json` to preview the scope. Remove unrecorded connect-only integrations first. Follow the [full uninstall guide](uninstall.md) for each connected project/worktree, optional data cleanup and npm/pnpm/mise/source removal.

## Update

```bash
mmx update          # Check, confirm with an arrow-key menu, and upgrade.
mmx update --check  # Check the latest stable release without installing.
mmx update --yes    # Upgrade without a confirmation prompt.
mmx update --all-projects # Explicit alias: updates already refresh recorded projects.
mmx update --check --json
```

Interactive menu, `setup`, `status` and `doctor` commands show a notice when a newer stable release is available. Passive checks are cached for 24 hours (including failures), have a short timeout, and never fail the command. Hook, MCP, Brain, JSON, non-interactive and CI calls do not check or print notices. Set `MINDMUX_NO_UPDATE_CHECK=1` or `NO_UPDATE_NOTIFIER=1` to disable passive checks. Explicit `mmx update` and `mmx update --check` bypass the cache and allow 15 seconds for the npm version query. Passive checks allow 800 ms. If the registry times out, Agents receive `UPDATE_CHECK_TIMEOUT` with `outcome: not-started` and can retry the check.

`update` verifies the running package against its owning installer. npm/pnpm installations use the exact checked version from the official npm registry. A confirmed global mise installation uses `mise outdated --global` and `mise upgrade --global npm:@mindmux/cli`, respecting its version request, release-age and package safety policies. Project-specific mise requests are never changed; fixed requests are not bumped. It does not switch managers, downgrade, use `sudo`, modify a source checkout, or update a project dependency. If both managers own the same path, select `--manager npm` or `--manager pnpm`; an unrelated manager is never accepted. An unavailable/unrecognized installer produces manual-update guidance instead of installing a second copy. It still refreshes owned integrations using the running CLI, and reports those results separately from the package update. `--manager mise` requires confirmed mise ownership as well.

Before replacing the package, the new updater migrates recorded legacy launchers to the independent runtime and stops installation on migration failure. After installation, it verifies the new CLI version and runs the new CLI to refresh recorded projects’ existing managed MCP launchers and hooks, removing legacy MindMux instruction blocks. This refresh backs up configuration, preserves foreign entries, login, Brain binding and data, and does not contact Cloud or request browser authorization. A refresh failure is reported separately from a successful package installation; use `mmx doctor --fix` or `mmx setup` to resolve it. Restart the agent/MCP service afterwards. By default the current project and existing managed projects identified from this CLI home's configuration backups are refreshed. `--all-projects` remains an explicit alias for this default. Each project is backed up and refreshed independently; a conflict is reported without overwriting unrelated configuration or preventing other projects from being refreshed. Deleted, disconnected or unsafe projects are skipped. The CLI does not scan the filesystem for projects; connect-only projects without backups must be refreshed explicitly from their directory.

When the running CLI is already at or above the latest registry version, `mmx update` still refreshes owned project connections using that running CLI without reinstalling or requiring npm/pnpm ownership detection. This repairs stale paths after an external npm, pnpm or mise upgrade. `--check` stays read-only and never refreshes files. A new package version still requires a supported owning installer. Unverified or project-pinned mise installations receive guidance to update with mise and refresh, rather than silently installing another copy.

Confirmation and results show at most five paths per project group, with counts for the remaining paths. Results distinguish refreshed projects, directories without managed integrations, and failed refreshes. Missing historical projects are summarized as normal skips rather than individual warnings; recovery backups are preserved. `mmx update --yes --json` includes complete per-project results and `refresh.skipped` entries (`missing` or `unconfigured`). The offline `mmx update --refresh-integrations --json` command exposes the same refresh details without checking a release. Inspection errors and refresh failures remain actionable warnings.

For older CLI versions without `update`, or for a manual upgrade:

```bash
npm install -g @mindmux/cli@latest
# Or:
pnpm add -g @mindmux/cli@latest
```

Then run `mmx update` to refresh the current and recorded projects and restart the affected agents. Older CLI versions may still require `mmx setup` after a manual upgrade. The new update mechanism becomes available after the first manual upgrade to a release containing it. `mmx update --refresh-integrations` refreshes the current and recorded projects offline, without checking or installing a release. This default also applies when an older updater invokes the new CLI without `--all-projects`, so the first upgrade to this release refreshes recorded projects too. These commands do not change installation managers, sign in, change Brain bindings or write Brain content.

## Install from source

Source installation is available for development or testing unpublished changes. It is not required to use the CLI.

Use Node.js 22 or later. With pnpm:

```bash
git clone https://github.com/mindmuxai/mindmux-cli.git
cd mindmux-cli
pnpm install
pnpm add -g "$PWD"

cd /path/to/your/project
mmx setup
```

If pnpm reports that its global bin directory is missing, run `pnpm setup`, reopen your terminal, and retry `pnpm add -g "$PWD"`. Keep the source directory available for the installed command.

With npm:

```bash
git clone https://github.com/mindmuxai/mindmux-cli.git
cd mindmux-cli
npm ci
npm install -g .

cd /path/to/your/project
mmx setup
```

`npm ci` installs dependencies but does not install the global command. Managed hooks and MCP servers use an independent runtime, so removing the source checkout or original Node does not remove their entrypoints after migration. Keep a runnable management CLI for upgrades. After updating the checkout, run `mmx update --refresh-integrations`; after moving a project, rerun `mmx setup` in its new location. Set up each new worktree separately.

The old `bin/mindmux.mjs` script remains as a compatibility entry point for existing integrations. New installations use `bin/mmx.mjs`.

## Verify the updater from source

`npm test` covers release checks, notification isolation, installer detection, failure cases and offline project refresh. For an opt-in end-to-end smoke test with real package managers:

```bash
node scripts/verify-update.mjs npm pnpm
```

This installs the published 0.1.11 legacy package and synthetic new candidates in isolated temporary global roots, then verifies migration across six projects, including a real Git worktree, for Codex and Claude Code. It preserves the old updater's actual 30-second refresh timeout and tests that a failed isolated first candidate leaves legacy integrations usable. It removes the retired package directory when the path changes and executes every managed hook with a minimal PATH. It uses the network for public dependencies and prints the temporary report location. It does not update your actual CLI installation or touch existing projects. Pass only `npm` or `pnpm` to test one manager.

## Independent integration runtime

Hooks and MCP use a private runtime outside npm/pnpm/mise directories. After the first migration, package upgrades can no longer remove their CLI/Node entrypoints. Manual package upgrades keep the last provisioned runtime until `mmx update --refresh-integrations` synchronizes it. Legacy configurations should be migrated with an isolated new CLI before replacing the global package; see the first-migration procedure below. See [runtime architecture, migration and lifecycle](runtime.md).

For the first upgrade from a legacy release such as 0.1.11, follow the [pre-migration procedure](runtime.md#first-migration-from-legacy-releases) before running the global installer. A failure then leaves the original package available.

## Skill registration

Setup and integration refresh register a [user Skill](skills.md) for configured hosts by default. Use `--no-skill` to persist an opt-out. After upgrading through the package manager, run `mmx update --refresh-integrations` from the new CLI. To pin a published CLI version, use `npm install -g @mindmux/cli@VERSION` with an actual release number. The bootstrap ships with that CLI. Older CLIs may only support `mmx --skill`.
