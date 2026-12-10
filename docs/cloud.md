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

## Defaults and explicit access

A project binding selects the **default** Brain for automatic memory. It is not
an access restriction: Cloud authorization decides which Brains you can use.
When the user requests another Cloud Brain, select it for that operation:

```sh
mmx brain index --brain-id OTHER_BRAIN_ID
mmx brain read PAGE_ID --brain-id OTHER_BRAIN_ID
mmx brain update PAGE_ID --brain-id OTHER_BRAIN_ID --expected-version VERSION --summary "Confirmed change" < replacement.md
```

All Brain operations accept `--brain-id ID`, with optional `--server URL` for
that explicit target. Without `--server`, the project-configured Cloud endpoint is used, then the
saved CLI-home endpoint, then the standard endpoint. Local/unbound defaults do
not remove a saved Cloud endpoint. These flags do not change
preferences or the default binding. Keep them on related search/read/write,
read-back and recovery commands. An inaccessible/missing explicit Brain fails;
it never falls back to the project default or local data. `brain status` reports
the selected target without validating its permissions; perform a read to verify
access. `brain bind` and `switch` still change the default explicitly.

The `mindmux_brain` MCP facade accepts `brainId` and optional `server` with the
same semantics. Raw Cloud MCP tools accept explicit IDs unchanged. Omitting a
raw tool's `brainId` requests the confirmed Cloud default; upstream permissions
and other input constraints still apply. Low-level `mmx mcp call` continues to
require its own explicit arguments and does not supply a default.

Facade/CLI write receipts record the actual target. One review can contain
verified writes in several Brains, even when Page IDs coincide; `saved` rereads
each recorded target. `already-covered` accepts the explicit target of its Page.
Explicit delegation returns its target selectors for the native worker; pass them
on its related operations. Review tokens remain tied to the project turn and default-binding generation;
they are workflow metadata, not Cloud authorization. Raw Cloud writes do not
register token-bearing review evidence.

## MCP workspace routing and legacy global connections

Setup-managed project launchers include `--project PATH`. This pins their
default explicitly. Managed OpenCode/Antigravity launchers also retain their
existing startup-directory scope check: launch them in the installed project (or
a normal subdirectory), not another checkout. Generic pinned connections do not
infer a different default from startup cwd. If the client supplies
workspace roots, a default operation also checks that the pinned project matches
one of them. User-specified Cloud access remains available through `brainId`.

For a global `mmx mcp serve` connection without `--project`, default operations
require exactly one available directory from the client's MCP roots. The server
queries roots per request and handles roots-list-changed notifications. It does
not treat the startup cwd as an implicit project selection, pick the first of
several roots, or walk above a root to discover another project's binding.
Clients without roots, empty/multiple roots, unavailable paths and mismatched
pinned projects receive a structured workspace error before default access.
An already-dispatched operation stays attached to its captured target; changing
workspaces cannot redirect it. Rebinding an existing default requires a fresh
connection. Explicit Cloud IDs work without a default workspace.

For old global Antigravity configurations, run `mmx setup --agent antigravity`
in each intended project. Review and disable/remove the old global MindMux entry
in `~/.gemini/config/mcp_config.json`, then restart the client connection. Setup
preserves user-managed global entries; upgrading the package alone does not
remove them. Alternatively, configure separate explicitly pinned server entries
with `mmx --project PATH mcp serve`. A global client that supports roots can keep
its connection, subject to the unambiguous-workspace rule above.

Explicit global calls without a uniquely selected project keep write/recovery
metadata under `$MINDMUX_HOME/mcp-global` (normally
`~/.mindmux-cli/mcp-global`), never in the startup repository. Follow the recovery
command's metadata project and original `--brain-id`/`--server`; recovery only
inspects the original target and never replays a write. Local CLI-home metadata
is not uploaded to Cloud or made into a project binding.

Protocol references: [MCP Roots](https://modelcontextprotocol.io/specification/2025-11-25/client/roots),
[MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools),
and [Antigravity MCP configuration](https://antigravity.google/docs/mcp/?tab=cli).
