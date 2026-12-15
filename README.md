# MindMux CLI

`mmx` gives your coding agent a project Brain: persistent knowledge it can read while working and update as decisions settle. Connect Claude Code, Codex, OpenCode 2.x, or Antigravity CLI to a Cloud or local Brain with one setup command.

## Install

Requires **Node.js 22+** and **macOS or Linux**.

```bash
npm install -g @mindmux/cli
```

Or with pnpm:

```bash
pnpm add -g @mindmux/cli
```

See [installation options](docs/installation.md) for source installation and troubleshooting.

## Get started

Inside the project you want to connect, run:

```bash
cd /path/to/your/project
mmx setup
```

Use the arrow keys and Space to select agents, then Enter to confirm. Choose your Workspace and Project with the arrow keys and Enter, or create a new Project. Setup handles browser login, the agent’s project configuration, then checks the connection.

**Restart your agent and approve its trust prompts.** In Codex, also review the installed hooks with `/hooks`. You can then work as usual: the agent can retrieve project knowledge and save confirmed decisions. You do not need to mention Brain in every request.

Want a local Brain without Cloud login? Run `mmx setup --local` instead.

## Everyday commands

| Command | Purpose |
| --- | --- |
| `mmx` | Open the interactive menu |
| `mmx status --online` | Check the connection |
| `mmx update` | Upgrade the CLI and refresh managed integrations |
| `mmx uninstall` | Remove recorded connections and uninstall; keep Brain data |
| `mmx doctor --fix` | Diagnose and repair setup |
| `mmx switch` | Choose another Brain |
| `mmx pause` / `mmx resume` | Manually pause/resume automatic memory for testing |
| `mmx --help` | Show command help |
| `mmx --skill` | Print the portable Agent Skill for using this CLI |

Run `mmx update --help` for upgrade instructions, including agent automation and manual npm/pnpm upgrades. Restart affected agents after an update. See [upgrade details](docs/installation.md#update).

To start setup again, `mmx clean` resets local integration, binding, local Brain data and CLI login after confirmation. **Cloud data is kept.** Use `mmx clean --keep-login` to stay signed in. See [cleanup details](docs/setup.md#reset-for-testing).

## Documentation

- [Installation](docs/installation.md) — npm, pnpm and requirements.
- [Full uninstall](docs/uninstall.md) — remove hooks and connections before uninstalling the CLI.
- [Setup and maintenance](docs/setup.md) — agent trust, upgrades, repair and cleanup.
- [Brain commands](docs/brain.md) — query, write and index operations.
- [Agent-assisted installation](docs/agent-install.md) — non-interactive setup for agents.
- [Cloud login](docs/cloud.md) — authentication and binding.
- [Agent Skills](docs/skills.md) — automatic user discovery, offline guides and compact hooks.
- [Agent behavior](docs/agents.md) — hooks, memory reviews and limits.
- [Machine interface](docs/machine-interface.md) — command schemas and structured errors.
- [Development](docs/development.md) — tests and verification.

## License

Apache-2.0. See [LICENSE](LICENSE).
