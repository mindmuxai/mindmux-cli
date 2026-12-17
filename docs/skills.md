# Agent Skill discovery

The portable `mindmux-cli` Skill lets agents discover project memory from a task description. It works with shell access and the installed CLI. Discovery does not sign in, select a Brain or enable hooks. A file on disk cannot confirm that a host loaded it.

## Install and inspect

```sh
mmx skill status --json
mmx skill install --agent codex
mmx skill install --agent claude-code --scope project
mmx skill update --agent codex
mmx skill uninstall --agent claude-code --scope project
```

Choose one scope per host. Changes default to user scope. Status lists both scopes unless filtered. Codex, OpenCode, Antigravity and Cursor use `~/.agents/skills/mindmux-cli` (shared with compatible hosts) or the project's `.agents/skills/mindmux-cli`. Claude Code uses `~/.claude/skills/mindmux-cli` (or absolute `CLAUDE_CONFIG_DIR`) or the project's `.claude/skills/mindmux-cli`. Project files may be tracked by Git. Review them before sharing. Duplicate names may appear separately. Restart the host and check its Skill list.

Status lists each physical location once. For the shared directory, `agents` tracks the requested registrations. Install with `--agent codex`, `opencode`, `antigravity` or `cursor`. Removing one leaves the Skill discoverable while another registration remains. Discovery is shared, even when only one registration is requested. Other hosts or higher-priority locations may supply their own copy. See the host documentation for [Codex](https://developers.openai.com/codex/skills/), [Claude Code](https://code.claude.com/docs/en/skills), [OpenCode](https://opencode.ai/docs/skills/), [Antigravity](https://antigravity.google/docs/skills/) and [Cursor](https://cursor.com/docs/context/skills).

Setup registers a user Skill for selected hosts after the project transaction and MCP probe succeed. Cursor uses standalone Skill commands or migration from managed connections. For a project-only installation, install with `--scope project` first. Automatic registration skips a new user copy when all successfully refreshed projects for that host already have project copies. External user copies stay under their original installer.

`mmx setup --no-skill --agent codex` disables automatic user registration for Codex in this CLI home. Use `mmx skill disable --agent codex -agent` to save just this preference without setup. It keeps existing files and their maintenance active. Use `mmx skill uninstall --agent codex` to remove the registration and remember the opt-out. Project uninstall has no effect on user preferences. Re-enable with `mmx skill install --agent codex` or `setup --with-skill`. A shared directory may still be visible to disabled hosts. Inspect `mmx skill status --agent codex -agent` for preferences, registration and file state.

`mmx update` and `mmx update --refresh-integrations` migrate successfully refreshed hosts, even on an already-current CLI. Add `--no-skill` to persistently disable automatic registration for those hosts. External package upgrades need the refresh command from the new management CLI. Check-only calls, switching Brains and project repairs do not register hosts. No package installation script writes user Skills.

Agents should preserve `resumeFlags` across setup steps. A Skill failure returns a nonzero exit, `status: partial`, `installed: true` and `skillErrors`. Inspect `skillResults` and retry only the failed Skill.

## Maintenance and compatibility

The installed Skill includes an installation reference. The larger manual ships with the CLI and its managed runtime. `mmx --skill` and `mmx skill guide` print the full manual offline. Append a topic to the latter for recall, write, review, recovery, setup or uninstall. The older `--skill` interface remains available when topic commands are missing.

Each managed destination has a private hash record in the CLI home's skill-installations directory. External Skill managers and user edits retain ownership. Use the same CLI home and host configuration for maintenance. Retry interrupted operations after resolving conflicts. `mmx doctor --fix` can repair recorded missing or outdated files. `mmx update --refresh-integrations` refreshes registered Skills once across projects. `mmx remove`, `mmx clean` and `mmx uninstall --keep-cli` leave Skills installed. Preview a full uninstall with `mmx uninstall --dry-run --json`. The full operation includes managed Skills in this CLI home, even standalone project installs. Modified files block removal. Keep a copy of edits and restore managed content before retrying. Unknown files are retained.

For third-party distribution the canonical source is `skills/mindmux-cli`. Use a source installer only with a revision containing the bootstrap and reference. It will appear as external. The Cloud plugin has a separate lifecycle. Prefer the current project-bound tool or exact hook prefix for project tasks.

## Choosing an interface

When there is no hook context, start with `mmx brain status --json` in the intended project if the CLI is available and permitted. Stay with that interface for the task. For MCP-only hosts, use the bound MCP status operation. Respect approval refusals. Do not query the other interface or search the underlying files to work around a refusal.

## Experimental shorter hooks

Set `MINDMUX_HOOK_GUIDANCE=compact` in the environment inherited by hook processes to try shorter runtime instructions. Unset it for the original instructions. Cursor rules remain unchanged. Presence of a Skill never selects this mode. Both paths retain scoped execution and review tokens. The shorter path still points to the installed manual without requiring a registered Skill. Selected body coverage reports included, none, partial or budget-limited. Included refers only to the selected bodies. Check partial-read warnings separately. Reuse supplied knowledge and read missing material explicitly. Never retry a failed Cloud write against another target.

For a known decision Page, go straight to `brain read ID` before updating, even if a hook included the text. Use the returned version and full body. Keep unrelated content and verify the result with a second read. Search when the target is ambiguous. When the hook already explains the operation, there is no need to reopen the same guide. Without those instructions, consult `mmx skill guide write` before a write. Preserve any required review token and final review in either case.

When validating changes compare the default, discovery alone and discovery with compact hooks. Measure delivered bytes, actual recall calls and Page content, verified writes, review receipts and wrong-target writes separately. A hook receipt only proves delivery to the host.

The destination's `.mindmux-owner` must match the private record. When the folder is replaced or its marker disappears, the installation becomes detached. Uninstall forgets only that stale registration. It never recreates or deletes a replacement directory. An older CLI preserves newer Skill revisions. Upgrade the management CLI first. Maintainers should increment the bootstrap revision when changing its packaged files.

If the first installation stops between creating a directory and writing its marker, the folder may be empty after forgetting the stale record. Inspect it, remove only a confirmed empty folder with `rmdir`, and retry. Never recursively delete a foreign Skill.

## Distribution

From a separate consuming project, test a checkout with `npx skills add /path/to/mindmux-cli --skill mindmux-cli --agent codex --copy -y`. This writes the project copy through the external installer. Use that manager for updates and removal. After the repository's default branch includes the bootstrap, the same command accepts `mindmuxai/mindmux-cli` as the source. Check the CLI version separately. A new bootstrap on a host with 0.1.18 can still use `mmx --skill`.

Keep the Cloud connector's installation independent. It can be available without local shell access or a project binding. Registering a CLI Skill must never replace that connector or infer that it points at the current project. A future host plugin can distribute this same folder without copying the manual or embedding local paths.
