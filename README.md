```
    🔧
   /|\
  / | \
 /  |  \
/___🤖__\
```

# pi-tools

> Power tools for [pi](https://github.com/mariozechner/pi-coding-agent). Clone repos and tear them apart. Run autonomous background loops. Lease secrets safely. Quit when you want to quit.

## Install

```bash
# install dependencies
curl -sL https://raw.githubusercontent.com/joelhooks/pi-tools/main/setup.sh | bash

# install extensions
pi install git:github.com/joelhooks/pi-tools
pi config  # enable/disable individual extensions
```

## Extensions

| Extension           | What                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `repo-autopsy` 🔬   | Clone GitHub repos and inspect their files, structure, and dependencies                              |
| `secrets` 🛡️        | Lease secrets with TTLs via [agent-secrets](https://github.com/joelhooks/agent-secrets) — status, revoke, audit |
| `session-reader` 📖 | Flowing recall plus bounded Pi/Claude/Codex/Cursor/Grok/OpenCode transcript evidence                                            |
| `skill-shortcut` ⚡ | `$skill-name` autocomplete shortcut for `/skill:skill-name`                                                                     |
| `aliases` 🚪        | `/quit` and `/q` → `/exit`                                                                                                      |
| `linear-tracker` 🔒 | Resolve project-local issue tracker policy and safely publish Linear issues with verified readback                              |
| `shortlink-qr` 🔗   | Create joel.dev shortlinks, generate HiDPI QR PNG/SVG assets, push via ShitRat, and record local Brain resources                |

The herdr turn-ping extension and wait CLI now live in [joelhooks/herdr-pings](https://github.com/joelhooks/herdr-pings).

## repo-autopsy

Repo analysis tools clone into `~/.repo-autopsy` for cacheable inspection.

Tools: `repo_clone`, `repo_structure`, `repo_search`, `repo_deps`, `repo_file`, `repo_find`

This repo keeps the current Pi source mirrored at `.agent_sources/github.com/earendil-works/pi-mono` for SDK receipts.

## linear-tracker

Project-local issue tracker resolver for agents that want to publish PRDs/issues. Linear is only allowed when local policy says Linear, a team association exists, and auth is available. Global MCP/auth is capability, not routing.

Tools:

- `linear_tracker_resolve` — reads nearest project policy and returns `linear_direct`, `linear_mcp`, `payload_only`, `not_linear`, or `unknown`
- `linear_tracker_create_issue` — creates one Linear issue via direct API auth and verifies readback
- `linear_tracker_create_issues` — creates dependency-ordered issue batches and verifies each created issue
- `linear_tracker_get_issue` — fetches an issue for readback verification

Policy lives in `AGENTS.md`, `CLAUDE.md`, `docs/agents/issue-tracker.md`, or `.pi/settings.json`.

## session-reader

`session-reader` separates semantic recall from raw evidence. `flowing_recall` returns the canonical reflection, observation, and curated-page lanes. Native adapters then read bounded Pi, Claude, Codex, Cursor, Grok, and OpenCode sessions only when exact transcript evidence is needed. `joelclaw` owns flowing recall; native transcript stores remain immutable evidence.

Use `/skill:session-search` for the operating workflow.

Primary Pi tools:

- `flowing_recall` — explicit project/workstream recall with three separate lanes
- `session_search` — compatibility-only search for explicit native evidence, never semantic recall
- `session_capture_status` — verify native adapters and Pi/Claude/Codex delivery state
- `session_context` — bounded extraction for a session id or transcript path
- `session_inspect` — deterministic line inspection around a regex
- `session_chunks` — compact chunk search with safety caps

The read-only surface is available through MCP. Executor is the preferred catalog and Code Mode owner. Pi calls one `executor_execute` tool. Executor starts with recall. If recall reports `No projection head`, it calls `discover_scopes` and retries recall with one returned exact pair instead of guessing or searching transcripts. Native evidence search requires the signed receipt from a successful recall.

`pi-session-recall-mcp-http` serves Streamable HTTP for Executor. It:

- binds only to `127.0.0.1`;
- requires a bearer token of at least 32 bytes;
- returns no query or body data from `/healthz`;
- creates a stateless MCP transport for each request;
- exposes only read-only, idempotent tools.

```bash
SESSION_RECALL_MCP_TOKEN="$(secrets lease session_recall_mcp_bearer_token --ttl 1h)" \
  pi-session-recall-mcp-http
```

After adding `session_recall_mcp_bearer_token` to agent-secrets, explicitly install the user service from a clean release. On macOS this loads a LaunchAgent. On Linux it requires a running systemd user manager and enables the user unit only after the local health check passes. Checking out or installing the Pi package does not activate the service.

```bash
session-reader/install-executor-memory-service.sh install /absolute/path/to/clean/pi-tools-release
curl --fail --silent http://127.0.0.1:4792/healthz
```

On Linux, inspect the service with `systemctl --user status com.joel.session-recall-mcp.service` and its logs with `journalctl --user -u com.joel.session-recall-mcp.service`. On either platform, run the installer with `uninstall` to stop the service and remove its managed files.

For a local Executor that needs this integration, register `http://127.0.0.1:4792/mcp` as a remote Streamable HTTP integration. Use Executor's credential handoff for the `Authorization: Bearer` value. Never put the token in a prompt, shell argv, source file, shared MCP config, or Executor integration metadata.

### Root-owned scope discovery release

Production scope discovery trusts only this exact parallel release:

```text
/Library/Application Support/JoelClaw/flowing-memory/releases/20260827-05d92ead-scope-v1
```

The adapter fails before credential lease until that hierarchy exists with uid `0`, immutable `0555` directories, a `0444` manifest, and a `0555` executable. It never falls back to the user-owned release under `~/.joelclaw`.

After the release and this consumer have passed review, the root-copy operator can install the already-reviewed source release. Do not run this during build or review:

```bash
sudo session-reader/install-scope-discovery-release.sh \
  /absolute/path/to/reviewed/20260827-05d92ead-scope-v1
```

The installer leaves the user release in place, verifies the source and staged copy, and creates the root-owned release without changing the active flowing-memory host release. Its immutable inputs are:

- manifest SHA-256 `a5d2a737c7dd558ff3e3566646b85d43c2ce5514dee17c4bb09405b79ffcb998`, 349 bytes;
- source commit `05d92eadb5091113c5fc648e95ced36eb5fb8f39` from that pinned manifest;
- artifact SHA-256 `62922264b9f27df3ad9c18c095dabf3dd55477859522739ee396b7de78b3b6cf`, 74,988,002 bytes.

After installation, restart the user LaunchAgent and run the read-only scope-discovery canary. A failed hierarchy, owner, mode, size, source, or digest proof remains a hard `scope-discovery-unavailable` result.

`pi-session-recall-mcp` remains the stdio rollback path. Do not run both transports as active catalog owners.

MCP tools: `recall`, `discover_scopes`, `drill_down_session_evidence`, `inspect_session`, `expand_session`, `session_context`, `drill_down_session_chunks`, and `memory_skill`.

`discover_scopes` accepts optional bounded `project_hint` and `workstream_hint`, a limit from 1 through 50 (default 10), and a required non-empty unique `allowed_privacy` grant. It returns semantic scope metadata, not raw evidence, so it neither requires nor mints an evidence receipt. Hints and the typed query travel only over child stdin. The adapter executes only the consumer-pinned standalone under the root-owned immutable hierarchy, re-proves every managed directory plus exact manifest and artifact owner, type, mode, size, identity, source, and digest before credential lease and immediately before spawn, leases only `flowing_memory_runtime_database_url` through the canonical secrets CLI, rejects any producer stderr byte, and gives the child a minimal environment.

`recall` requires an exact persisted project/workstream scope and returns a process-bound evidence receipt. The two drill-down tools reject calls without a valid receipt, cap native scans at 200 files, and never act as initial memory search.

Still removed:

- background reader-agent spawning

The native reader stays local-only because the current `joelclaw sessions` CLI accepts query text only in argv. Do not route private search text through that contract. Flowing recall uses the typed stdin request boundary.

Pi `session_chunks` wrapper safety defaults:

- defaults to `limit: 5`, `context_before: 0`, `context_after: 0`
- caps requests at `limit: 10` and context `2` unless `allow_large_output: true`
- returns compact markdown by default; raw JSON requires `compact: false` plus `allow_large_output: true`
- excludes current-session matches by default when Pi exposes the current session id/file; pass `exclude_current: false` to include them intentionally

Use direct `joelclaw session chunks` only when you really want the raw CLI behavior.

## shortlink-qr

Create stage/demo shortlinks with QR assets and a local Brain resource entry.

```ts
shortlink_qr({
  slug: "cascadia-viv",
  url: "https://x.com/Vtrivedy10/status/2031408954517971368",
  title: "Viv harness engineering article",
  push: true,
  background: "transparent",
});
```

Outputs:

- friendly `https://joel.dev/<slug>` shortlink
- native 1500×1500 QR PNG and SVG under `resources/qr/`
- PNG copied to the macOS clipboard
- optional ShitRat commit to `joelhooks/joel-dev-link-shortener`
- `.brain/resources/shortlinks.svx` resource-list entry with a pi-notes/portless URL when available

Backgrounds: `transparent` (default), `white`, or `black` (white QR code on black).

Command shortcut:

```bash
/shortlink-qr cascadia-viv https://example.com
```

## secrets

`secrets_exec` leases named secrets into one child process's environment. Values stay in memory and never become tool results or env files. Read credentials from the environment inside the command, not from a preceding lease call.

```text
secrets_exec {"env":{"SLACK_BOT_TOKEN":"slack_bot_token"},"command":["node","scripts/slack-task.mjs"],"ttl":"30m","timeout_seconds":120}
```

`env` maps environment variable names (`^[A-Z_][A-Z0-9_]{0,63}$`) to secret names (`^[A-Za-z0-9._:-]{1,128}$`). `command` is a non-empty argv array, never a shell string. Optional `cwd` selects the child's directory. TTLs match `^\d+[smh]$`, default `1h`. Leases use client ID `pi-agent`. Each lease has a 10-second deadline. The child timeout defaults to 120 seconds, must be positive, and cannot exceed 1800 seconds. Validation finishes before any process starts. The child inherits the parent environment with the requested variables merged in.

The CLI and child run directly with literal argv, without a shell. If a shell is necessary, request it explicitly: `"command":["bash","-lc","node scripts/task.mjs"]`. **Shell scripts can leak credentials if they echo, transform, persist or transmit them.** Only run trusted commands. This is output hygiene, not a sandbox: the child and its descendants can access the injected values and write files or contact services.

Both stdout and stderr are redacted before capture, including matches split across chunks. Matching covers raw values, URL/form encoding, JSON escaping, base64 (padded and unpadded), and base64url. Matches become equal-length `*` masks so removal cannot join fragments into another value. Deliberate transforms such as reversing a string or hashing it, arbitrary alternative encodings, partial echoes, and external writes are **not caught**. Avoid printing credentials even with redaction enabled.

Results include `exit_code`, `signal`, `duration_ms`, `injected_vars` (names only), `stdout`, `stderr`, and `truncated`. Combined output is capped at 50 KB with an explicit truncation note. The cap applies to captured output, not JSON escaping or metadata. A timeout kills the owned process group on POSIX and returns partial redacted output. Windows kills the direct child only.

Failures have three lines: `secrets_exec failed: …`, `Why: …`, and an exact `Next: …` repair hint. Lease failures name the variable and secret but withhold untrusted diagnostics. Unknown failures point to `secrets_audit {"tail": 5}` and `secrets_status {}`. Missing executables give `Next: bash: which <cmd>`. Non-zero exits and signals are command results, not tool failures: they use `secrets_exec exited: …`, include the redacted result on the `Why:` line, and tell the agent to inspect that output before retrying. Timeout results use the same three-line shape and include partial output.

`secrets_lease` is retired. It never starts a lease or returns a value. Existing callers receive exactly three lines, with the requested name and a suggested environment variable:

```text
secrets_lease no longer returns values: they land in transcripts.
Why: secrets now run through secrets_exec, which injects them into one command's environment.
Next: secrets_exec {"env":{"SLACK_BOT_TOKEN":"slack_bot_token"},"command":["<cmd>","..."]}
```

Tools: `secrets_exec`, `secrets_lease` (migration instructions only), `secrets_status`, `secrets_revoke`, `secrets_audit`. Status, revoke and audit are unchanged.

Requires [agent-secrets](https://github.com/joelhooks/agent-secrets) daemon running.

## License

MIT
