
<p align="center">
  <img src="./docs/assets/banner.png?v=3" alt="Smart Compact: a paper-filled coding workspace becomes a concise working folio, with a return thread to archived evidence." width="960" height="432" />
</p>

# Smart Compact

Less context noise. More room for the work.

Smart Compact is a context-management extension for
[Pi Coding Agent](https://github.com/earendil-works/pi). It clears recoverable
tool-output noise, turns long conversations into working summaries,
and keeps evidence, decisions and unfinished work within reach.

[Get started](#get-started) · [User guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md) ·
[Configuration](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md) · [Documentation](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/README.md) ·
[Migrating from 10.x](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md)

## Get started

Requires Pi 1.6.1+ and Node.js 22.19+. `pi-smart-compact` covers compaction,
cleanup, archive retrieval and undo, with no extra components. Session
navigation (anchors, pivots, handoff) and project memory are separate optional
packages (see [Optional packages](#optional-packages)); the
`/smart-compact` Extensions page shows which are loaded.

```bash
pi install npm:pi-smart-compact
```

Release candidates are published under the npm tag `next`, for example
`pi install npm:pi-smart-compact@next`.

Inside Pi, open the extension:

```text
/smart-compact
```

1. **Open Home.** The menu starts on Status (Anchors and Handoff appear when
   the Session package is loaded). Press Enter to inspect it or Esc to close. Opening Home never starts a compaction.
2. **Choose how it runs.** Settings → Compaction → Mode preset offers Manual only,
   Manual + agent, Cleanup only and Fully automatic. The default is
   pressure-first: recoverable cleanup under pressure, then compaction when
   idle at 80% context.
3. **Try `run`.** Review the summary. **A** applies; **C** or
   **Esc** cancels. **Enter does not apply** on the review screen.

Review is on by default (`requireApproval`); turning it off also removes the
other confirmations it controls ([Configuration](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md)).
Without a UI, the bare command prints command help; compact with `run`.
Upgrading from 10.x: read [Migrating to v11](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md); the
default memory store changed, and session and memory features now live in their own packages. Other installs and updates:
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

Smart Compact extracts goals, constraints, decisions, files, errors and open
work, then a single engine (`block/1`) updates one structured record of rules,
decisions and issues and renders the summary. Recent turns stay raw within the
planned budget. Backups are on by default. This is a prerelease: the engine is
still under evaluation, and its output can disagree with its stored record.

- Modes: `fast`, `balanced`, `thorough` (or `auto`, which picks one). They
  set call, token and recent-tail budgets. There is no setting that selects
  another engine.
- The summary can be prepared in the background before the threshold
  (`Prepare in background`, off by default); preparation hides latency, not cost.
- Manual compaction is reviewed before it applies; `--focus` gives a topic or
  path more room.

No coverage score is computed. Check the goal, rules and next action before
you rely on a summary.

[How it works](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md#block-engine) ·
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

These need the optional `pi-smart-session` package; `pi-smart-compact` alone has no anchors, pivots or handoff.

- **Anchors** name milestones; with Session loaded, a committed compaction records one too.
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

Provided by the optional `pi-smart-memory` package; `pi-smart-compact` alone
does no recall, receipt tracking or memory warnings. One selected store: Mnemopi
(default, local, optional component) or your existing Hindsight server (URL plus
an explicit bank). Memory is project-scoped and never falls back from one store
to the other. Explicit saves follow the approval policy; nothing is saved
automatically from compactions. A handoff recalls from the selected store only
when Memory is loaded; otherwise it works locally from notes, anchors, the
ledger and pinned paths.
[Memory](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#memory-what-is-stored-where) ·
[Hindsight](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/hindsight-memory.md)

### Let the agent use it

Up to six tools across the packages ([below](#agent-tools)); `pi-smart-compact`
alone exposes `smart_compact` and `smart_context`. `toolLoading` chooses `eager`
(default: permitted tools present from the start), `lazy` (`smart_tools` loads a
group on demand; it exists only in this mode) or `off` (hides agent tools; human
commands keep working); `agentToolAccess` (`inherit`, `enabled`, `disabled`) controls whether the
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

`/smart-compact` opens Home in the TUI. You can also go straight to an action:

| Command | What it does |
| --- | --- |
| `run [auto\|fast\|balanced\|thorough] [model]` | Compact now; with no arguments, with the configured defaults |
| `status` | State, issues and recent runs. `m` opens metrics, `s` scans storage. Full text report without a UI |
| `undo` | List backups; restore one into a new session or view it |
| `trim` | Queue recoverable cleanup; no model call |
| `context` | Browse, search or return to anchors (TUI, Session required) |
| `settings` | Grouped settings (TUI only; otherwise edit `settings.json`) |
| `extensions` | Which optional packages are loaded, and what each needs |
| `handoff [-- note]` | Open a new session seeded from recorded state (Session) |
| `handoff dry-run [-- note]` | Preview the seed; opens nothing (Session) |
| `[provider/model] [auto\|fast\|balanced\|thorough] [dry-run] [verbose\|debug]` | Compact directly, with the given model and mode |
| `--focus=` `--max-calls=` `--max-input-tokens=` `--max-latency=` `--note=` or `-- text` | Per-run options for direct compaction |

Details: [command reference](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#command-reference).

## Agent tools

| Tool | Actions | Provided by |
| --- | --- | --- |
| `smart_context` | `status`, `plan`, `checkpoint`, `rewind`, `trim`, `read`, `search` | `pi-smart-compact` |
| `smart_compact` | Prepare and stage a summary for the next compaction (`mode`, `dry_run`, `report`, `focus`, `verbose`) | `pi-smart-compact` |
| `smart_tools` | `load`, `unload`, `guide`, `status` for the groups of loaded packages; registered only with `toolLoading: "lazy"` | `pi-smart-compact` |
| `smart_navigation` | `view`, `recall`, `anchor`, `pivot` | `pi-smart-session` |
| `smart_recall` | Search this project's memory | `pi-smart-memory` |
| `smart_save_memory` | Save or resolve one fact by ref | `pi-smart-memory` |

Permissions apply to every action. The context-pressure check gates only
`smart_context` trims, an early `smart_navigation` anchor and compaction; status,
plan, read, search, checkpoint, view and recall are never gated.

## Optional packages

`pi-smart-compact` is the compaction package. Two optional packages add one
feature each; installing one is the opt-in, with no extra enabled flag:

```bash
pi install npm:pi-smart-session   # smart_navigation, /smart-session: anchors, pivots, handoff
pi install npm:pi-smart-memory    # smart_recall, smart_save_memory, receipt tracking
```

These two packages are not on public npm yet, so the commands above do not work
until they are published. Each package registers only its own feature and
connects to the others loaded in the same Pi session over Pi's event bus, in
either load order (reload after installing). Open `/smart-compact extensions`
to see what is loaded. Select a missing package for installation and `/reload`
instructions, or a loaded package to review its settings. This never installs
packages or contacts the backend. If you resumed a session without an add-on,
Pi can remember its tools as inactive. Run `/reload` after adding it, then check
`/tools` if a tool is still missing.

Handoff works without Memory, from notes, anchors, the ledger and pinned paths,
and makes no recall. Settings for an absent package are hidden; stored values
stay. Standalones keep their own version; each is published only after the root
version it ships with is on npm
([release checklist](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md)).

Coming from a 10.9 or older install, or an earlier 11.0 release candidate that
bundled these features in the root package? Update the root first and do not
run old and new together; see [Migrating to v11](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md).

## Optional components

Nothing installs a memory server or downloads a model for you.

| Feature | Install only when needed |
| --- | --- |
| Default memory store (Mnemopi), with `pi-smart-memory` | `@oh-my-pi/pi-mnemopi@19.2.0` |
| Mnemopi without Bun 1.3.14+ on `PATH` | `bun@1.4.5` |

The Memory package's status gives the exact command for your Pi
package directory. [Memory store setup](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#memory-store-memorybackend)

## Boundaries worth knowing

- **Recovery is bounded.** Archived evidence contains what Pi actually recorded;
  it cannot recover bytes a tool omitted. Rewind is not filesystem rollback.
- **A smaller prompt is not proof of savings.** Retrieval, cache rebuilds and
  discarded summary preparation can cost. [Evaluation limits](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md)
- **A summary can omit details.** Check the goal, constraints and decisions
  against the source when they matter.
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
