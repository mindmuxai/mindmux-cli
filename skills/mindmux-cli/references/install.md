# Install MindMux CLI

Check for a project-supplied runtime or bound MCP tool first. Do not install another copy over an existing installation. If the user wants the CLI installed, use Node.js 22+ and the user's package manager, for example `npm install -g @mindmux/cli`. Verify `mmx --version` and read `mmx --skill`. If the guide is unavailable on an older version, use the original installer to upgrade when requested.

Skill discovery alone requires neither login nor setup. Only for requested project configuration, run `mmx setup -agent --agent codex` or substitute `claude-code` in the intended project. Follow the returned steps and ask for required choices. Do not infer a Brain, create one without confirmation, or reinstall this Skill. Return to the original task.

Use the management CLI for lifecycle commands. Inspect `mmx schema setup` for supported flags. Setup registers user discovery by default on supporting versions. Preserve the requested `--no-skill` or `--with-skill` on every step. If `installed` is true and status is partial, keep the project and inspect `skillResults`. Never repeat setup or project creation to repair a Skill. Use the original installer for external copies. After a package upgrade, check `mmx skill status -agent` and synchronize with `mmx update --refresh-integrations -agent` when requested.
