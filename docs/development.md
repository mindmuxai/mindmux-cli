# Development and verification

[Back to README](../README.md) · [Documentation](README.md)

```bash
npm ci
npm run check
npm run demo
npm pack --dry-run
```

The automated suite uses temporary projects, real MCP SDK transports, and a mock OAuth server. It covers local lifecycle operations, optimistic concurrency, binding isolation, setup rollback, configuration preservation, hook schemas, caching, PKCE, process interruption, and the `mmx` compatibility entry point. Chinese fixture text intentionally tests multilingual retrieval and byte preservation.

The local demo writes `.demo/report.md` and `.demo/latest.json`. It simulates hook delivery without production access or launching an agent model.

An opt-in integration script is available after login:

```bash
node scripts/verify-live.mjs --workspace-id <workspace-id> --confirm --output artifacts/live-run
```

This script writes to a dedicated test Project in the explicitly selected Workspace. It reuses a saved manifest, creates fresh test pages on each run, exercises Cloud operations and installed hook commands, and preserves reports and project data. A disposable page is deleted as part of the test. It does not launch a real agent model and never runs under `npm test`.

Production test reports, credentials, local project configuration, demo output, and generated artifacts are excluded from this repository. Hook protocol tests do not establish model adoption; assess that separately with actual agent sessions. Cursor model sessions and additional provider configurations remain future validation work.

For an authorized existing Cloud test Brain, exercise partial recall, read-back recovery, lost mutation responses and cross-turn maintenance receipts with:

```sh
node scripts/verify-resilient.mjs --brain-id <authorized-test-brain-id> --output artifacts/resilient-live --confirm
```

This creates and archives only uniquely named test Pages in that Brain. A local MCP fault proxy rejects every other Brain and mutations of pre-existing Pages, then injects failures around real upstream operations. Results and local operation receipts remain under the ignored output directory. It creates no Workspace/Project and launches no model. Native subagent execution is a separate opt-in actual-host test; protocol tests alone do not establish host behavior.

## Isolated package-upgrade regression

```sh
node scripts/verify-update.mjs          # npm and pnpm
node scripts/verify-update.mjs npm      # one installer
```

This opt-in network test installs the published 0.1.11 legacy CLI, packs the current source as synthetic candidate versions, and exercises the legacy updater using real global installs in temporary prefixes. It verifies that a failed isolated first candidate preserves legacy entrypoints, forwards the published updater’s real 30-second refresh timeout, and migrates six projects, including a real Git worktree, deletes retired CLI/Node paths, upgrades externally without refresh, removes the external package, and verifies hooks/MCP with an empty PATH before an offline runtime resync. It preserves reports under the printed temporary directory. It never uninstalls the user's CLI, changes host trust or writes Cloud Brain data. Synthetic version numbers are test labels, not published releases.

The upgrade regression checks automatic user discovery, opt-out retention, offline guides and missing project references. Before shipping changed Skill files, append a release with SHA-256 hashes to `docs/agent/skill-manifest.json`, bump its revision, retain previous releases and run `node scripts/check-skill.mjs origin/main`. See [Skill lifecycle](skills.md).
