# pi-subagent

Async subagents for [Pi](https://github.com/earendil-works/pi): dispatch background workers, explorers and reviewers, each in its own session, with worktree isolation, a report contract and completion messages pushed back into the parent conversation.

The package is the public home of the `subagent` extension. It is intentionally self-contained: no bundled skills, no third-party extensions, no machine-specific paths.

## Install

Requires Pi 1.7 or newer and Node 22.19+.

```sh
pi install git:github.com/cai7199/pi-subagent
```

For development against a checkout:

```sh
pi install ./packages/pi-subagent
```

Restart Pi after installing. `/subagents` lists the loaded roster and live tasks.

## What you get

| Kind | Purpose | Writes |
| --- | --- | --- |
| `worker` | Implement a self-contained change in an isolated worktree. | Yes, inside its worktree |
| `explorer` | Read-only investigation; returns file:line evidence. | No |
| `reviewer` | Read-only review of a diff, verdict with severity-ranked findings. | No |

Tools: `subagent` (dispatch) and `subagent_ops` (status, answer, resume, interrupt, merge, drop). The parent keeps working while children run; results arrive later as messages. There is no polling requirement.

Bundled agent definition: `agents/reviewer.md`. Built-in `worker` and `explorer` definitions live in `extensions/subagent/contract.ts`.

## Agent definitions

Agent files are Markdown with YAML frontmatter:

```md
---
description: Review an assigned diff for concrete regressions.
model: agnes/agnes-3.0-flash
thinking: high
tools: read, grep, find, powershell
extensions: pi-lens, builtin:mcp
skills: code-review, test-anti-patterns
context: none
timeout: 1200
shell: readonly
soft-nudge: 0.85
---

Review the assigned change. Report findings, do not fix them.
```

| Key | Meaning |
| --- | --- |
| `description` | Shown in the roster and used by the parent to choose an agent. |
| `model` | `provider/model`; omitted = parent model. Unknown models fall back to the parent model. |
| `thinking` | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`. |
| `tools` | Comma-separated tool names. Empty = no tools unless the harness adds `report` / `ask_parent`. |
| `extensions` | Comma-separated extension names. Missing ones are skipped silently; the security set below is always added. |
| `skills` | Comma-separated skill names, `all`, or `none`. Missing bare names are skipped silently. |
| `context` | `none` (default) or `all`. |
| `timeout` | Seconds; default 600. |
| `maxoutput` | Output token cap; default 12000. |
| `worktree` | `true` runs a worker in a fresh git worktree; `false` (default) uses the task directory. |
| `shell` | `readonly` or `write` (default). `readonly` rejects write commands in the sandbox. |
| `soft-nudge` | Fraction of the timeout after which the child is reminded to report; `off` disables. |

The agent name comes from the filename. A local file with the same name replaces the built-in definition as a whole.

### Where agents are loaded from

Default: `<agentDir>/agents` (usually `~/.pi/agent/agents`). If that directory is missing or unreadable, the package's own `agents/` directory is used instead, so the bundled `reviewer` remains available out of the box.

When your directory exists, it is the directory that is read. It does not inherit the package's agent files, so copy `reviewer.md` into it to use the bundled reviewer alongside your own agents.

To use a different directory, create `<agentDir>/subagent/subagent.json`:

```json
{
  "agentsDir": "my-agents"
}
```

A relative value resolves against the config file's directory (`<agentDir>/subagent`). A source checkout or package checkout may also carry `local.subagent.json` at the package root; it is used when the user-level file is absent. That local file is git-ignored and never published with the package.

If the configured directory is unreadable, loading falls back to `<agentDir>/agents`, then to the package's `agents/` directory.

## Configuration

Two files live in `<agentDir>/subagent/` (`agentDir` is `PI_CODING_AGENT_DIR`, usually `~/.pi/agent`):

```
<agentDir>/subagent/subagent.json
<agentDir>/subagent/subagent-lowpriv.json
```

Both are looked up in this order:

1. `SUBAGENT_CONFIG_DIR` (explicit directory, mainly for tests/temporary setups)
2. `<agentDir>/subagent/`
3. `<package>/local.<name>` (package-local development config; ignored by git and excluded from npm)

The first existing file wins; fields are not merged across locations. Published packages include `subagent.example.json` and `subagent-lowpriv.example.json`; examples are never read as active configuration.

`subagent.json` controls the roster, the ACL switch and extra write roots:

```json
{
  "agentsDir": "agents",
  "acl": false,
  "writeRoots": ["state"]
}
```

`writeRoots` are process-level write roots for the child; each entry includes its subtree. They are resolved against the config file's directory. This does not widen the model's tool-call write boundary: agent tools still write only inside the task worktree.

`subagent-lowpriv.json` only carries ACL details (`bridge`, `tooling`). ACL is enabled by `subagent.json`'s `acl` field, not by this file. The package ships `subagent.example.json` and `subagent-lowpriv.example.json` as templates; examples are not read automatically.

Low-privilege isolation is Windows-only (AppContainer). On macOS and Linux the extension does not prompt for `/subagent-setup` and dispatches every task with the built-in path/command checks; `/subagent-setup` reports the platform limit instead of trying to install anything.

## Status line

The extension renders its own one-line status (`◆ subagents · …`, `F2 open`) above the editor. When the `todo` widget is mounted, the same text is composed into the right side of its last row instead, so the two do not take separate lines. The choice follows todo's live mount state: an empty todo list removes its widget and the standalone status comes back, so todo does not need to stay mounted just to host the summary; adding the first todo item switches the summary back to the shared row.

## Skills

Pi already knows which skills the current profile can load. The parent reads the `<available_skills>` table from its system prompt and maps each declared bare name to that skill's absolute `SKILL.md` path. The child is started with `--no-skills` and receives only the resolved paths via `--skill`.

Consequences:

- Install skills with Pi as usual (`pi install ...`, project skills, or user skills). They become available to subagents without configuration here.
- This package deliberately does not bundle skills and does not install anything for you.
- A missing bare name is silent — agents commonly declare optional skills. An explicitly written path that does not exist produces one warning.
- `skills: all` leaves Pi's skill discovery on; `skills: none` disables skills.

## Extensions and security

Children always start with:

- `--no-extensions`;
- the extensions declared in the agent file;
- the forced security set: `write-guard`, `subagent-sandbox`, `cc-safety-net`.

`subagent-sandbox` ships inside this package. The other two are optional companions: if they are not installed, they are skipped silently, exactly like any other missing extension. For the intended protection, install them separately:

```sh
pi install git:github.com/cai7199/pi-write-guard
pi install npm:cc-safety-net
```

Missing extension names are optional by design. A missing explicitly written path warns once.

Workers get an isolated worktree and the parent decides whether to merge the diff or discard it. The explorer and reviewer are read-only by default. This is a workflow boundary, not an operating-system jail: a native process can still reach paths outside the worktree. Review diffs before merging.

## auto-git integration

Before a worker starts, the extension makes sure the target directory is a git repository and creates an empty baseline commit when needed. Existing untracked files are never added to that baseline; worktrees are checked out from `HEAD`, so they stay out of the worker.

Configuration is read from `AUTO_GIT_CONFIG` or the package-relative `extensions/auto-git/auto-git.json` (missing file = defaults). The companion package [`pi-auto-git`](https://github.com/cai7199/pi-auto-git) provides the same logic for the main session. If you install both and want one deny list, point `AUTO_GIT_CONFIG` at the companion's config:

```sh
# path shown by: pi list
set AUTO_GIT_CONFIG=C:\path\to\pi-auto-git\extensions\auto-git\auto-git.json
```

Without that variable, subagent uses the built-in defaults (`enabled: true`, `commit: false`, standard ignore list, empty deny list).

## Coexistence with billion-context delegation

`billion-context-pi` and the pi-native mode of `billion-context` both ship their own `acp_delegate*` sub-agent tools. Their auto-standdown detection only recognizes the `pi-subagents` package — it does not detect `pi-subagent`. If you keep all three, one session exposes two delegation tool surfaces and the model's choice between them gets noisier. Pick one: keep `pi-subagent` and disable the built-in delegate in the other project's own config:

- `billion-context-pi` — set `{ "delegate": false }` in `~/.pi/acp.json` (global) or `<project>/.pi/acp.json` (per project).
- `billion-context` (pi-native mode) — merge `{ "pi": { "subagents": false } }` into `~/.config/billion-context/billion-context.json` (or the file selected by `BILI_CONFIG_FILE`), then restart Pi.

Context compression from either project stays active; only the redundant delegate tools are removed.

## Network policy

Subagents inherit the parent's network by default. Optional policy configuration lives at `config/subagent-network.json` (relative to the package root) or the path in `SUBAGENT_NET_CONFIG`:

```json
{
  "mode": "proxy",
  "proxy": ["http://proxy.example:8080"],
  "allow": [{ "scheme": "https", "host": "api.example.com", "port": 443 }]
}
```

`mode: "inherit"` (or a missing file) keeps the parent environment. `allow` blocks destinations not on the list; `proxy` routes traffic through the configured proxy and checks destinations at the gate. See `extensions/subagent/net-policy.ts` for the full shape.

## Commands

| Command | Description |
| --- | --- |
| `/subagents` | Show the loaded roster and live tasks. |
| `/subagent-prune` | Remove finished task artifacts that are no longer referenced. |

## Testing

```sh
npm install
npm test          # pure unit tests for agent parsing, skill resolution, argv assembly
npm run pack-check  # npm pack → install into a temp dir → load the installed package with Pi's jiti
npm run fresh-check # empty agent dir + `pi install` + startup smoke test
```

`pack-check` is the important one: the development tree loading does not prove that the packed artifact loads. Tests live in `test/` but are not part of the npm package; git installs still get them.

## Design notes

- The parent owns the task lifecycle, worktree merge/drop and report injection.
- Children are long-lived RPC processes, not one-shot `-p` calls. The prompt travels over stdin, not argv.
- Missing skills and extensions are optional dependencies, not errors. Explicit paths are configuration and are validated.
- The public package mirrors the private source tree; a byte-identity guard in the source repository keeps them from drifting.

## License

MIT © 2026 cai7199
