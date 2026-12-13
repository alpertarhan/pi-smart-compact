
<p align="center">
  <img src="./docs/assets/banner.png?v=3" alt="Smart Compact: a paper-filled coding workspace becomes a concise working folio, with a return thread to archived evidence." width="960" height="432" />
</p>

# Smart Compact

Less context noise. More room for the work.

Smart Compact is a context-management extension for
[Pi Coding Agent](https://github.com/earendil-works/pi). It clears recoverable
tool-output noise, turns long conversations into checked working summaries,
and keeps evidence, decisions and unfinished work within reach.

[Get started](#get-started) · [User guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md) ·
[Configuration](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md) · [Documentation](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/README.md) ·
[Migrating from 10.x](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md)

## Get started

Requires Pi 1.6.1+ and Node.js 22.19+. Compaction, cleanup, navigation and
handoff run without extra components. Memory tools and the memory part of a
handoff need Mnemopi (an optional component) or your Hindsight server.

```bash
pi install npm:pi-smart-compact
```

Release candidates are published under the npm tag `next`, for example
`pi install npm:pi-smart-compact@next`.

Inside Pi, open the extension:

```text
/smart-compact
```

1. **See the verbs.** The bare command prints five: `run`, `status`,
   `undo`, `settings` and `handoff`. It compacts nothing.
2. **Choose how it runs.** `/smart-compact settings` → Presets offers Manual only,
   Manual + agent, Cleanup only and Fully automatic. The default is
   pressure-first: recoverable cleanup under pressure, then compaction when
   idle at 80% context.
3. **Try `run`.** Review the summary. **A** applies; **C** or
   **Esc** cancels. **Enter does not apply** on the review screen.

Review is on by default (`requireApproval`); turning it off also removes the
other confirmations it controls ([Configuration](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md)).
Without a UI, the bare command prints the same menu; compact with `run`.
Upgrading from 10.x: read [Migrating to v11](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md); the
default memory store changed. Other installs and updates:
[Install and first run](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#install-and-first-run) ·
[Update an existing installation](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#update-an-existing-installation).

## What it does

### Clean up recoverable tool output

Old test logs and repeated reads do not need to sit in every request. Cleanup
archives eligible old tool output behind a small retrieval marker; instructions,
errors, recent turns and other protected content stay. It starts under context
pressure, is queued to the next completed-turn boundary (the first request after
queueing is still sent untrimmed) and makes no model call. The agent searches
and reads the archived output with `smart_context`.
[Cleanup](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#clean-up-tool-output) ·
[Retrieval](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#retrieve-archived-output)

### Compact long conversations

By default, compaction runs Extract → Explore → Synthesize → Verify (EESV).
Smart Compact extracts goals, constraints, decisions, files, errors and open
work, then checks the summary for missing facts and unsupported claims before
Pi applies it. Recent turns stay raw within the planned budget. Backups are on
by default.

- Modes: `fast`, `balanced`, `thorough` (or `auto`, which picks one). `fast` can
  summarize with no model call (`zeroCallEnabled`, on by default); Explore and
  model repair run in `thorough`.
- The summary can be prepared in the background before the threshold
  (`Prepare in background`, off by default); preparation hides latency, not cost.
- Manual compaction is reviewed before it applies; `--focus` gives a topic or
  path more room.

Verification is a guard, not a promise of lossless memory. The experimental
**block engine (V2)** carries rules, decisions and open issues between
compactions. It remains opt-in and does not measure EESV coverage. In a
synthetic export task it used fewer calls than an earlier V2 build, but
one summary described scattered samples as a single range.

[How it works](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md#experimental-block-engine) ·
[Measurements and limits](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md#block-engine-comparison)

[Compact now](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#compact-now) ·
[Automatic compaction](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#let-it-run-automatically) ·
[Architecture](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md)

### Respect the prompt cache

On Anthropic models, while session navigation is on, the cache breakpoint stays
on the newest anchor, so the prefix up to it can be reused while later turns change. Automatic cleanup is
priced against cache expiry: early in the pressure band it runs only when the
rewrite pays back within 24 requests or the cache has already expired (`cold`),
and unknown prices leave history unchanged. Hits still depend on provider caching.
[Automatic cleanup](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#automatic-cleanup-optional) ·
[Cache ledger](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#host-prompt-cache-ledger)

### Navigate and hand off

- **Anchors** name milestones; a committed compaction records one too.
- **Checkpoint and rewind** run a read-only investigation and return a findings report.
- **Pivot** revisits an anchor on a new branch with required carryover.
- **Handoff** opens a fresh session seeded from recorded state; no model writes it.
- **Recall** searches this project's anchors from earlier sessions; the
  anchors list (`/smart-compact context`) can also search all projects.

These operations move conversation context, not files or processes.
[Checkpoint and rewind](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#checkpoint-and-rewind) ·
[Navigation](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#session-navigation) ·
[Handoff](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#hand-off-to-a-new-session)

### Remember project facts deliberately

One selected store: Mnemopi (default, local, optional component) or your
existing Hindsight server (set its URL and a bank in Settings). Memory is
project-scoped and never falls back from one store to the other. Explicit saves
follow the approval policy; nothing is saved automatically from compactions. A
handoff recalls from the selected store.
[Memory](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#memory-what-is-stored-where) ·
[Hindsight](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/hindsight-memory.md)

### Let the agent use it

Six tools ([below](#agent-tools)). `toolLoading` chooses `eager` (default: permitted
tools present from the start), `lazy` (`smart_tools` loads a group on demand) or
`off`; `agentToolAccess` (`inherit`, `enabled`, `disabled`) controls whether the
agent may compact. The package ships a context guide
(`assets/skills/context-management`) that is read only on request and never
added to the system prompt.
[Agent tools](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#agent-tools)

### Wait for a safe boundary

Extensions can opt in to queue messages while a compaction runs, and receive
them at a safe boundary. This is an extension protocol, not interception of
every Pi message.
[Message delivery](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/message-delivery.md)

## Commands

`/smart-compact` prints the five-verb menu and compacts nothing. Subcommands and options:

| Command | What it does |
| --- | --- |
| `run [auto\|fast\|balanced\|thorough] [model]` | Compact now; with no arguments, with the configured defaults |
| `status` | One list: state, agent tool, open issues, recent issues, last runs, storage (text report without a UI) |
| `undo` | List backups; restore one into a new session or view it |
| `trim` | Queue recoverable cleanup; no model call |
| `context` | Session navigation: anchors, search, return (TUI only) |
| `settings` | One list of every setting (TUI only; otherwise edit `settings.json`) |
| `handoff [-- note]` | Open a new session seeded from recorded state |
| `handoff dry-run [-- note]` | Preview the seed; opens nothing |
| `[provider/model] [auto\|fast\|balanced\|thorough] [dry-run] [verbose\|debug]` | Compact directly, with the given model and mode |
| `--focus=` `--max-calls=` `--max-input-tokens=` `--max-latency=` `--note=` or `-- text` | Per-run options for direct compaction |

Details: [command reference](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#command-reference).

## Agent tools

| Tool | Actions | Provided by |
| --- | --- | --- |
| `smart_context` | `status`, `plan`, `checkpoint`, `rewind`, `trim`, `read`, `search` | `pi-smart-compact` |
| `smart_compact` | Prepare and stage a summary for the next compaction (`mode`, `dry_run`, `report`, `focus`, `verbose`) | `pi-smart-compact` |
| `smart_tools` | `load`, `unload`, `guide`, `status` for the groups `navigation`, `history`, `memory`, `compaction` | `pi-smart-compact` |
| `smart_navigation` | `view`, `recall`, `anchor`, `pivot` | `pi-smart-compact`, `pi-smart-session` |
| `smart_recall` | Search this project's memory | `pi-smart-compact`, `pi-smart-memory` |
| `smart_save_memory` | Save or resolve one fact by ref | `pi-smart-compact`, `pi-smart-memory` |

Permissions apply to every action. The context-pressure check gates only
`smart_context` trims, an early `smart_navigation` anchor and compaction; status,
plan, read, search, checkpoint, view and recall are never gated.

## Install only part of it

`pi-smart-compact` includes everything. Two standalone packages carry one feature each:

```bash
pi install npm:pi-smart-session   # smart_navigation: anchors, views, recall, pivots
pi install npm:pi-smart-memory    # smart_recall and smart_save_memory (needs a store)
```

Install the root package **or** the standalones; both together is not supported.
Neither standalone has the `/smart-compact` command or a settings UI, so edit
`settings.json`. Session uses `/smart-session` internally to apply queued pivots.
It records anchors but runs no cleanup or compaction. Memory has no handoff
recall. Standalones keep their own version; each is published only after the root
version it ships with is on npm
([release checklist](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md)).

## Optional components

Nothing installs a memory server or downloads a model for you.

| Feature | Install only when needed |
| --- | --- |
| Default memory store (Mnemopi) | `@oh-my-pi/pi-mnemopi@19.2.0` |
| Mnemopi without Bun 1.3.14+ on `PATH` | `bun@1.4.5` |

`/smart-compact status` gives the exact command for your Pi
package directory. [Memory store setup](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#memory-store-memorybackend)

## Boundaries worth knowing

- **Recovery is bounded.** Archived evidence contains what Pi actually recorded;
  it cannot recover bytes a tool omitted. Rewind is not filesystem rollback.
- **A smaller prompt is not proof of savings.** Retrieval, cache rebuilds and
  discarded summary preparation can cost. [Evaluation limits](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md)
- **Verification is not semantic proof.** Review important constraints and
  decisions.
- **Privacy has limits.** Secret scrubbing reduces exposure; it is not a DLP
  system. Raw session logs and debug output may contain sensitive content.
  [Security](./SECURITY.md) · [Storage](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#storage-and-privacy)
- **Provider integrations differ.** On a Claude subscription, summaries use the
  OAuth provider registered in Pi; no specific adapter package is required.
  [Compatibility details](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#claude-subscription-routes)

## Documentation

[User guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md) · [Configuration](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md) ·
[Architecture](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md) · [Message delivery](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/message-delivery.md) ·
[Contributing](https://github.com/alpertarhan/pi-smart-compact/blob/main/CONTRIBUTING.md) · [Release checklist](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md) ·
[Support](./SUPPORT.md) · [Changelog](./CHANGELOG.md) ·
[Evaluation](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md) · [All docs](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/README.md)

[MIT](./LICENSE) © [Alper Tarhan](https://github.com/alpertarhan).
