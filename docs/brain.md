# Brain and MCP commands

[Back to README](../README.md) · [Documentation](README.md)

Brain commands return JSON by default.

```bash
mmx brain status
mmx brain index                    # Read the generated active-page index and root navigation.
mmx brain reindex                  # Rebuild the derived index; requires write access.
mmx brain list
mmx brain search 'authentication'
mmx brain recall 'implement authentication'
mmx brain read auth-pkce

cat decision.md | mmx brain create \
  --id auth-pkce --title 'Use OAuth PKCE for authentication' \
  --category decision --source 'Confirmed in the design review'

cat revised.md | mmx brain update auth-pkce \
  --expected-version <version-from-read> --change-kind substantive \
  --summary 'Restrict the callback to loopback' --source 'Design review'

# Cloud-only correction: replace erroneous content without adding a Timeline entry.
cat corrected.md | mmx brain update auth-pkce \
  --expected-version <version-from-read> --change-kind correction

mmx brain append auth-pkce --kind evidence --summary 'Interoperability verified' --source 'Test report'
mmx brain archive auth-pkce
mmx brain roots
mmx brain read-root architecture
cat architecture.md | mmx brain update-root architecture --expected-version <version-from-read>
```

Read the current version before updating. Local versions are file SHA-256 hashes; Cloud versions are positive server-side integers. Conflicts are not overwritten or retried automatically. For a new root, pass `--expected-version new`; existing roots require their current version.

Page categories match brain.md's six-category contract: `project`, `concept`, `decision`, `person`, `organization`, `reference`.

Root bodies must start with an authored Markdown H1 (`# Title`, 1–200 characters), followed by meaningful content. The heading supplies the title, and Roots have no Page Timeline. This differs from ordinary Page content, whose opening prose supplies its summary. A local historical Root without a stored H1 can reuse its frontmatter title once; after migration it must include the H1 on every write. CLI and facade format validation runs before mutation or Cloud connection and reports `INVALID_ARGUMENT` with `outcome: not-started`, without a recovery receipt.

Root preflight content stays attached to the binding generation that produced it. A binding change between preflight and writing, including switching away and back, rejects the operation with `BINDING_CHANGED` instead of sending captured content to the new target.

`update` replaces the entire current Page body; read the full Page first and preserve unrelated content. When a requirement is removed or reversed, remove it from current content rather than only adding a conflicting Timeline note. `append` is for independent evidence or events that do not change current content.

`--change-kind substantive` is the default, preserving existing commands, and requires `--summary` (with optional `--source`). The content replacement and one Timeline entry are atomic. Cloud `--change-kind correction` is for typos, formatting or erroneous initial content: omit both `--summary` and `--source`; the Timeline is unchanged. Invalid combinations fail without an update request. Local brain.md does not support Timeline-free correction: use the default update with a concise correction summary.

Local creation reuses brain.md's `create-page` and `update-truth` steps. An interruption between them may leave an empty page; read it and complete it with `update`. Atomic truth/timeline updates are provided by brain.md. The CLI's local write lock coordinates only this CLI, not other programs invoking `brain` directly.

Choose local mode explicitly:

```bash
mmx init --local
mmx brain bind --local
```

### Low-level MCP access

```bash
mmx mcp tools
mmx mcp call TOOL --args '{"key":"value"}'
mmx --project PATH mcp serve
```

`mcp call` exposes the full Cloud MCP tool surface, including destructive tools. Supply all arguments, including the correct Brain ID: this low-level command does not inject the project binding. Use `brain` commands for ordinary operations against the selected Brain.

`mcp serve` is a stdio service launched by the host, with no network listener. It shares CLI credentials and conditional credential commits; normal Cloud requests and refresh HTTP requests do not hold an authentication lock. In Cloud mode it proxies the account's tools and results. Tools that accept `brainId` use the confirmed project default when omitted and pass explicit IDs to Cloud without rebinding. Authorization remains server-side. A global connection without `--project` requires a unique client workspace for default access; it never infers the default from process startup cwd. See [Cloud routing and migration](cloud.md#defaults-and-explicit-access). Account-level tools such as Workspace discovery and Project creation retain their original arguments and server-side permissions; project binding is not an account permission sandbox.

The additional `mindmux_brain` tool supports local and Cloud status, index, reindex, list, search, recall, read, create, update, append, archive, roots, read-root, update-root, and review operations. Bodies pass through stdin without shell interpolation. Cloud `isError`, content, and structured content are preserved. Restart the MCP service after changing a binding.

For `mindmux_brain` updates, use `changeKind: "substantive"` with `summary`, or Cloud `changeKind: "correction"` without `summary`/`source`. `body` is always the complete replacement content and `expectedVersion` is the string version returned by `read`. Omitting `changeKind` keeps the default substantive behavior. Raw `update_compiled_truth` calls use Cloud field names (`compiledTruth`, numeric `expectedVersion`, and `timelineEntry` for substantive updates).

## Recovering failed writes

Page/root mutations record a local operation ID, target binding, intent hashes and acknowledgment/verification state in ignored `.mindmux/cli/writes/`. Successful response payloads remain unchanged. Each write is read back; versions and applicable submitted-content/metadata checks must match. Records contain hashes rather than submitted bodies or conversations and are removed by `mmx clean`.

When a mutation fails, structured errors expose `operationId`, `recovery` and `next`. Plain-text errors also print the recovery command. Inspect it with:

```sh
mmx brain recover OPERATION_ID
```

Recovery only reads Brain data and updates the local receipt; it never replays a mutation. An acknowledged write can become `verified` after its read-back service recovers. A lost write response may produce `content-matches`; matching desired content is not proof that this request committed, so it remains an unknown outcome. Append recovery cannot infer success from similar Timeline text. `conflict`, `unknown` and `not-started` require reconciling current content before another write. Changed default bindings are rejected for default operations. Explicit operations must recover with the original `--brain-id`, endpoint and metadata project shown in the error command.

During a still-active original review, adding `--review-token ORIGINAL_TOKEN` can register a recovered acknowledged proof and clear only that operation's failure. Recovering an older success never clears a newer unknown write on the same Page. A different or closed token cannot claim the operation. The MCP facade supports `operation: "recover"`, `operationId`, and optional `reviewToken`. Neither recovery nor mutation handling automatically repeats a failed write; server-side idempotency is not assumed.
