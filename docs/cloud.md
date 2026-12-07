# Cloud login and binding

[Back to README](../README.md) · [Documentation](README.md)

```bash
mmx login
mmx workspace list
mmx project list
mmx brain discover

mmx brain bind --brain-id <brain-id>
mmx connect --agent claude-code
mmx doctor --online
```

To create a Project explicitly:

```bash
mmx project create --workspace-id <workspace-id> --name 'My Project' --confirm
mmx brain bind --brain-id <returned-brain-id>
```

New Projects are visible to all Workspace members and require the server's owner/admin permissions. The CLI never infers a Workspace or Brain from the directory name. Binding is saved only after access is verified.

Login uses OAuth discovery, dynamic client registration, a loopback callback, state validation, and PKCE. The default server is `https://mcp.mindmux.ai/mcp`. `--server URL` accepts HTTPS or loopback HTTP for test deployments.

The CLI maintains its own credentials rather than reading agent credentials. Credentials are isolated by server and stored in `~/.mindmux-cli/auth/` with mode `0600`. Set `MINDMUX_HOME` to use another directory. System keychain integration is not implemented. Calls and refreshes use a process lock; writes are not automatically replayed. Normal exits and SIGINT/SIGTERM release locks. Locks carry a PID and unique owner marker. After SIGKILL, the next operation safely reclaims a proven dead owner with a complete marker; live and unowned locks are preserved. An interruption between directory creation and owner-marker creation can still leave an unowned lock, just like legacy installations. It cannot safely be reclaimed by age alone. A home-level reset gate excludes new authentication and login launches during credential cleanup; logout also waits for active authentication before deleting credentials. Cleanup revalidates its configuration after acquiring the reset and project locks, so settings changed during the wait are not removed using an obsolete plan. Already-running older CLI processes do not honor the new gate and must be restarted after upgrade. `mmx doctor --support` provides local, redacted lock diagnostics without changing credentials or acquiring locks.

For package removal, project hook cleanup and optional global state removal, follow the [full uninstall guide](uninstall.md).

`mmx logout` removes this CLI's local credentials for the selected server. It does not revoke other clients' authorization. Binding uses `.mindmux/preferences.json`; unknown preference fields are preserved. Cloud failures never silently switch writes to a local Brain.
