# Machine interface

[Back to README](../README.md) · [Documentation](README.md)

## Discover commands offline

```sh
mmx schema
mmx schema brain update
mmx schema setup
mmx schema uninstall
```

These commands always return JSON. They work before setup/login, even with a nonexistent `--project` path, and do not access the network or create files. `schemaVersion` identifies the discovery contract; `cliVersion` identifies the installed implementation. The catalog describes command effects. Detailed Brain schemas define field types, required fields, conditional requirements, stdin and CLI flag mappings. Other command entries describe available flags and workflow notes; they do not model every interactive selection or service-side constraint.

Brain input schemas use MCP-style field names: for example, `expectedVersion` maps to `--expected-version`. `cli.positional` identifies positional input; `body` goes through stdin as complete Markdown, not as a flag or JSON-escaped string. `cli.stdin.maxBytes` is the input byte limit. Cloud Page versions are positive integers passed as strings; local versions are hashes. Root creation uses `new`.

For Page updates, `changeKind` defaults to `substantive`, which requires `summary`. A Cloud `correction` must omit both `summary` and `source`; local Brain does not support Timeline-free correction. The MCP facade and CLI discovery share Brain field definitions. CLI validation runs before Brain access or waiting for stdin.

`mmx --skill` remains the portable prose guide. It teaches the workflow; schema discovery supplies exact parameters for the installed version. User-only automatic-memory controls are deliberately omitted from Agent discovery, the Skill and MCP tools.

## Agent-assisted host selection

`mmx setup -agent` retains the `select_agent` step when `--agent` is omitted. Its additive `selectionMode: "multiple"` and `minSelections: 1` fields allow native multi-select UI where permitted, with conversation as fallback. Each choice has a stable `id` and a display `name`. Return selected IDs through comma-separated `--agent`, for example `codex,opencode`; labels are not command arguments. Use the current host by default and include other hosts only at the user's request. This response does not preselect installed agents. Workspace and Project selectors remain single-select, and Project creation still requires explicit consent.

`-agent` is the setup shortcut. Requested upgrades/recovery use `mmx update --yes --json`; read the portable guide with `mmx --skill` alone, not combined with `-agent` or `--json`.

## JSON errors

Add `--json` for structured command errors. `--non-interactive` and its exact `-agent` alias imply JSON. Success payloads remain compatible with earlier versions; they are not wrapped in a new envelope.

```json
{
  "status": "error",
  "error": "Version conflict or missing --expected-version. Read the current page before updating.",
  "code": "VERSION_CONFLICT",
  "retryable": false,
  "outcome": "not-started",
  "next": "Read the complete current page, reconcile changes and update using its returned version."
}
```

Errors exit with status 1; normal results and intermediate setup states such as `input_required` exit 0. Error JSON is written to stdout; diagnostics/progress, when present, use stderr. The legacy `error` string and setup `installed`, `stage`, `next` and recovery information are retained. The top-level failure handler also retains `installed: false` for compatibility; it is not an installation-health diagnosis.

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | Invalid CLI flags, required Brain fields, conditional arguments or stdin |
| `PROJECT_UNAVAILABLE` | The requested project path cannot be resolved |
| `BRAIN_UNBOUND` | No explicit Brain selection exists |
| `AUTH_REQUIRED` | CLI Cloud authorization is required |
| `VERSION_CONFLICT` | A local write's expected version differs from current content |
| `UPSTREAM_ERROR` | Cloud returned a tool error; `upstreamCode` retains its structured code if provided |
| `CLI_SUBPROCESS_FAILED` | The MCP facade's CLI process failed without a structured response |
| `WRITE_FAILED` / `COMMAND_FAILED` | Other failures; inspect the message and `next` |

Do not infer a specific cause by matching an English error message. Unknown upstream errors remain unknown. `retryable: false` means the Agent must not blindly repeat the call; it does not mean the user can never recover. In particular, `outcome: "unknown"` does not establish whether a write occurred. Read the target and reconcile before repeating creates, updates or Timeline appends. No mutation is automatically replayed.

`not-started` indicates the requested effect did not start at the reported validation/check point. Multi-step operations can retain an unknown outcome even when a later check failed. A failed post-write verification must not be reported as an unsaved write or as success.

Hook stdout uses the host's native schema, and `mcp serve` stdout is exclusively MCP protocol. Help, version and successful `--skill` output keep their text formats. The MCP `mindmux_brain` facade carries command error JSON in its error text content; original Cloud tools retain their native MCP result format.

## Delegation and recovery additions

`brain review` adds outcome `delegated`. It requires a reason; a parent review token is optional only for this outcome. The result has `reviewed: false`, `saved: false`, `maintenanceStatus`, and a new `reviewToken` when pending maintenance is usable. It does not start an agent or report a saved Page. Worker completion uses the existing review outcomes and token-bearing mutations.

`brain recover OPERATION_ID [--review-token TOKEN]` reads the existing target and local operation receipt, never replays a mutation, and reports `verified`, `content-matches`, `conflict`, `unknown` or `not-started`. Mutation errors add `operationId` and `recovery`; existing success payloads are preserved. Partial recall adds `partial: true` and stage/code/count warnings while retaining available current knowledge. Authentication, permission, binding and untyped upstream errors are never silently downgraded.

## Uninstall results

For a user-requested uninstall, inspect `mmx uninstall --dry-run --json` before changing anything. `--dry-run` and `--keep-cli` are uninstall-only flags. `--keep-cli` removes integrations across the same discovered scope as default uninstall; it is not a current-project-only switch. No Brain login or network recall is required. Non-interactive execution requires `--yes`; `--json` alone does not authorize removal.

Uninstall results include `status`, `packageRemoved`, `projects`, `skipped`, `warnings`, `installation`, `scope`, `preserved` and `next`. A project's result can contain `error`, `removed`, `restoredMcp` and a configuration `backup` path. In a preview it includes agents and a configuration fingerprint, not the configuration contents. These results include local paths; they are not the redacted `doctor --support` payload.

| Status | Exit | Meaning |
| --- | --- | --- |
| `preview` | 0 | Inspection passed; no changes made |
| `cancelled` | 0 | Confirmation declined; no changes made |
| `integrations-removed` | 0 | Cleanup completed with `--keep-cli`; executable retained |
| `uninstalled` | 0 | Cleanup completed and owning global package entry removal verified; `packageRemoved: true` |
| `manual` | 1 | Cleanup completed; original installer must remove the retained package |
| `blocked` | 1 | Inspection or cleanup failed; package was not removed; some projects may already be cleaned |
| `package-failed` | 1 | Integration cleanup completed, but package removal failed or could not be verified |

Operational errors can also use the regular error format above and exit 1. Do not infer full uninstall from a zero exit alone or rerun the now-removed CLI to verify it. Default uninstall keeps Brain data, bindings, login, runtime receipts and recovery backups. It does not find unrecorded projects, remove every CLI copy/global hook, delete Cloud data or revoke OAuth grants. See the [full uninstall guide](uninstall.md) for scope and manual recovery.

## Partial upgrade results

`mmx update --yes --json` can return `status: "updated"` after the package installation succeeds while some connections fail to refresh. Inspect `warnings` and every `refresh.projects` entry before reporting success. A nonzero refresh-child exit with a valid report retains the per-project results and adds `refresh.execution` with `succeeded: false`, an available exit code/signal, and `interrupted`. Even if every reported project says refreshed, an interrupted child is not a completed refresh. Empty, truncated or invalid reports are not presented as successful structured results; they produce recovery warnings instead. The offline refresh command itself continues to exit nonzero when it has warnings.

### Brain target selection

`mmx schema brain OPERATION` advertises `brainId` → `--brain-id` and optional
`server` → `--server` for every Brain operation. These select a Cloud target for
that operation without rebinding; `server` requires `brainId`. The facade uses
the same camelCase fields. Omission uses the confirmed project default. See
[default and explicit access, workspace routing and recovery](cloud.md#defaults-and-explicit-access).
Global MCP defaults require one client workspace root; workspace errors have
`WORKSPACE_REQUIRED`, `WORKSPACE_AMBIGUOUS`, `WORKSPACE_UNAVAILABLE` or
`WORKSPACE_CHANGED` codes and `outcome: not-started`. They must not cause a retry
against the server process's startup repository.

## Optional Skill discovery

`mmx skill status --json` returns a `skills` array, optionally filtered by agent and scope. Install, update and uninstall require a single agent and return the destination and state. Both `mmx skill guide [TOPIC]` and `mmx --skill` emit Markdown only. Inspect command metadata with `mmx schema skill install`.

Setup includes user registration by default. Carry `resumeFlags` and previous selections across steps. `--no-skill` persists an opt-out and `--with-skill` re-enables registration. A nonzero exit with `status: partial` and `installed: true` preserves the committed project. Read `skillResults` by agent and retry only failed registration. Actions include installed, registered, updated, unchanged, skipped (disabled, external or project), and failed. Use `mmx update -agent` for prompt-free updates. Confirm an available upgrade before adding `--yes`. Inspect `refresh.skillResults`, `refresh.restartRequired`, and warnings, or the equivalent top-level fields on offline refresh. Full uninstall previews include recorded Skills. See [the lifecycle guide](skills.md).
