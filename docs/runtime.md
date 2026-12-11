# Independent integration runtime

`mmx setup`, `mmx connect` and managed connection refresh install a private integration runtime in `$MINDMUX_HOME/runtime` (default `~/.mindmux-cli/runtime`). Hooks and setup-managed MCP servers invoke its stable `mmx` launcher. They do not invoke the npm/pnpm/mise package directory or the original Node executable.

The runtime contains a copy of Node, CLI code, skills, brain.md assets and the production dependency graph. pnpm links are materialized as links **within** the runtime. It uses the same CLI login and explicit project bindings; it does not create another account or Brain.

## Upgrade and migration

After migration, prefer `mmx update`. The new updater migrates recorded legacy integrations before replacing its package and stops installation if that migration fails; already migrated projects keep their verified runtime during the upgrade. It upgrades the management CLI using its owning installer, provisions and verifies the integration runtime, then refreshes current and recorded projects. This also migrates older Node/package-path launchers. Unrecorded connect-only projects must be refreshed from their own directory.

### First migration from legacy releases

For releases such as 0.1.11, migrate **before** replacing the global package. Use an isolated copy of the new, runtime-capable release (after it is published):

```sh
npx --yes --package=@mindmux/cli@latest mmx update --refresh-integrations --json
```

Confirm `runtimeReady: true`, no warnings and successful refreshes for the intended projects. Resolve failures while the original global package and Node still exist. Run the same isolated command in unrecorded connect-only projects as well. Then update the global package with its original installer (npm, pnpm or mise). Do not use the legacy 0.1.11 package itself as the isolated migration candidate: it does not implement independent runtimes.

The published old updater replaces the package before new code can run. Its first migration therefore cannot guarantee preservation of a legacy entrypoint if candidate validation fails after that path has already been retired. Pre-migration avoids this ordering problem. The new CLI cannot retroactively change the old updater.

### Subsequent upgrades

After a manual `npm install -g @mindmux/cli@latest` or `pnpm add -g @mindmux/cli@latest`, run:

```sh
mmx update --refresh-integrations
```

Once migrated, an external package upgrade/removal does not remove the running integration runtime. It keeps the last provisioned version until a refresh/setup installs the new runtime. Package installation alone does not synchronize integrations. `mmx status` and `mmx doctor` show management and integration runtime versions.

**One-time legacy limitation:** old hooks that already point to a deleted package or Node cannot run migration themselves. Run the new CLI's refresh command above, preserving installation records. Never delete project records to repair a stale path. Review warnings for each project, restart agents/MCP services and approve host trust prompts where required. Runtime installation does not approve Codex hook trust.

### Recovering already broken or manually edited legacy paths

Run a runnable new CLI in the affected project:

```sh
mmx update --refresh-integrations --json
```

If `mmx` on PATH is unavailable, use the isolated `npx` command above or invoke the newly installed CLI with the original installer, for example `mise exec -- mmx update --refresh-integrations --json`. Do not reinstall with a different manager or delete `.mindmux/cli/setup.json` and `integrations.json`.

Recovery uses recorded installation evidence. It accepts path-only changes between recognized MindMux package/Node launchers, including mise paths containing the version twice and manually repaired version paths. Project, CLI home, agent, operation, arguments and environment must still match. Hooks and MCP are migrated together; unrelated handlers, matchers, handler settings, server options and original remote-connection restoration records are retained. Setup and `doctor --fix` use the same ownership rules. Connect/disconnect changes are backed up and transactional as well.

A missing hook receipt can be reconstructed from the project's setup launcher. Connect-only hooks can use their own integration receipt. Without sufficient records, or when options/commands have changed beyond installation paths, recovery stops and preserves configuration. Restore the corresponding ownership record from a verified configuration backup or review and remove only the obsolete MindMux handlers; never delete unrelated settings or manufacture a missing MCP restoration record. See the per-project warnings: `runtimeReady: true` alone does not mean every project migrated successfully.

## Safety and lifecycle

Releases are content-addressed, including code, dependencies and Node. A candidate is copied to a staging directory and checked with its own Node, with an empty `PATH`, before an atomic `current` link switch. Checks load the CLI and skill, then create/update/read a disposable local Brain, perform a real MCP handshake and Brain tool calls, and check hook context. User bindings, login and Cloud data are not used. Stored file inventories and dependency-link targets are checked before a release is reused; damaged releases are rebuilt. The launcher captures one complete release before executing it. Running processes and previous release directories are retained; failed staging does not select the candidate. A lower-version management CLI does not replace a healthy newer runtime.

Provisioning is serialized with a process-owner lock. A later invocation can recover a lock belonging to a proven dead process. Project configuration writes have a write-ahead journal stored privately under `$MINDMUX_HOME/transactions`; the project contains only an untrusted discovery marker without configuration contents. Recovery contents and the commit decision come exclusively from the owner-checked private journal, restricted to managed configuration paths. Project-provided inline preview journals are never replayed: SIGTERM rolls back, and a later setup/refresh can recover after SIGKILL. Recovery stops if configuration contains unrecorded external edits, preserving those edits and the backup. Unknown legacy locks are retained because their owner cannot be proven dead. Unknown launcher files and unsafe runtime links are rejected. Configuration ownership checks, project backups and per-project rollback still apply. Legacy brain.md hook removal is planned by the pinned uninstaller in an isolated copy and applied through journal-aware parent writes. Mutating lifecycle commands recover pending transactions before ownership preflight; uninstall dry-run reports pending recovery without performing it. Shared runtime provisioning and individual project configuration are separate transactions: if a project refresh conflicts, other projects can continue using the verified runtime and the conflicted project's files are preserved.

`remove`, `disconnect`, project `clean` and `uninstall` preserve the shared runtime, because other/unrecorded projects and active sessions may use it. `clean` still resets its documented project data/login scope. After disconnecting **every** project/worktree and stopping agents/MCP services, you may remove `$MINDMUX_HOME/runtime` manually. Old releases are retained for active sessions and recovery; account for disk space (a full Node plus dependencies per changed release).

The launcher targets POSIX shells on macOS/Linux. The copied Node must be runnable on the same machine without its installer directory. Official standalone Node distributions support this; a custom/system Node with external shared-library dependencies may need those libraries to remain installed. Candidate startup failures are reported before configuration installation; changing architecture/OS or removing system libraries requires reprovisioning on the target machine. This is not a portable archive or a host-trust bypass.

If `current`, the copied Node or the CLI entrypoint is missing, the stable launcher prints `mmx update --refresh-integrations` to stderr and exits unsuccessfully. Refresh upgrades recognized v1 launchers atomically while preserving unknown files. A legacy hook whose package entrypoint itself has already disappeared still cannot run this launcher; use the first-migration/recovery steps above.
