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

The CLI maintains its own credentials rather than reading agent credentials. Credentials are isolated by server and stored in `~/.mindmux-cli/auth/` with mode `0600`. Set `MINDMUX_HOME` to use another directory. System keychain integration is not implemented.

Normal Cloud connections, Brain operations and refresh HTTP requests run concurrently without holding an authentication lock. The CLI follows the server's token policy and renews credentials when needed; a long-lived login does not require a permanent access token. MindMux's authorization server supports replay of the same refresh result after concurrent requests or a lost response. Deployments determine token lifetimes; existing tokens retain their original expiry until renewed.

Credential saves and invalidations use a short, legacy-compatible process lock, reread the saved state and conditionally change only the matching credentials. Late refresh responses adopt a newer saved result instead of overwriting it; late authentication failures cannot erase newer credentials. Each transport send has its own snapshot, so simultaneous requests cannot move one another's comparison baseline. A new explicit login publishes a new session identity. Requests from an older session cannot overwrite it or recreate removed credentials.

A request explicitly rejected with HTTP 401 can be retried once using a newer token from the same login. Timeouts, server errors and lost responses do not automatically replay Brain writes. Temporary refresh failures and malformed token responses keep saved credentials and report `AUTH_REFRESH_FAILED`; a changed login reports `AUTH_SESSION_CHANGED`. Read the target before retrying a mutation with an uncertain outcome.

Explicit browser login and logout retain the credential lifecycle lock for compatibility with older CLI processes. A valid-token request can continue during a pending login; a request that needs to save refreshed credentials may briefly yield with `AUTH_BUSY` if login, cleanup or an older CLI operation owns the lock. The home-level reset gate excludes credential commits and login launches during cleanup. Cleanup revalidates its configuration after acquiring the reset and project locks. Already-sent Cloud operations are not cancelled by local logout or cleanup.

Normal exits and SIGINT/SIGTERM release locks. Locks carry a PID and unique owner marker. After SIGKILL, the next credential operation safely reclaims a proven dead owner with a complete marker; live and unowned locks are preserved. An interruption before owner-marker creation can still leave an unowned lock, as in legacy installations. It cannot safely be reclaimed by age alone. `mmx doctor --support` provides local, redacted lock diagnostics without changing credentials or acquiring locks.

Status preserves raw error receipts and their timestamps. Later successful Cloud access by the same agent can mark an authentication error as recovered; successful local review metadata cannot. `mmx status --online` checks current access separately and does not prove that a hook ran or that the model used recalled knowledge. An offline historical warning is not evidence of a currently held lock.

For package removal, project hook cleanup and optional global state removal, follow the [full uninstall guide](uninstall.md).

`mmx logout` removes this CLI's local credentials for the selected server. It does not revoke other clients' authorization. Binding uses `.mindmux/preferences.json`; unknown preference fields are preserved. Cloud failures never silently switch writes to a local Brain.
