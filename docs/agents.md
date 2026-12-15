# Agent behavior and limits

[Back to README](../README.md) · [Documentation](README.md)

For the source comparison and rationale behind the instruction structure, see [agent guidance research](agent-guidance-research.md).

### Read the CLI Skill

Run `mmx --skill` to print the bundled, self-contained usage guide as plain Markdown. An agent can read it before using MindMux, even outside a project or before login/setup. It covers binding, index-first navigation, confirmed writes, language, whole-Page updates, conditional hook reviews, and agent-assisted setup/upgrades. Use `mmx schema` and `mmx schema brain update` for offline machine-readable parameters; see the [machine interface](machine-interface.md). Human command help remains in `mmx --help` and `mmx update --help`.

The output contains no personal paths, credentials or fixed Brain binding. It performs no network access, writes no files, and does not install/register a Skill or alter `AGENTS.md`/`CLAUDE.md`. Use it by itself; `--json` and subcommands cannot be combined with it. An optional `--project PATH` is accepted but does not inspect that path. The Skill is shipped with the CLI version; upgrade the CLI to obtain revised guidance. Use [optional Skill discovery](skills.md) to register a lightweight entry separately. This does not replace lifecycle hooks or make unsupported hosts execute them.

Manual users can [pause automatic memory](setup.md#pause-automatic-memory-for-testing) while testing. Agents must not change automatic-memory settings unless explicitly requested. `brain status` exposes `automation.paused`: when true, skip proactive reads and writes and only perform explicitly requested Brain operations. Pausing invalidates outstanding review tokens; do not try to recover or complete old reviews.

### Lifecycle integration

| Agent | Session start | User request | End of turn |
| --- | --- | --- | --- |
| Claude Code | SessionStart context, including supported resume/compaction boundaries | UserPromptSubmit retrieval and injection | Stop records unverified completion; no continuation |
| Codex | SessionStart hook; restores active review after compaction | UserPromptSubmit recall and pre-answer review | Stop records completed/deferred/missed review; no continuation |
| OpenCode 2.x | Project plugin registers MCP | Current model request receives context from the latest user message | Agent reviews confirmed knowledge before finishing |
| Antigravity CLI | Project rules and eager MCP tool | Agent checks Brain status and retrieves relevant knowledge through MCP | Agent reviews confirmed knowledge before finishing |
| Cursor local agent | sessionStart base context | beforeSubmitPrompt retrieval; first preToolUse delivers relevant context | Stop records unverified completion; no follow-up |

Unified `setup` supports Claude Code, Codex, OpenCode 2.x, and Antigravity CLI. To install Cursor rules and hooks separately, first bind or initialize a Brain, then run:

```bash
mmx connect --agent cursor
mmx disconnect --agent cursor
```

Cursor's beforeSubmitPrompt hook is used for retrieval, not context injection. Its sessionStart hook is fire-and-forget, and preToolUse may run after the first tool's arguments have already been constructed. A turn with no tool calls depends on startup context and persistent rules. Cloud agent VMs are outside the supported scope of this local integration.

Hooks and rules encourage relevant reads and confirmed writes; configuration alone does not prove that an agent has used the knowledge. Claude Code and Codex use startup, prompt, and Stop hooks to supply MindMux guidance without adding project instruction files. The CLI does not run an additional LLM, read conversation transcripts, or automatically turn discussion into facts. Agents review memory before the final answer; Codex registers the result locally. Stop hooks only record review status: they never block the answer, force a model continuation, or repeat the final response when memory is missing or unavailable. No extra LLM is run by the CLI, and these mechanisms do not guarantee that every durable fact is captured.

Brain knowledge follows the user's working language: Chinese conversations produce Chinese Page titles, knowledge and human-authored timeline descriptions; English conversations produce English knowledge, unless the user requests otherwise. English CLI prompts and repository documentation do not set the knowledge language. IDs, commands, code, URLs and verbatim evidence are preserved.

Start each Page's current knowledge with one or two plain prose sentences stating what it records, the core conclusion and when to read it, before headings, dates, provenance or lists. Put the conclusion in the first sentence and keep it current when updating the body. The existing index extracts this opening; no summary field is added. For Codex and Claude Code, lifecycle hooks inject both the operating rules and CLI command usage; no MindMux content is added to `AGENTS.md` or `CLAUDE.md`. Cursor retains its managed rule file. Fixed guidance remains available when recall fails or no Brain is bound. Existing installations migrate with `mmx update --refresh-integrations`, `mmx setup`, or `mmx doctor --fix`; restart the host and review hook trust. Restart the MCP service to refresh its instructions. CLI writes preserve submitted text and do not translate or rewrite it automatically.

Codex hooks supply a review token scoped to the project, bound Brain, session and turn. The agent passes `--review-token TOKEN` to `brain create`, `update`, `append`, `archive` and `update-root`, then registers the final review:

```bash
mmx brain review --review-token TOKEN --outcome saved --reason "Saved and verified the confirmed decision"
mmx brain review --review-token TOKEN --outcome no-changes --reason "No new durable knowledge"
mmx brain review --review-token TOKEN --outcome already-covered --id PAGE_ID --reason "The existing Page covers this decision"
mmx brain review --review-token TOKEN --outcome deferred --reason "The Brain service is unavailable"
```

Use the actual token provided by the current hook. `saved` requires a successful mutation executed with that token and matching read-back versions of all recorded resources. Reading an arbitrary existing Page does not qualify as a saved write. `already-covered` checks that the referenced Page is readable; the agent remains responsible for assessing its relevance. `deferred` records a retryable deferral and allows the answer to finish without claiming that memory was saved. A successful retry before Stop can replace the deferral. Later token-bearing writes invalidate a registered review. Direct Cloud tool calls and writes without a token cannot supply verified-write evidence; use the CLI or `mindmux_brain` facade for this workflow.

The MCP equivalent uses `mindmux_brain` with `reviewToken` on mutations, followed by `operation: "review"`, `reviewToken`, `outcome`, `reason`, and `id` for `already-covered`. Review records are local metadata, never Brain Pages. Even a no-changes turn normally needs one local tool call. The review proves workflow completion, not that the agent's knowledge judgment is complete.

Review tokens expire after 24 hours and are invalidated when the active turn or binding changes, on interruption, and when Stop closes the turn. Exact completed-review retries are idempotent until the next turn or expiry. Missing session/turn identifiers disable token tracking with `review-unavailable` diagnostics rather than reusing a default session. Compaction restores the active token and registration state. Session locks serialize state updates and write verification. Auth and review locks carry a PID plus unique owner marker; a subsequent operation can recover a proven dead owner without removing a live or replacement owner. Unowned legacy auth/review locks are preserved because their owner cannot be established safely. Inspect them before taking manual action; do not blindly delete lock directories. Review state is ignored by Git and removed by `mmx clean`.

Upgrade existing Codex installations with `mmx connect --agent codex` or `mmx doctor --fix`, restart Codex and review `/hooks`. The managed installation also handles interruption to invalidate the active review. Claude Code and Cursor also finish without a forced Stop continuation; their memory completion remains unverified.

Asynchronous hooks capture the binding and review generation that started the request. Review creation and Stop/Interrupt mutations revalidate those expectations while holding the session lock; context/cache/receipt delivery also checks that the captured generation is still current. A superseded turn, changed/unreadable binding, or interruption suppresses late output rather than supplying obsolete knowledge or invalid tokens. Already-delivered host context cannot be recalled by the CLI.

Codex Interrupt handlers use a three-second timeout to match the host limit; other managed Codex and Claude Code handlers retain ten seconds. Existing configurations can be refreshed with `mmx update --refresh-integrations`, then restart Codex and review `/hooks`. See the [official hook limits](https://learn.chatgpt.com/docs/hooks#interrupt).

`doctor` checks files, executable paths, and recent hook receipts:

- `retrieved`: retrieval completed, awaiting delivery.
- `emitted`: context returned through the hook protocol; adoption by the model is not established. `pageIds` lists bodies actually included in the output, `retrievedPageIds` lists bodies fetched before budgeting, and `bytes` measures the final context including guidance.
- `review-missed`: Codex ended without a review receipt; the answer was allowed through.
- `review-deferred`: the agent reported a persistence failure; no successful save is claimed.
- `review-unverified`: another agent finished; no verified receipt is available.
- `review-registered` / `review-completed`: a local review was registered / accepted by Stop.
- `review-failed`: review or persistence failed. No claim of saved memory is made. Old installations may still have `review-requested` / `recovery-exhausted` receipts.
- `review-unavailable` / `review-expired` / `review-aborted`: enforcement lacks a valid active turn, the token expired, or the turn was interrupted.
- `error` / `timeout`: recall failed or its budget expired. Cloud hook work shares a 6.5-second cancellation budget with at most 200 ms spent waiting for a credential commit; normal Cloud requests and refresh HTTP requests do not hold the authentication lock; the one-shot hook command selects a fallback at eight seconds of process uptime if work is still pending. It exits after flushing one JSON response, even if a cancelled TLS connection remains open. A nine-second cutoff covers a stalled output pipe before the ten-second host deadline. Failure output retains the current review token when available, and the task continues without switching Brains. Explicit credential-changing commands retain their longer lock wait. See [Cloud authentication](cloud.md) for concurrency and recovery behavior.

For customer reports, run `mmx doctor --support` in the affected project after upgrading. It is local, read-only, requires no Cloud login, and always emits JSON. Its allowlisted fields contain CLI/Node/platform versions, integration booleans, recent hook event/status/time/duration/byte counts, and auth/review/reset-gate lock state and age. It omits prompts, Brain content and IDs, account names, filesystem paths, remote URLs, tokens, commands, and arbitrary error text. Run `codex --version` (or `claude --version`) separately for the affected host. Do not send auth files, full project configuration or transcripts. `--support` cannot be combined with `--online` or `--fix`; use those separately when needed. Latest receipts are not a complete event history, and a healthy connection now does not establish what happened earlier.

Retrieval starts with the Brain index: Page IDs, titles, summaries, categories, lifecycle states and tags, plus root-page navigation. The hook receives a bounded preview of complete index rows, with an explicit `brain index` instruction when rows are omitted; there is no fixed 20-page cutoff. Keyword retrieval supplements this directory with up to three active Page bodies and two core roots within a bounded UTF-8 budget. Codex and Claude Code reserve space for operating rules and active review instructions, then prioritize matched Page bodies and allocate the remaining budget to complete index rows with an explicit directory-read hint; normal hook context is kept below the host inline-context limit. The full CLI command prefix is shown once and reused by the review-command suffix. If extreme installation paths make the fixed guidance too large, the hook emits explicit bound-MCP guidance within 9,500 bytes instead of truncating executable paths or tokens; without a bound MCP tool, the user task continues without fabricated Brain operations. A zero-length `pageIds` means no Page body was selected, not that the index is empty. The agent should read relevant Pages identified from the index even when keyword matching returns nothing. Local and Cloud full-text matches remain candidates even when their short summaries do not repeat the query. Vector retrieval and semantic reranking are not implemented.

`brain index` returns a current active-page navigation view as `body`, structured `pages`, `rootPages`, and `count`. Local reads report whether the actual `brain/index.md` file is present. That canonical brain.md file may contain explicitly labeled draft/archived entries; its raw contents are not exposed through the active index API or hooks. Local `brain reindex` uses brain.md's generator to rebuild that file. Page writes continue to maintain the local index through brain.md.

Cloud reads use `read_brain_index`; `reindex_brain` regenerates and persists a derived Markdown snapshot. Reads expose saved snapshot cursor/staleness metadata, never obsolete snapshot text. The main `body` is generated from current source Pages so a saved snapshot never overrides current truth. Indexes are generated documents: edit source Pages, then regenerate rather than supplying arbitrary index text. The Cloud service needs migration `0028_brain_indexes.sql` and the updated MCP server before the new Cloud index tools are available. For an older Cloud server without `read_brain_index`, the CLI builds the same navigation view from Cloud `list_pages` and `list_root_pages`, retaining summaries and marking `source: page-list-compatibility`. A failed supported index read is propagated; no local Brain fallback occurs.

Raw user prompts are not persisted. Session retrieval caches under `.mindmux/cli/sessions/` contain Brain content and are ignored by Git, with mode `0600`. Pending Cursor delivery expires after ten minutes; changing a binding invalidates reuse. Historical cache cleanup is manual.

Hook registration and migration of legacy instruction blocks are idempotent. Codex and Claude Code hooks cover compatible, enabled and trusted main sessions; child agents, disabled hooks, forced termination and host failures are not guaranteed. Disconnect removes owned entries while preserving user content, Brain data, other hooks, and skills. Before uninstalling the CLI executable, follow the [full uninstall guide](uninstall.md) to remove hooks and setup-managed MCP launchers in every project/worktree. Malformed configuration or markers cause an error rather than being overwritten. `doctor` reports recognized duplicate brain.md integrations; use the original installer to remove older hooks or global skills when replacing them.

### Optional native memory maintenance

The main agent chooses direct maintenance or a native subagent when the work is substantial and independent. The CLI never starts `claude -p`, `codex exec` or another model process; no fixed delegation is required. Pass confirmed conclusions, sources, exact project binding and relevant Page IDs to a chosen worker, not guesses or an unrelated conversation.

`brain review --outcome delegated --reason "..."` registers local pending maintenance and returns a separate `reviewToken`. Include the parent's `--review-token` if supplied; otherwise a standalone handoff is supported. Decide before token-bearing parent writes: a parent review with writes or a recorded failure cannot delegate; continue direct maintenance/recovery without dropping its token to bypass the restriction. This registration starts no worker and is not proof of saving. A native worker uses the handed-off token (even though it was not supplied by a hook) for mutations and its final `saved`, `no-changes`, `already-covered` or `deferred` review. It must not delegate recursively. The token lasts 15 minutes, survives the parent's normal Stop/new turn, and is invalidated by pause/resume, binding changes, expiry and an explicit interruption of its linked parent turn. Standalone handoffs cannot detect arbitrary host termination; native worker cancellation remains the host’s responsibility. Completed worker tokens cannot authorize later writes. `mmx status` reports maintenance separately from verified saves: all active tasks and up to five recent finished tasks. JSON includes non-secret task IDs and creation times for correlation; text output groups counts by status. These tokens are workflow metadata, never extra Cloud authorization.

Codex parent Stop records `review-delegated` without a continuation; it does not call pending work saved. Existing direct writes and no-changes reviews continue to work. Native-host tool availability, permissions and execution still require actual-host verification.

### Partial recall

The current index is required. Optional keyword searches, individual Page reads and root reads can fail independently on recognized temporary transport/server failures; other successfully retrieved current knowledge is retained. Roots run after matched Pages, and optional requests are skipped when the remaining Hook budget is exhausted. The returned context and JSON mark partial recall and identify failed/skipped stages without persisting prompt/body diagnostics. Authentication, permission, binding and unknown legacy tool errors fail closed, even if siblings succeeded. No vector retrieval, explain command, additional model or Cloud-to-local fallback is introduced. Explicit Page reads continue to fail normally.

### Updating current knowledge

Hook guidance, Cursor rules and MCP instructions require whole-Page replacement when current facts or requirements change. Read the full Page, preserve unrelated content, and remove obsolete claims from its current body. A Timeline note alone does not update knowledge.

Use `--change-kind substantive --summary "Why it changed"` for durable changes (the type is the default for older commands). For Cloud typos, formatting or erroneous initial content, use `--change-kind correction` without `--summary`/`--source`; it preserves the Timeline. Local brain.md updates still require a summary and record a Timeline entry. Use `append` only for independent evidence or events. The `mindmux_brain` tool exposes the same choice as `changeKind`.

After updating the CLI, rerun `mmx connect --agent codex` or `mmx connect --agent claude-code` to migrate legacy instruction blocks and refresh hooks, then restart the MCP service. Hooks use the installed CLI's current recall guidance. No reset or Cloud data cleanup is needed.
