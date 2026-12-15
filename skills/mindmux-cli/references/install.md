# Install MindMux CLI

Check for a project-supplied runtime or bound MCP tool first. Do not install another copy over an existing installation. If the user wants the CLI installed, use Node.js 22+ and the user's package manager, for example `npm install -g @mindmux/cli`. Verify `mmx --version` and read `mmx --skill`. If the guide is unavailable on an older version, use the original installer to upgrade when requested.

Skill discovery alone requires neither login nor setup. Only for requested project configuration, run `mmx setup -agent --agent codex` or substitute `claude-code` in the intended project. Follow the returned steps and ask for required choices. Do not infer a Brain, create one without confirmation, or reinstall this Skill. Return to the original task.
