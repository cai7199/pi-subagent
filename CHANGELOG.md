# Changelog

## 0.1.22 — 2026-12-28

### Changed

- Two in-package type-only circular imports split into independent leaf modules: `Runner` → `runner-types.ts` (breaks deps-guard↔acl-lease) and `WorkerSpawnPlan` → `spawn-plan.ts` (breaks rpc↔lowpriv-runtime); original export surfaces preserved via re-exports.
- The duplicated `isRecord` helper now lives in the shared `extensions/lib/record.ts` (bundled with the package); `net-policy.ts` imports it instead of carrying a private copy — semantics byte-identical to the old one.

## 0.1.21 — 2026-12-28

### Fixed

- Bundled `agents/reviewer.md` sample migrated to the on-demand skill channel: `skill-latch` added to `extensions`, `skill_search` added to `tools`, the deprecated `skills:` line removed, and the Method line now points at `skill_search` instead of a no-longer-existent available-skills list. Deployments without a user-level reviewer override no longer dispatch with a deprecation warning, zero skill access and an unsatisfiable prompt instruction.
- Pinned the implicit coupling between the lowpriv ACL path and the `SUBAGENT_SKILL_LIB` env path: both call sites of `skillLibraryRoots` (lowpriv-runtime.ts and skill-lib.ts) now carry a comment requiring them to stay on the same default options.

## 0.1.20 — 2026-12-28

### Added

- `skill_search`: on-demand skill discovery for subagents — registered only under the `SUBAGENT=1` spawn marker, zero change on the main-agent prompt surface. Spawn now pushes `--no-skills` unconditionally and injects a one-line JSON library-root manifest (`SUBAGENT_SKILL_LIB`) so children search the parent's whole skill library; zero hits point at `ask_parent`.

### Changed

- The agent-md `skills:` key is a silent no-op replaced by a one-line deprecation warning (old mds keep parsing without error).
- The root manifest aligns with pi 1.12's default skill roots and carries each parent package's `skills` filter patterns, so `!`-excluded skills (e.g. `!pi-lens-write-*`) stay invisible to children.
- Builtin `worker` roster ships the channel (`skill-latch` extension + `skill_search` tool); shared skill helpers moved to `skill-lib.ts` (pure fs/path) to keep typebox out of bare-node tests.

## 0.1.19 — 2026-12-27

### Changed

- `patchChanges(patchFile, { content: false })` skips storing added/removed line text for callers that only need paths/counts (merge-op path selection, prune classification, non-worker receipts); default keeps content for promptSurfaces.
- `subagent_ops` task-id resolution computes `knownTaskIds()` once per handler and passes it to `opTaskId`/`noTaskText`; `locateTask` caches the discovered task dir (revalidated against meta, invalidated when gone).
- `writePresenceEntry` is now async only (sync export removed; heartbeat path was already async).

## 0.1.18 — 2026-12-27

### Changed

- deps-guard caches its dependency-tree scan per process for 5 minutes (notice is advisory, not a security boundary), so spawn and crash-retry no longer rescan every package synchronously; `clearDepsScanCache()` exposed for tests.
- `netDenialNotice` reads only the tail of the denials log (latest `limit` samples instead of the oldest); total is reported as `≥N` when truncated, and the tail reader now ignores the trailing newline's empty slot.
- Agent docs: extension tool `tools:`/`extensions:` naming rule now lives in the frontmatter key docs (`agents.ts`); worker scratch path wording fixed; reviewer.md "established checks" made concrete; worker skill-latch comment trimmed to the reason only.

## 0.1.17 — 2026-12-27

### Fixed

- Rewrote the `/subagent-setup` skip note to state the dispatch-time consequence, verified with three live explorer dispatches (all fell back, none ran in the AppContainer): when the subagent's target directory or tooling dependency tree sits on a drive without access control, `decideIsolation` refuses the whole low-priv path and dispatch falls back to the built-in text gate — so no sandbox exists and that drive's files are readable as-is, not "invisible in the sandbox" as the old note claimed.

## 0.1.16 — 2026-12-27

### Changed

- Low-privilege isolation setup skips non-NTFS drive roots up front: exFAT/fat32 volumes have no security descriptor, so their icacls grants are replaced by a `SETUP_SKIP=<root>|<fs>` marker instead of a stall (the grant would report success without persisting and could block for minutes behind the UAC prompt).
- Repeat runs need no UAC prompts: drive roots that already carry the AppContainer grant are detected via .NET ACL read and skipped; elevated icacls calls run under a per-root watchdog (45 s read / 150 s write grant) that kills the stuck process instead of blocking, and the setup timeout default is 300 s.
- `/subagent-setup` result lines now carry the parsed markers: a note listing drives without access control (their pre-existing files stay invisible to the low-priv sandbox) and a translated failure reason (UAC denial, grant timeout, bridge compile, loopback rule).

## 0.1.15 — 2026-12-24

### Changed

- `subagent` and `subagent_ops` are registered as codemode-only tools in the shared `subagent` namespace, with behavior rules moved to extension-level prompt guidelines; `session_start` drops stale active declarations left by `/reload` in older sessions.
- Repeated `subagent_ops status` calls are throttled: an unchanged second call within 30 seconds returns a warning, and a third consecutive call without another tool call, run start, or new input is refused with `isError` explaining it is not a tool failure.
- `brief.start` entries are explicitly pure paths (`file`, `file:line`, `file:line-line`); a path followed by prose is rejected with a message naming the entry and asking to move the description to `scope`/`context`.
- Agent prompts and built-in allowlists use pi-lens 4.8 codemode tools and `context-manager` (`compress`, `acp_context`) instead of billion-context.
- Shared path and host helpers align with Pi 1.11 file-tool path resolution and tool-loadout types; billion-context sandbox allowances are removed.

## 0.1.14 — 2026-12-21

### Changed

- `office-docx` is now four format-specific codemode tools registered by the `office` extension: `office__docx`, `office__xlsx`, `office__pptx`, and `office__pdf`. Direct subtask prompts, the worker/explorer extension allowlists, skill lists, and the read-only sandbox path/op checks use the new names and check each write-capable tool per path.
- The side-question panel's terminal input decoding, width clamps, and frame drawing moved to `extensions/lib/overlay.ts`; `watch.ts` imports and re-exports the same names, so the subagent watch view behaves the same.

## 0.1.13 — 2026-12-14

### Fixed

- macOS and Linux: the read-only gate now judges a command by the POSIX program that actually runs, not by the Windows cmdlet it is aliased to. `find -delete` / `-exec` / `-fprint`, `sort -o` and `diff --output` used to pass the gate as if they were `find.exe`, `Sort-Object` and `Compare-Object`; they are rejected now, so a read-only role can no longer write files or start programs through those names.
- Escaped flags no longer slip past the argument checks: `git log \-o out.txt` and `rg \-z` are rejected, and `rg \-\-pre <program>` — which starts an arbitrary program — is blocked as well.

### Changed

- Read-only roles keep an explicit set of POSIX read commands (`ls`, `cat`, `pwd`, `cd`, `echo`, `grep`, `head`, `tail`, `wc`, plain `find` / `sort` / `diff`, …) instead of relying on Windows aliases. `find` is parsed as an expression: read-only tests plus `-print` / `-printf` / `-ls` / `-prune` / `-quit` are allowed and anything unlisted is rejected.
- Redirect detection is quote-aware: `rg '=>' src/` and `grep 'List<T>' src` are no longer refused as shell redirects, while unquoted `>`, `<`, `$(…)` and backticks still are.

## 0.1.12 — 2026-12-13

### Fixed

- An empty todo list no longer keeps a todo widget alive just to host the subagent summary. todo claims the right-side row only while its widget is mounted; when the list empties and the widget is removed, the subagent extension mounts its own line again.
- The claim probe is tri-state: `true` = mounted, `false` = runtime alive but not displaying (empty list), `undefined` = runtime dead. Idle claims are kept and can come back when the widget remounts; previously the first probe while todo was unmounted removed the claim, so the shared row could not return without a reload.

### Changed

- subagent re-checks the claim on every refresh instead of caching it at `session_start`, and `lib/status-row.ts` now notifies mounted-state changes. Adding the first todo item mid-task switches the summary from the standalone line to the shared todo row immediately; after the list empties, the standalone line returns.

## 0.1.11 — 2026-12-13

### Fixed

- macOS and Linux no longer show `低权隔离未启用 · /subagent-setup` at startup. AppContainer is a Windows-only capability: `inspectLowPrivSetup` now reports `unsupported` on other platforms, the startup check is skipped there, and `/subagent-setup` answers with the platform limit instead of spawning `powershell.exe`. The first task also no longer warns that ACL isolation is inactive on those platforms.
- The status line no longer disappears when the local `todo` extension is absent (the common case for package users). The subagent extension now checks `lib/status-row.ts` for a claimed right-side consumer at session start: with `todo` it keeps composing into the todo title row, without it the extension mounts its own widget with the same summary. `todo` claims the row with a runtime-liveness probe, so a dead runtime left by `/reload` cannot suppress the fallback.

## 0.1.10 — 2026-12-13

### Fixed

- The worker sandbox now also grants the billion-context state directory (`$XDG_STATE_HOME/billion-context`, default `~/.local/state/billion-context`), not just the data directory. The proxy's handshake registry (`instances/`), `bili.log` and port zone files live there; without write access the proxy started but could not register, and the launcher treated each healthy child as a stranger and spawned another one — observed six spawns on ports 18787–18790, each waiting 20–60 seconds before the task ran.
- The reviewer prompt calls the web tools by their real codemode identifiers (`tools.mcp__pi_web_access__source_check`, `tools.mcp__pi_web_access__web_search`); the bare `web_search` it named before does not exist.

### Changed

- Worker and explorer guidance now reaches undeclared MCP tools with `await api("mcp__<server>")` instead of `searchTools()`/`describeTool()`. Since 1.9 `api()` is the primary lookup, and since 1.10 a search answers immediately while a server is still connecting, so it can miss tools that `api(namespace)` waits for.
- Synced the packaged sources with the local checkout (`contract.ts`, `agents/reviewer.md`, `rpc.ts`, `extensions/lib/host.ts`); the host-API alignment comment now names 1.10.0.

## 0.1.9 — 2026-12-09

### Fixed

- Worker scratch and temp files now stay inside the task directory: the child `TEMP`/`TMP`/`TMPDIR` point at `<task>/tmp`, and the sandbox write allowlist includes it, so tools that write to the system temp no longer hit `ERR_ACCESS_DENIED`.
- Writable-tree preflight now treats links by target: symlinks and hardlinks that stay inside the worktree are allowed; links that escape it (or broken symlinks) fail the task with a clear error instead of silently falling back to `text-only`/`command-guard`. Linked `writeRoots` also fail closed.

### Changed

- Synced the packaged `extensions/subagent` with the local source, including `contract.ts` prompt text and the sandbox changes; the package copy now matches the source byte-for-byte.
- Removed the unused P1 ACL modules (`os-acl.ts`, `acl-probe.ts`, `acl-sid.ts`) and `ACL_DENY_RIGHTS`; the AppContainer bridge remains the only ACL implementation.

## 0.1.8 — 2026-12-08

### Fixed

- Subagent children that load `billion-context` no longer exit at startup under the Node permission model: the child's bili sessions directory now points into the task directory instead of `%USERPROFILE%\.local\share`, which is outside `--allow-fs-write`. The failure surfaced as `child process exited (exit=1)` with `ERR_ACCESS_DENIED` on `billion-context\sessions\index.db`.
- AppContainer setup now grants read-only access to the user profile and fixed drive roots, so Node can resolve an ancestor `package.json` in user directories; writes remain limited to `writeRoots`. The temporary ancestor `package.json` allowlist was removed.

### Changed

- Configuration moved under `<agentDir>/subagent/`: `subagent.json` and `subagent-lowpriv.json`, with a package-local fallback at `<package>/local.<name>` (`local.subagent.json`, `local.subagent-lowpriv.json`). Lookup is `SUBAGENT_CONFIG_DIR` → user directory → package-local file; the first existing file wins. Package-local files are git-ignored and excluded from the published package.
- `subagent.json` now owns `agentsDir`, the `acl` switch and `writeRoots`; relative paths resolve against the config file's directory. `subagent-lowpriv.json` keeps only `bridge` and `tooling`; the legacy `user`/`home`/`workerUser` account fields and the `pi-reader`/`pi-worker` report labels were removed. AppContainer uses one package profile per machine, not local accounts.
- `/subagent-setup` toggles ACL by the current state: on → off, off → configure and on; `/subagent-setup off` forces off. Startup reminds you that the command can be closed this way when isolation is active.
- The package ships `subagent.example.json` and `subagent-lowpriv.example.json` as templates; examples are never read as active configuration.

## 0.1.7 — 2026-12-07

### Fixed

- AppContainer launches now fail fast in session 0 (SSH and service hosts) instead of waiting 90 seconds: the native bridge returns `0xC0000142` before creating the profile, so the parent falls back to `text-only` for readers or `command-guard` for workers with the existing notice. Interactive desktops keep ACL isolation.
- Low-privilege home paths now derive from the current user profile instead of a hardcoded `C:\Users`; explicit `SUBAGENT_LOWPRIV_HOME`, `SUBAGENT_LOWPRIV_WORKER_HOME`, or `subagent-lowpriv.json` still win.

### Changed

- The extension entry point is split into `context`, `status-ops`, `finalize`, `merge-op`, `drop-op`, `resume-ops`, `watch-ops`, `recover`, and `dispatch` modules. Tool descriptions, resume/interrupt semantics, and the report contract are unchanged.

## 0.1.6 — 2026-12-05

### Fixed

- The dependency read-only guard no longer reports `skipped:unsupported` for NTFS installs on the system volume when `fsutil` is denied without elevation: it falls back to `[System.IO.DriveInfo]::DriveFormat` (no admin needed) and caches the result per drive, so the icacls deny actually engages on a normal non-admin Pi install on C:.

## 0.1.5 — 2026-12-04

### Changed

- `subagent`, `subagent_ops`, `report`, and `ask_parent` now declare `outputSchema` and return `structuredContent` with a fixed shape. Codemode scripts get objects; text output is unchanged.

## 0.1.4 — 2026-12-04

### Changed

- Model-facing prompts tightened: `subagent_ops` resume names the resumable states, `report` and `ask_parent` say what they do in fewer words, and dispatch errors carry the rejected cwd/path plus one next action. Unknown frontmatter keys no longer print the full key table.

## 0.1.3 — 2026-12-03

- Removed the legacy `<agentDir>/99extensions.json` lookup. Agent directory overrides are read only from `<agentDir>/subagent.json`.

## 0.1.2 — 2026-12-03

- Agent definitions now load from `<agentDir>/agents` by default, falling back to the package's `agents/` directory when it is missing or unreadable.
- Directory overrides moved to `<agentDir>/subagent.json` (`{"agentsDir":"..."}`).

## 0.1.1 — 2026-12-03

- `npm test` now runs on Node 22 and Node 26; Node 26 removed `--experimental-transform-types`.
- `pack-check` auto-detects Pi's install tree under `~/.pi/agent/install/releases`, `PI_CODING_AGENT_DIR`, or `PI_RELEASES`.

## 0.1.0 — 2026-12-03

First public release.

- Async `subagent` / `subagent_ops` tools with worker, explorer and reviewer roles.
- Worker worktrees, parent-owned merge/drop, report contract and completion messages.
- Bundled `reviewer.md`; local agent definitions override built-ins by filename.
- Skills are resolved from the parent's Pi-visible skill list; missing bare names are skipped silently.
- Extension names resolve to the package, installed Pi packages, or are skipped silently. The security set (`write-guard`, `subagent-sandbox`, `cc-safety-net`) is always requested; `subagent-sandbox` is bundled.
- Portable defaults: package-relative `agents/`, `config/subagent-network.json`, and an optional `AUTO_GIT_CONFIG` for the shared repository helper.
- `pack-check` and `fresh-check` release self-checks.
