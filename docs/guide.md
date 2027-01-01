# Smart Compact user guide

[Overview](../README.md) · [Documentation](./README.md) · [Configuration](./configuration.md)

Keep a long coding session useful: reduce old output, retrieve evidence when
needed, and carry the task into the next stage. Start with the action that
matches your problem—not with a setting.

| Your situation | Start here |
| --- | --- |
| Old logs are filling the context | [Clean up tool output](#clean-up-tool-output) |
| The conversation needs a smaller working summary | [Compact now](#compact-now) |
| A research detour is finished | [Checkpoint and rewind](#checkpoint-and-rewind) |
| You need an earlier milestone or a fresh session | [Session navigation](#session-navigation) |
| A fact should be available in later sessions | [Project memory](#memory-what-is-stored-where) |

This guide follows the current checkout. Installed releases may differ; compare
with the [changelog](../CHANGELOG.md). Commands, settings and stored data retain
their existing names: `/smart-compact`, `smart_*` and `smartCompact`.
For evidence and measurement limits, see [evaluation](./evaluation.md).

## Contents

- [How it works in one minute](#how-it-works-in-one-minute)
- [Install and first run](#install-and-first-run)
- [Update an existing installation](#update-an-existing-installation)
- [Upgrade from 9.x](#upgrade-from-9x)
- [Home and commands](#home-and-commands)
- [Clean up tool output](#clean-up-tool-output)
- [Compact now](#compact-now)
- [Let it run automatically](#let-it-run-automatically)
- [Retrieve archived output](#retrieve-archived-output)
- [Checkpoint and rewind](#checkpoint-and-rewind)
- [Session navigation](#session-navigation)
- [Agent tools](#agent-tools)
- [Memory: what is stored where](#memory-what-is-stored-where)
- [Pi host integration](#pi-host-integration)
- [Experimental features](#experimental-features)
- [Recovery](#recovery)
- [Storage and privacy](#storage-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Command reference](#command-reference)

## How it works in one minute

Smart Compact works in four layers; layers 2 (navigation, hand-off) and 4 need the optional Session and Memory packages. Prefer the cheaper, recoverable ones
before a lossy compaction when they fit the task; each can be used on its own.

| Layer | What you use | Model call? |
| --- | --- | --- |
| 1. Context hygiene | [Clean up tool output](#clean-up-tool-output), [offload of huge outputs](#automatic-offload-of-large-outputs), the [RTK companion](#rtk-companion-optional-experimental) | No |
| 2. Recoverable continuity | [Retrieve archived output](#retrieve-archived-output), [checkpoint and rewind](#checkpoint-and-rewind), [session navigation](#session-navigation), [hand-off](#hand-off-to-a-new-session) | No |
| 3. Compaction | [Compact now](#compact-now) or [automatic compaction](#let-it-run-automatically): older history becomes a structured summary; recent turns stay raw within budget | Yes |
| 4. Cross-session memory (`pi-smart-memory`) | [Project memory](#memory-what-is-stored-where): facts `smart_recall` finds in later sessions | No (a Hindsight server runs its own models) |

Layers 1 and 2 are recoverable: the original output stays in Pi's session file
or in a private artifact file, and the agent can search and read it back.
Layer 3 replaces older history with a summary. Its changes are checked
against their sources, but some details can be lost. A backup of the
replaced text is written by default.

### What is on by default

| Status | Features |
| --- | --- |
| On by default | Pressure-gated batched cleanup, idle compaction at 80%, stable permitted agent tools, **Compact now**, `/smart-compact trim`, backups, secret scrubbing. Session navigation and Mnemopi project memory run only when their packages are loaded |
| Optional, off until selected | **Offload huge outputs**, `Prepare in background`, the Hindsight memory store, personal-data scrubbing |
| Experimental | The [RTK companion](#rtk-companion-optional-experimental) |

Settings and defaults are listed in the
[configuration reference](./configuration.md#all-settings).

## Install and first run

Requirements: Pi Coding Agent 1.6.1 or newer, Node.js 22.19 or newer.

```bash
pi install npm:pi-smart-compact
```

This guide covers Compact 11.2.1, Session 0.1.3 and Memory 0.1.1. The
command installs the stable Compact package from npm. If Pi is already
running, run `/reload`. Session and Memory are separate installs.

Then, inside Pi:

```text
/smart-compact
```

Opening the menu changes nothing. By default, batched cleanup starts
under early pressure and compaction starts at an idle 80% boundary. A 400k
policy window means 288k cleanup / 320k compaction. Offload and speculative
background preparation remain optional; no extra model calls run while roomy.

### Install only part of it

`pi-smart-compact` is compaction only: it exposes `smart_compact` and `smart_context` (plus `smart_tools` in On demand mode), records no anchors and does no memory recall, tracking or warnings. Two optional packages add one feature each. Loading a package is the opt-in; there is no extra enabled setting:

```bash
pi install npm:pi-smart-session   # smart_navigation, /smart-session: anchors, pivots, handoff
pi install npm:pi-smart-memory    # smart_recall, smart_save_memory, Hindsight receipt tracking
```

Each registers only its own feature. They connect to the packages loaded in the same Pi session over Pi's event bus, so load order does not matter; run `/reload` after installing. Nothing scans install folders, and a visible tool name is not taken as proof that a package is loaded.

Open `/smart-compact extensions` (Home → Extensions) to check each package.
**Not loaded** gives installation and reload steps. Session shows **loaded**
or **off in settings**. Memory shows **needs setup** or **ready**. Ready
means the configuration looks complete, not that a connection was tested.

Enter opens setup guidance or settings. The page never installs a package
or changes a backend. Settings for absent packages stay hidden; saved values
are kept. `toolLoading: "off"` hides agent tools but not human commands.

Without Memory, handoff works from the note, anchors, ledger and `pinPaths` and makes no recall. Session without Compact records anchors but cannot request cleanup or show context pressure. Use `/smart-session` for anchors and `/smart-session handoff` to start a new session. With both Session and Memory loaded, handoff can query the selected backend even without Compact. All three packages read the same `smartCompact` settings section.

**Upgrading from a bundled install.** Do not run 10.9 or older, or an earlier 11.0 release candidate that bundled session and memory in the root, next to these packages: the same tools register twice. Update `pi-smart-compact` first, then add a package yourself if you used its feature; nothing is installed for you. Tool and command names, stored data and shared settings are unchanged. Follow [Update an existing installation](#update-an-existing-installation).

## Update an existing installation

**From an earlier stable 11.x:** you can update directly to 11.2.1. No settings
or session migration is required. Previous summaries are not rewritten.
For change counts between compaction anchors, update Session to 0.1.2 or
later as well. Memory 0.1.1 needs no change.

To follow npm `latest` from an older version or a prerelease:

1. Let the active turn and any compaction finish, and let queued notifications
   arrive before restarting. The notification queue is in memory, not persistent.
2. Update Smart Compact:
   ```bash
   pi install npm:pi-smart-compact
   ```
3. Run `pi list` to check the source. Use `npm:pi-smart-compact` for stable
   updates, not `npm:pi-smart-compact@next` or a pinned release candidate.
4. Install any missing [optional packages](#install-only-part-of-it) you used
   before. If you already use Session or Memory, update those packages
   separately to get their fixes. Compact does not install them.
5. Run `/reload` in Pi and check `/smart-compact extensions` and `/smart-compact status`.

The command selects npm `latest`; it does not upgrade Pi itself or your global
Node.js, Bun or npm. Pi `1.6.1+` and Node.js `22.19+` still apply. The
`/smart-compact` command, `smart_*` tools and the settings namespace keep their names.

If you are upgrading from 10.x, version 11 removed several settings and features; see
[Migrating to 11](./MIGRATING_TO_V11.md) for the full list. It also changes the memory store:

- The default memory store is now Mnemopi (10.x: the local context graph). After
  the update memory tools need Mnemopi or Hindsight whether or not
  `memoryBackend` is stored.
- The local context graph is removed, with `/smart-compact forget`. Its facts are
  not migrated, and the old store is no longer read. Its files stay on disk until you delete them (see
  [Migrating from the local graph](#migrating-from-the-local-graph)).
- A stored `memoryBackend: "local"` is treated as Mnemopi, and a warning is
  shown. To keep memory tools working, install Mnemopi or choose Hindsight in
  Settings.
- Removed settings are ignored. A value other than the old default is reported
  as a settings issue: a notice once per session, also listed by
  `/smart-compact status`. The [removed settings table](./configuration.md#legacy-and-removed-keys)
  lists each key.
- Update `pi-smart-compact` before you add a standalone package. It no longer bundles
  session navigation or memory; add `pi-smart-session` or `pi-smart-memory`
  if you use those features. An older root next to a standalone
  registers the same tools twice.

Claude OAuth adapters are installed and updated separately; Smart Compact does
not bundle or require a specific adapter. If you use `pi-claude-oauth-adapter`,
its cache-prefix fix is tracked in
[adapter PR #11](https://github.com/minzique/pi-claude-oauth-adapter/pull/11),
not included in the Smart Compact package.

Optional components need a separate, deliberate update. If you use Mnemopi, follow
[Memory store](#memory-store-memorybackend) and use `/smart-compact status` for the command
targeting your Pi package directory. If you only use compaction and cleanup, you need
none of them.

## Upgrade from 9.x

The 10.x series introduced the pressure-first workflow. The npm package,
`/smart-compact` commands, `smart_*` tools, `smartCompact` settings namespace
and stored paths keep their names; do not rename existing data directories.

1. Update Pi to **1.6.1+** and use **Node.js 22.19+**. Install the release with
   `pi install npm:pi-smart-compact`, then reload or restart Pi. Release
   candidates use a separate `next` tag, which can be older than stable.
2. Run `/smart-compact run`. The bare command no longer compacts in any host,
   including hosts without a UI. Review requires **A**
   to apply, not Enter.
3. Current releases use the pressure-first default: **Always available** tool exposure
   to keep tool definitions stable. Existing explicit `toolLoading: "lazy"`
   settings remain respected.
4. Review **Memory store** if you use project memory. Exactly one backend is
   used, with no silent fallback. The local graph store (`local`) is gone and
   `local` now means Mnemopi; Mnemopi requires
   [a separately installed optional component](#memory-store-memorybackend).

By default, cleanup is pressure-gated and enabled. Early
offload, background preparation remain opt-in. Existing compaction permissions
are preserved. Claude subscription routes still need a compatible separate
adapter; see [Claude subscription routes](#claude-subscription-routes).

## Home and commands

`/smart-compact` opens Home with Status selected. Choose Status, Compact now,
Clean up, Undo, Extensions or Settings. With Session loaded, Anchors and
Handoff are also available. Esc from Status, Extensions or Settings returns
to your selection on Home. Esc on Home closes it. Outside the TUI the
bare command prints help. Opening the menu never starts compaction.

| Verb | What it does |
| --- | --- |
| `run [auto\|fast\|balanced\|thorough] [model] [flags]` | Compacts now. With no arguments it uses your configured defaults; with `Ask before applying` on and nobody to approve, the run is cancelled before it applies. |
| `status` | State, blockers, warnings, agent access, issues and recent runs. Enter shows details. `i` opens issues when present (`p` toggles pin, `d` dismisses or reopens, `r` cycles priority). `m` opens metrics. Only Storage (`s`) scans session files; Esc cancels the scan. Without a UI the report includes metrics and storage. |
| `undo` | One list of backups, newest first. `Enter` restores into a new session, `v` shows the backup, `Esc` closes. |
| `extensions` | Loaded packages, setup instructions and links to settings. |
| `settings` | Groups for loaded features (TUI only); see [Settings](./configuration.md#where-settings-live). |
| `handoff [dry-run] [-- note]` | Requires Session. Starts a new session from this one; bare `handoff` in the TUI asks for an optional note and shows the seed before you decide. |

`trim` queues the manual cleanup (see [Clean up tool output](#clean-up-tool-output))
and `context` opens the anchors list with Session loaded. The old verbs
`metrics`, `dashboard`, `loops` and `storage` point to `status`; `restore`
points to `undo`. They print guidance without running the replacement.

Keys on every list: `↑`/`↓` choose, `Enter` select, `Esc` back or close. Long help and
result screens also scroll with `PgUp`/`PgDn` and `Home`/`End`. When a label or
value is truncated, look below the list for the selected row’s details. In the
settings list, `r` resets the selected row; `r` typed into an open text field is
just text.

`status` uses local evidence only. "local checks pass" means no local blocker
was found. It does not mean a provider accepted a request, credentials were
valid, or billing was checked.

## Clean up tool output

Use this when the context is filling with old tool output but you do not want a
summary yet.

```text
/smart-compact trim
```

It:

- makes no model call and does not force a new turn;
- is queued, not applied: **the first next provider request is still sent
  untrimmed**, and the edit applies at the next natural completed-turn boundary;
- replaces old successful text results of at least 2,048 characters with a
  digest marker (512 characters for a result a later call edited or re-read
  in full; large stale content is removed first), up to 32 outputs per boundary: read-only tools, shell
  (`bash`) output, `process` `output`/`list` results, `smart_context` `read`
  pages, old process notifications and peer (`agent_mesh`) messages the agent
  already answered with a `reply`;
- keeps the latest four assistant turns, an active checkpoint's prefix, errors,
  every tool call (including shell commands), writes, unknown tools, turns
  that mix shell or read-only calls with any other tool, instruction/skill-file
  reads, `smart_context` results other than `read`, `process` actions that
  change processes, `agent_mesh` tool results, unanswered peer messages, and another extension's
  explicit context edits;
- is cancelled with a visible notice if a return to an anchor is pending or a
  newer boundary change arrives.

Trimmed output stays retrievable with
[`smart_context`](#retrieve-archived-output). Trimming is not secure deletion:
the raw history remains in Pi's session JSONL.

**Pi codemode:** Call `smart_context` (`checkpoint`, `rewind`, `trim`) and
`smart_navigation` (`anchor`, `pivot`) directly. Pi records only the outer
result, so nested requests for these actions are rejected before execution.
Scripts can still query both tools in `on` mode. In `codemode.mode: "only"`,
Pi exposes these two tools directly to the model instead of to scripts,
including for queries. Tool permissions, loading and `/tools` still apply.

**SDK hosts:** Set `codemode.mode` in the session's `SettingsManager` and
let `createCodemodeExtension()` read it. A factory-only `mode: "only"`
override hides direct tools without telling other extensions. In that
configuration the five actions above are unreachable; nested calls are
still rejected.

Trim can archive a script's combined text as **one result**. Rewind can
remove the complete exchange after a checkpoint. Both require Pi's complete
record of successful calls with arguments. Every call must qualify for the
operation, and shell commands must pass the read-only check. Errors, images,
writes, instruction reads and unknown or incomplete calls keep the group
intact. The archive contains what the script returned, not intermediate data
it discarded.

A digest marker has at most 6 lines and 400 characters and is derived only
from the recorded call and output:

```text
[Archived bash output, 18088 chars. Retrieve with smart_context action=read id=3f9a1c2e.]
$ bun test
> bun test v1.4.2
! error: expect(received).toBe(expected)
! warning: snapshot obsolete
```

Line 1 names the tool, size and retrieval ID. Then, when known: the subject
(`path:` for reads, `$ ` and the first command line for shell, the pattern or
path for searches), the first non-empty output line (`> `), and up to three
lines matching error, failure, warning, exception, traceback, panic, exit-code,
`command not found`, `permission denied`, `ENOENT` or `EACCES` (`! `). Each
line is whitespace-normalized and cut to 100 characters; lines past the
limit are dropped from the end. Shell calls are never removed, only their old
output; errored shell results stay whole. A plain `smart_context` `read` points
back to its original source. If the read specified a range, line, limit or
parent-session scope, the marker points to the archived page itself. Its ID
works in the current session without repeating the original parameters.

Superseded output goes first, except one under 2,048 characters, which goes after everything else so it never takes one of the 32 slots from a large output. A read-only result whose path a later call
writes, edits or deletes (`write`, `edit`, path-carrying mutating tools, or a
literal `bash` target such as `sed -i`, `>` or `rm`), or reads again in full
(a plain `read` without `offset`/`limit`; searches, listings, symbol reads and
ranged reads never count), is archived before other outputs, edited ones
before re-read ones, each in session order; the 32-output cap then keeps
them. A git command that rewrites the working tree, such as `checkout <branch>`,
`pull`, `merge`, `reset --hard`, `stash` or `clean -f`, also supersedes every
earlier read. The marker's subject line says why, e.g.
`path: src/a.ts (superseded: edited later)` or
`(superseded: read again in full later)`. Paths match only as written after
normalization (`./src/a.ts` = `src/a.ts`, but not `/repo/src/a.ts`). This
changes only the order and the note, never which outputs are eligible.

### Automatic cleanup (optional)

Automatic trimming is separate and enabled under pressure by default. Control
it with **Automatic cleanup** (`contextHygieneEnabled`). It uses the same eligibility rules as the manual
command and needs `smart_context` reachable by the model, since the digest
points it there (any **Agent tools** choice except **Off**).

Each compaction also shortens old tool output in the part it keeps and uses the
room for earlier turns. The last four assistant turns stay whole, and the agent
can read the originals with `smart_context read`. The limits below do not apply
here, because a compaction rewrites the prompt cache anyway.

Otherwise, a batch needs at least 16,384 characters of net savings and eight assistant
turns after the last trim, rewind or compaction. In the early cleanup band,
automatic trims must also pay back their cache rewrite within 24 requests;
unknown prices or poor payback leave history unchanged. A priced agent trim with
poor payback is refused too. Only reaching the
compaction threshold lets context relief take priority over cache cost, and
only when no automatic compaction is due: with **When idle** or background
compaction on, that compaction replaces the context, so no trim runs first.
Trims on the codex Responses API (`openai-codex-responses`, whatever the provider alias) are priced as rebuilding the whole prompt cache.

- `pressure`: context usage reached the compaction gate while automatic
  compaction is off or follows Pi (`native-hook`).
- `break-even`: the model's catalog prices say the trim pays back its prompt
  cache rewrite within 24 further requests, and the early pressure gate is
  reached.
- `cold`: the prompt cache has already expired at the boundary, so the
  rewrite is free. Pi's `promptCache` metadata supplies the lifetime, not a
  universal five-minute default. When the chosen retention is unknown, the
  longest advertised tier is used; reported 1h writes can extend it. Missing
  lifetime metadata prevents time-based cleanup. A refresh from Pi's cache
  warming extends the wait.

The timing uses the model's catalog price ratios and estimated token counts,
not measured cache behavior. The formulas are in
[configuration](./configuration.md#automatic-trim-timing).

## Compact now

Use this for a deliberate compaction with a preview, even below the automatic
threshold.

1. Run `/smart-compact run`, or name a mode and a model
   (`/smart-compact run balanced`, see [command reference](#command-reference)).
2. Review the summary and choose **Apply** or **Cancel**.

After an applied compaction the run's receipt stays in the transcript (`Smart compact
applied — …`: estimates, never the measured context). The receipt is not sent to the model.
Press `m` in `/smart-compact status` to view metrics without adding a transcript entry.
When usage is known, the report shows which mode `auto` would choose now,
using the reader's context percentage rather than the trigger cap. The
recent-token preset is a starting point: a large reader window can raise
the manual target, and message boundaries affect how much stays. You can
check this even with automatic compaction off.
In print mode the report goes to stdout.

If Auto skips a run because the estimated result misses the preset's
target, check how much context Pi needs to keep. A large fixed cost can
make Fast's 30% target unreachable. Try `/smart-compact run balanced`
or `/smart-compact run thorough` and review the preview. Auto does not
silently switch to a more expensive preset.

Review keys: `A` applies. `C` or `Esc` cancels. `Enter` never applies. `D`
toggles details; arrows, `PgUp`/`PgDn` and `Home`/`End` scroll. The review is
on by default (`requireApproval: true`). Review time does not count against the
run time limit.

What to expect:

- The conversation is unchanged until you apply and Pi confirms the matching
  compaction. Only then does Smart Compact save the backup and continuity
  state. Compaction never writes to Mnemopi or Hindsight.
- In the metrics report, **Handoff visibility** counts shown and omitted rules,
  decisions and issues on applied runs. Check omitted user rules, missing
  sources and unmatched blockers first. The receipt's `coverage not measured`
  means there is no score for the accuracy of the prose.
  Check the goal, current rules and next action against the latest conversation.
  Compare **Goal** and **In Progress**
  with **Done** and **Open Loops**: a successful retry can close an issue
  while the prose still describes it as pending. **Recent record** is history,
  not a second set of active instructions. A one-off merge or deployment
  approval does not authorize a different PR or phase. Compact recognizes
  common standalone grants, not every phrasing. Check the original scope.
  For temporary status, look for a last observation or a recheck note.
  Even a clean worktree can change after the last status command.
- **Open Loops** lists pinned issues first. After three compactions, an
  open issue gets a `Recheck:` label. A pinned report that no longer
  fits keeps its warning and ID. It stays open, but its age alone
  cannot tell you whether it still blocks the task. Check the latest
  evidence before acting. When space is tight, a shorter issue can appear
  even if a newer one does not fit. The omission notice
  counts the issues left out and lists up to 20 IDs. Those issues stay
  open. Use `/smart-compact status` to inspect them or pin one.
- **Key Decisions** distinguishes user quotes from model choices. New user
  decisions must quote a whole user message of at most 2,000 characters
  after scrubbing. For a correction, name the old choice and the replacement
  in one sentence: “Replace SQLite with Postgres for local storage.”
  A change for staging cannot remove a production rule. If the change
  is ambiguous or the model only saw a preview, compaction
  keeps the old entry without pausing to ask. A decision that does not fit
  the summary counts as omitted. **Goal** also skips a decision rather
  than cutting off a condition.
  A missing source removes the `User:` label. If you see
  `Decision withheld`, Pi omitted the source or its text no longer matches.
  Check the original conversation before acting. A rejected alternative
  beside a quote is the model's account. The block holds up to 30 open
  decisions. Pins take priority, followed by sourced user choices. A
  shorter summary can show fewer decisions without deleting them.
- **Reported** holds outcomes without matching evidence, marked
  `(unconfirmed)`. **Done** requires a matching successful operation or
  a user confirmation about that task. If a report's text or local ticket number (such
  as `#42`) matches an open issue, the issue stays open. Look for a
  verification note in **Open Loops** if space permits, not a completion
  in **Done**. Verify the status before acting. A passing lint check
  cannot clear a failed test. If the same command fails again after
  you confirm a fix, the new failure takes precedence. Even a valid citation cannot
  prove a broader claim: one passing test is not a passing suite.
  For a count such as `timer-clock 6 pass, 0 fail`, the latest matching
  single-target test must report exactly that result. A retry that passes
  one test can resolve a failure, but it cannot prove that six passed.
  Tool names alone do not prove a retry. If you changed the script, the
  earlier error may still be open. Verify it before dismissing it.
- An edit inside `codemode` can satisfy **Edit** or **Update** for the exact
  path. It cannot satisfy **Write**, **Review** or **Run tests**. The script
  must succeed and Pi must record a complete batch with one matching
  successful action. A count must agree with the recorded edits. **Files
  Modified** can still list a side effect of an incomplete or failed script.
  A file activity line in **Recent record** is not a completed assignment.
- A reference such as `entry:a919fed0` points to a Pi session entry, not
  the message number in the current prompt. It identifies a source, not a
  verdict. If the source is unavailable, recheck the claim.
- If the summary model cannot update the handoff, compaction can still finish.
  **Goal** marks the previous goal as unconfirmed and shows the latest user
  message from the compacted window when available. Check the conversation
  that follows before acting. **Recent runs** labels an applied fallback
  separately from a successful model update.
- A plan projected below 10% net savings does not start. Provider-reported
  prompt usage counts against the run budget but does not increase the
  estimated size of the next summary. A finished summary that misses
  its mode target or savings floor is rejected before apply. Once Pi has
  started a compaction, missing only the mode target does not reject it.
- A manual timeout or failure leaves the conversation unchanged and does not
  start Pi's own compactor.
- Models too small for the planned requests are shown as unavailable with a
  reason. Choosing a summary model never switches your chat model.

Use `--focus=<topic or path>` to give that topic more room in the summary. It
does not keep non-adjacent messages raw.

## Let it run automatically

The presets in `/smart-compact settings` set several settings at once. Each one is a single atomic change
to existing settings.

| Preset | Automatic compaction | Automatic cleanup | Agent can call `smart_compact` |
| --- | --- | --- | --- |
| `Pressure-first (default)` | Starts when idle at the 80% apply gate | Under early pressure | Follows Pi's tool settings |
| `Manual only` | Off | Off | No |
| `Manual + agent` | Off | Off | Yes |
| `Cleanup only` | Off | On | No |
| `Fully automatic` | Starts itself when idle (`settled`) | On | No |

Two points matter most:

- **The default is pressure-first.** Roomy history stays unchanged; cleanup
  and compaction share one policy window. The optional `native-hook` strategy
  remains passive and requires Pi's auto-compaction to be enabled.
- **`Fully automatic` works with Pi's auto-compaction off.** It asks Pi to
  compact at the next idle, queue-empty boundary once context reaches
  `Start at context %`, with a 10-minute cooldown after every completed
  attempt, including failures and missing-callback timeouts; recording an anchor
  or a checkpoint rewind clears the cooldown. Keeping Pi's
  auto-compaction on still adds a backstop for long tool runs that reach no
  idle boundary before the window fills: Smart Compact writes Pi's mid-run
  compaction at or above `Start at context %`, and always for overflow recovery.

`Start at context %` counts against the model's full window. On a large-window
model (`status` warns above 400k tokens), set `Context cap for start % (tokens)`
(`maxContextTokens`) to measure it against a smaller window instead; requests
and safety headroom still use the real window.

Turning `Automatic compaction` off disables all three Smart Compact strategies (`Before Pi's compaction`, `When idle`, `Prepare in background`). It
does not turn off Pi's own compactor. Automatic runs are capped at 300 seconds
and four model calls, whatever the configured limits are. When they fail, Pi
may still use its own compactor. See
[automatic strategies](./configuration.md#automatic-strategies) for the
background strategy and the gate arithmetic.

For cost-sensitive sessions, use the [cache-first configuration](./configuration.md#cache-first-automatic-compaction):
stable tools, idle compaction, pressure-only cleanup, no speculative preparation,

and first-delivery offload for eligible large outputs. Existing mode budgets and
summary quality checks remain in place.

## Retrieve archived output

The agent retrieves trimmed, rewound or offloaded output with
`smart_context`. You normally do not call it yourself; you can ask the agent to.

Each line below is a separate example tool input, not one JSON document or a
batch of calls. Replace `<source-id>` with an ID returned by `status` or `search`.

```jsonl
{"action":"status"}
{"action":"search","query":"AUTH_EXPIRED","limit":3}
{"action":"read","id":"<source-id>","line":120,"limit":20}
{"action":"read","id":"<source-id>","offset":0,"limit":2048}
{"action":"search","query":"AUTH_EXPIRED","scope":"lineage"}
```

| Action | Behavior |
| --- | --- |
| `status` | Checkpoint validity and archived source IDs, newest first. Default 8, maximum 32 per page; continue with `offset` / `nextOffset`. |
| `search` | Literal, case-sensitive text or source-label match; first match per source with excerpt, line and offset. Default 5 hits, maximum 10; scans at most 32 sources or 4 Mi characters per request. `nextOffset` is a source cursor. No regex or embeddings. |
| `read` | By character `offset` with `limit` characters (default 2,048), or by 1-based `line` with `limit` lines (default 40, maximum 200). At most 4,096 characters per call. |

By default (`"scope":"session"`), retrieval only returns output this extension
archived on the active branch and reads no other session file. Text is
scrubbed again with the current privacy settings before search or paging. You
get the originally recorded tool output, not bytes the tool had already
truncated before Pi recorded it. Each archive records a SHA-256 of the
archived text; `read` and `search` refuse text that no longer matches (for
example after a hand-edited session file), and a rewind leaves such outputs
out of recovery. Archives from earlier versions have no hash and are read as
before.

With `"scope":"lineage"`, `status`, `search` and `read` also reach the sessions
this one was handed off or forked from, following each session's recorded
parent up to 3 levels (files over 64 MiB, missing files and cycles end the
walk). For a handoff, the parent branch ends at the point the handoff recorded.
If that point is missing or belongs to a different session, the walk stops
rather than reading another branch. Parent files are read, never opened
through Pi or written. Their sources come after the active branch's and
carry `session` and `depth`. `status` adds a `lineage` count per parent,
and `read` identifies the source session. Each parent's own archive records
authorize and verify its outputs; checkpoints, rewind and trim stay on the
active branch.

### Automatic offload of large outputs

Optional and off by default. With **Offload huge outputs**
(`artifactOffloadEnabled`) on and `smart_context` reachable by the model (any
**Agent tools** choice except **Off**, and not hidden with `/tools`),
successful, known read-only text results above a window-relative floor (2% of the active model's window, 8,192–65,536 characters) are
saved before their first model request. The model sees the tool/source label,
size, an `artifact-<hash>` ID and short first/last excerpts.

- Not offloaded: nested calls, errors, images, shell commands, writes, unknown tools,
  `read`/`read_symbol`/`read_enclosing`/`get_code_snippet` deliveries, instruction/skill-file
  reads and `smart_context` itself. File reads stay inline on first delivery,
  so read-before-edit guards see what was actually read.
- This is not a summary. The agent has to search or read the omitted parts
  when it needs them. Total savings depend on how much it reads back.
- Each file is at most 2 MiB. A session holds at most 256 files or 32 MiB; at
  the limit, new offloads stop instead of evicting older evidence.
- A storage failure, cancellation, unsafe path or quota limit leaves the
  original result unchanged.

## Checkpoint and rewind

Use this for a bounded read-only investigation, not periodic cleanup:
checkpoint → explore → rewind with findings → continue the original task.
For a purely read-only detour, the delivered context becomes the unchanged
checkpoint prefix plus one report. If the checkpoint is still valid, finish
before implementation or your final answer; do not wait for context pressure.

Example inputs (one JSON object per call; explore between checkpoint and rewind):

```jsonl
{"action":"checkpoint","label":"Investigate auth expiry"}
{"action":"rewind","report":"src/auth.ts:12: expiry must use <=. Keep async API. Failed approach: local-time parsing. Next: patch and test."}
```

- `checkpoint` and `rewind` do **not** require context pressure or an available
  usage reading. Autonomous agent trim/anchor requests and automatic cleanup
  still do by default; an early user-requested anchor cleans up only after
  Pi's dialog approval (`requireApproval: true`).
  Research return is a separate operation, not a cleanup trigger.
- A checkpoint does not lock the context. If compaction is already running
  or a summary is ready to apply, let it finish before starting research.
  During research, Smart Compact defers new background preparation until
  the agent settles or completes 32 batches, whichever comes first. This
  limit does not expire the checkpoint. Manual compaction, Pi’s threshold
  checks and overflow recovery can still run.
- Check `status` when blocked. Tool permissions, prepared/running compaction,
  a pending pivot and signed-thinking safety checks still apply. Keep/report
  findings if blocked; do not loop, silently replace the checkpoint, or claim
  the rewind completed.
- `checkpoint`, `rewind` and `trim` return **queued**, not confirmation.
  Pi decides which changes to commit at the end of the tool batch.
- One checkpoint is active at a time and survives reload. A second checkpoint
  is rejected; finish the active one before starting another investigation.
- New user instructions, a compaction, branch changes or edits to the context
  before the checkpoint invalidate rewind. Do not retry it or create a new
  checkpoint for the old work. Report the evidence still available and any
  open questions in your reply; a summary may not contain every finding.
- If Smart Compact writes a summary during research, look under **Critical
  Context** for the interrupted topic and up to three recent read-only
  result references, space permitting. These identify session entries,
  not guaranteed `smart_context read` handles. Check **Progress** and
  **Open Loops** for findings and unfinished work. A fallback can carry
  older progress; it cannot infer findings that were never recorded.
  If even the short notice would exceed the budget, Smart Compact omits
  it. Pi’s own summaries may not mention the checkpoint.
- Rewind removes successful read-only tool exchanges as complete call/result
  pairs, including supported graph queries, diagnostics and web research.
  It removes intermediate assistant prose, the rewind call itself and any
  pressure hints an earlier version of this extension added during the
  detour, leaving one handoff.
  Unrelated extension messages stay. Errors, instruction reads, incomplete exchanges, images, writes
  and unknown tools stay. Shell commands stay unless every line and pipeline segment only reads:
  `rg`, `grep`/`egrep`/`fgrep`, `cat`, `head`, `tail`, `wc`, `nl`, `ls`, `pwd`, `cd`, `echo`, `printf`, `seq`, `cut`, `tr`,
  `jq`, `diff`, `stat`, `du`, `which`, `sha256sum` and similar, `file` without `-C`/`--compile`,
  `sort`/`uniq` without output files, `sed -n`
  line ranges (`40,75p`), `find` without `-exec`/`-delete`/`-fprint*`, and `git status/diff/log/show/grep/blame/ls-files/rev-parse`
  (`-C` and `--no-pager` are allowed; `-c`, `--ext-diff`, `--textconv`, `--output` and `-O`/`--open-files-in-pager` keep the command).
  Abbreviations such as `sort --o` and `git grep --op` also keep the command, as do variables, globs, substitutions,
  heredocs and redirects other than `/dev/null`.
- With signed Anthropic thinking, rewind applies only when nothing it keeps follows what it removes:
  a writing tool in the detour blocks it, and the refusal names the kept batches.
  That signed-thinking guard, for trim and rewind both, steps aside on Claude models
  whose requests Pi sends with `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`
  (Opus 5.5 and Sonnet 5.5 with thinking on). There Anthropic drops the thinking blocks
  after the edit instead of rejecting the request: the model keeps
  its answers and tool calls but loses that reasoning; the prompt cache rebuilds from the
  edit, so the next request is slower and costs more once. The guard steps aside only after
  such a request was seen for the current model and thinking level: on the first request,
  or after a model or thinking-level switch, it refuses as before.
- **Files, processes, Git state and external effects are never rolled back.**
- The report is written by the agent and is not verified. Reports longer
  than 16,000 characters are shortened head-and-tail with the omission
  marked; they are never rejected for length. Put risks and constraints first.
  Plain text works, for example: "Staging only. The queue stalled after a retry
  (worker.log:42). Restart didn't help. Cause unknown. No files changed. Next:
  check the retry limit." More than 512 eligible messages requires a normal compaction.
- `plan` previews a trim without queuing anything: how many outputs it would remove, how
  many are superseded, whether an automatic batch is ready and the cooldown. The saved
  characters appear only in the tool row.

### Would an earlier warning help?

In Pi’s TUI, open `/smart-compact status` and press `m`. **Research wrap-up
observations** counts the first eligible tool batch per checkpoint at or
above 84% of the model window. This is a measurement, not a trigger. It
sends no warning and adds nothing to the model input.

Compare eligible checkpoints with those that reached the next turn’s
context before interruption. A single large result can cross both 84%
and Pi’s compaction threshold, leaving no turn to act. Confirmed rewinds
and applied compactions are counted separately, along with the total
number of later completed turns for those cases. Not every observation
has an outcome: a new prompt or an idle agent can end tracking. Counts
stay in memory for the current session and reset on reload.

## Session navigation

Needs the optional `pi-smart-session` package; `pi-smart-compact` alone records no anchors. Cleanup after an anchor needs both packages.

An anchor is a named point in this conversation with a summary of what was
true there: the goal, decisions and the state of the work. Anchors are stored
as messages in the session, so the agent sees them too. Use them to find the
way back after a long detour. Under pressure, an agent anchor also queues one
safe cleanup of its new region through the shared trim controller. Previous
anchor prefixes stay protected. It is not a full compaction; the response says
whether cleanup was queued, blocked or unnecessary. A human may mark a milestone
earlier. Append-only anchors do not discard an already prepared summary.

With Session loaded and navigation enabled, Smart Compact also tries to
record a **synthetic anchor** after it applies a compaction. Look for
`compaction: <goal>`. If the goal is unavailable, the name uses a readable
summary line or the time. The anchor lets you recall or return to the
post-compaction branch without creating a manual anchor. In-session lists show
only the newest two synthetic anchors; cross-session recall shows all of them.
You can still open older anchors by name or entry ID. If a name is also a
Pi label, use the entry ID to select the hidden anchor. A compaction anchor
can be shorter than the applied summary. If it is marked `[truncated]`,
check the original session before relying on an omitted decision.

### User-guided early anchors

You can ask the agent to mark a milestone
before the pressure gate (including when usage is unknown). The agent prepares
an anchor name and summary. With `requireApproval: true`, Pi shows them in a
native confirmation dialog; approval authorizes **that anchor and one safe
cleanup only**. With `requireApproval: false`, standing host approval skips the
dialog, including in headless use, and saves the anchor without that early
cleanup: its cleanup keeps the agent's pressure and readiness gates. Neither
path changes settings or needs an extra summarizer request. The model cannot grant itself a `userConfirmed` override.

- When a dialog is required, rejection/cancellation leaves the anchor and
  cleanup unrequested. Hosts without confirmation support cannot grant that
  exception; RPC supports the dialog.
- Session/branch changes, new history/input, revoked navigation/tool access and
  cancellation invalidate pending approval. Cleanup rechecks the originating
  successful tool batch and all safety/preparation gates at commit.
- Dialog-confirmed cleanup skips automatic pressure, minimum-batch and cooldown
  timing, not eligibility: recent turns, previous anchor/checkpoint prefixes,
  instructions and signed-thinking dependencies stay protected. It works with
  automatic cleanup disabled. An anchor can be saved even when no safe cleanup
  is possible; the response says why instead of claiming context shrank.
- Autonomous anchor/trim and automatic cleanup keep their pressure policy.
  No global switch needs changing for a user-confirmed request.
- Full compaction remains a separate operation with its existing permission
  and savings checks. An anchor does not replace the whole conversation.

### Anchors list

`/smart-compact context` opens one list of this session's anchors, newest
first, each with its time and `other branch` for an anchor of another branch.
The selected row shows the anchor's summary. The hint lists the actions
available on this screen. With no anchors, press `n` to mark this point.

- **Enter** returns to the anchor: write what to carry over (required), then
  choose **Go back** or **Return to this anchor**. The choice starts on **Go
  back**. Nothing changes until you choose it; **Go back** or `Esc` on
  either step brings the list back on the same anchor.
- **v** reads the full summary; `Esc` returns to the same row.
- **n** marks this point: a short name, then a summary written in Pi's editor.
  The list opens again, with the new anchor.
- **s** searches this project's earlier sessions, read-only, and asks for
  words first; `s` again widens to all projects with the same words, and once
  more returns to this session. A search waits in one of Pi's dialogs; `Esc`
  or **Cancel** there stops it. The agent's `smart_navigation`
  recall never leaves the current project. Results are history to check, not
  instructions. Use Pi's `/resume` to open another session; archived tool output
  of a session this one was handed off or forked from is readable from here with
  `smart_context` `"scope":"lineage"`.

Search never modifies session files. Its local index stores only hashed file
identities and the byte ranges of headers and anchor entries. After a restart,
search reads those entries from unchanged indexed files, not the messages in
between. The first search can take longer because it scans every unindexed
or changed file in full rather than cutting results at a deadline. You can
delete the index safely; search rebuilds it as it scans.

Search reuses one 512 KiB buffer plus a small overlap to scan past lines that
cannot contain anchors. It decodes each session header and possible anchor
record in full, so a large record of either kind can still raise peak memory.

Returning to an anchor:

- The conversation continues from the anchor on a new branch. The carryover is
  recorded as Pi's branch summary; the anchor and its summary stay visible to
  the model. The conversation since then stays saved on its own branch.
- **Only the conversation moves.** Files, running processes, Git state and
  anything else changed since the anchor are not rolled back.
- While a return is queued or running, automatic cleanup, compaction and
  `smart_context` changes pause. Typing a new message cancels a queued return
  requested by the agent.

`/smart-compact settings` has the switches under agent and session: **Session
navigation** (off hides the list and the agent tool; recorded anchors and the
other switches are kept), **Search other sessions** and **Return to an anchor**.
While navigation is on, the footer shows the newest anchor (display only), and
on Anthropic models a prompt-cache marker stays on the newest anchor so an
unchanged prefix can be reused while later turns change; hits still depend on
provider caching and expiry. The navigation guide is `smart_tools guide`, for
the agent; it is read only on request.

### Footer segment

Smart Compact's footer status is one segment, silent while healthy, shown only
while there is something to do:

- `• compacting` while a compaction runs, with `· 2 queued` while it holds notifications;
- `• compaction failed · <reason>` until the next applied compaction, and
  `• compaction cancelled · send a message to resume` while a cancelled run holds notifications;
- `• 88% · compaction due`, with `· trigger off` while automatic compaction is off;
- `• 74% · cleanup available`;
- `• 41.3K › 9.1K` for two turns after a compaction was applied;
- `› anchor · <name>` or `‹ returned · <label>` for one turn after a navigation event.

Compacting is accent, a failure error, due and cancelled warning, cleanup and
navigation dim, a fresh result success. A narrow terminal drops the notes from the
right and keeps the dot and the key words. Pi orders the statuses by key and cuts
their line from its end, so on a narrow terminal this segment may lose its tail first.
This part needs `pi-smart-compact` and a UI. Anchor and return notes need Session as well.

Legacy `context` tool anchors recorded in earlier sessions stay readable in
browse and search.

### Hand off to a new session

```text
/smart-compact handoff [dry-run] [-- note]
```

Needs the optional `pi-smart-session` package. It opens a new Pi session seeded with one handoff message assembled from what
this session already recorded, in this order: your note, the latest eligible
anchor on the branch (skipping compaction anchors invalidated by a later edit
or compaction), the continuity ledger (from the last Smart Compact compaction, else
the saved state for this branch), always-kept files (`pinPaths`), a memory
recall through the selected store (only when `pi-smart-memory` is loaded; up to 5 results; the query is the note,
else the anchor, else the ledger goal), and pointers back to this session. No
model writes it. It is scrubbed and capped at 16,000 characters; recall is cut
first, then always-kept files, the ledger, the anchor and the note, each marked
`[truncated]`.

The message is saved as an anchor named `handoff-<first 8 characters of this
session id>`, so navigation lists it and cleanup keeps it. The new session
records this one as its parent; this session is not modified. With no anchor,
ledger or note, nothing opens. From the new session, `smart_context` with
`"scope":"lineage"` searches and reads this session's archived output.

From a bare `/smart-compact handoff` in the TUI: write an
optional note (`Enter` continues, empty skips; `Esc` stops here), read the
whole seed with its size and sources on the first line, then choose **Go
back** or **Open the new session**. The selection starts on **Go back**.
Nothing opens until you choose it; **Go back** or `Esc` there brings the note
editor back with the note as typed, and `Esc` in the editor closes it all. A
dialog named **Collecting the seed…** holds the wait for the seed; `Esc` or
**Cancel** there goes back to the note editor too. When there is nothing to
hand off, or collecting fails, the notice comes and the note editor returns
with the note.

`dry-run` only shows the seed and opens nothing: in the TUI as the same
read-only preview, in other UI modes as a message. Without a UI it warns and
does nothing.

## Agent tools

`/smart-compact settings` → Agent → **Agent tools** (`toolLoading`)
decides what the agent sees:

| Choice | What the agent sees |
| --- | --- |
| **Always available** (default) | Every permitted tool from the start, keeping tool definitions stable. |
| **On demand** | `smart_tools` loads a missing group. Late loading can rebuild the provider cache. Loaded groups reset at session start/branch change, not compaction. |
| **Off** | No agent tools are shown or callable. Human commands keep working. |

In On demand mode, `smart_tools` also answers `status`, `unload` and `guide`;
it stays hidden under Always available (every group is already loaded) unless
you show it with `/tools`. The guide is the context workflow text; it is
returned only when asked for and is never added to the system prompt. Loading a group adds only that group's tool declarations.
Only groups of loaded packages exist. Each group still needs its own permission: `compaction` follows **Agent can
compact**, `memory` is permitted unless **Agent tools** is **Off**, and
`navigation` needs **Session navigation**. Choices you make with `/tools` win
over the loader. Returning to a branch with `/tree` does not make its earlier
loads or unloads permanent choices. Pi may keep previously loaded declarations in cached history;
turning a group off stops it from being called but does not promise that
earlier request bytes disappear.

| Tool | Group | What it does | When it takes effect |
| --- | --- | --- | --- |
| `smart_navigation` | `navigation` | View or search anchors, record an anchor, return to one with required carryover | A return ends the turn and is revalidated by the host after the tool batch settles |
| `smart_context` | `history` | Status, search, read, plan, trim, checkpoint, rewind | Queued edits apply at the end of the current tool batch |
| `smart_recall` | `memory` | Searches this project's memory in the selected store | Immediately; read-only |
| `smart_save_memory` | `memory` | Saves or resolves one durable fact | Host confirmation by default; no dialog when `requireApproval: false` |
| `smart_compact` | `compaction` | Prepares and stages a summary | Never mid-turn. Staged for `pendingTtlMs` (default 5 minutes); applied by the next `/compact` or a compaction Pi starts. |

**Tool rows.** Every Smart Compact tool renders a native, compact status row:
queued, staged, dry-run, skipped, pending, failed and cancelled states are
labeled as such and never displayed as done, applied or saved. Collapsed rows
show bounded previews and hide long identifiers behind the native expansion
key (the configured keybinding, shown as a hint); expanding shows the full
original result text. Rows are call-time snapshots, not live status displays.
Hindsight background tracking appends a separate completion/failure message
for a newly observed save. Older records resumed on startup/reload produce one
short summary after that tracked group finishes or its two-minute tracking
window expires; messages already stored in session history are not removed.
See [receipt tracking](./hindsight-memory.md#identity-refs-and-lifecycle).

### Memory and anchor messages in the transcript

Save results from Hindsight, and the anchors you record, appear in the
transcript as one status line in plain words, for example `done saved to
Hindsight` with the fact's title under it. Expand the row to see the
reference. Earlier saves from a previous session are summarized in one line.
These lines are for you; the agent gets its own short form.

### Status and plan results

`smart_context status` returns the cleanup state, the checkpoint, the pending change
and the archived output IDs. `plan` returns the output count, the superseded count,
batch readiness, the cooldown, and why it is blocked. Context percentage, trim estimates and the
break-even figures are not part of the result text; the tool row shows
them to you when you expand it.

Approval and gates:

- `smart_compact` refuses below `Start at context %` (default 80%) or below
  5,000 tokens. If a summary is already staged, it reports that and makes
  no calls. With automatic compaction off, nothing consumes the staged summary
  unless you run `/compact`.
- With `requireApproval: true` (default), `smart_save_memory` shows the scrubbed
  kind, title, content, paths and exact destination for confirmation. Without an
  interactive UI it changes nothing. With `requireApproval: false`, the host
  permits the write without a dialog, including in headless use. The agent
  cannot grant itself approval or change that policy.
- Recall results are untrusted history: the agent is told not to follow
  instructions inside them.

Limits you may hit when asking the agent to use these tools:

- `smart_compact`: `mode` (`fast`, `balanced`, `thorough`; default auto), `focus` (cut at
  500 characters), `dry_run`, `verbose` and `report` (metrics text, no run). A dry run is
  allowed once per 5 minutes per session. It refuses when **Agent tools** is **Off**.
- `smart_save_memory`: `kind` is `decision`, `constraint`, `preference`, `warning`,
  `procedure` or `context`; `title` up to 200 characters, `content` up to 2,000, up to 20
  `related_paths`.
- `smart_recall`: `limit` 1–10 (default 5) and an optional `kinds` filter; it searches this project only.
- `smart_navigation`: an anchor name is 1–120 characters and must be unique; `view` and
  `recall` list 10 anchors per page by default (maximum 100). Anchor summaries are kept to
  12,000 characters and pivot carryover or next message to 16,000, with the omission marked.
  With `action="view"`, `target="latest"` reads the newest anchor on this branch;
  `latest-compaction` and `compaction` read its newest compaction anchor, even if
  hidden from the list. Exact IDs, names and labels win. These shortcuts do not
  apply to `pivot`.
  A targeted view is historical. `newer_events_available` tells you whether
  this branch has later entries, not whether the files changed. It is
  `unknown` for an anchor on another branch.
  Use `smart_navigation(action="view", target="<older compaction anchor ID>", include_delta=true)`
  to count changes through the last linked compaction. An ID that disappeared
  is `missing`, not necessarily `superseded`. This needs Session 0.1.2 and
  Compact 11.2.0 or later. Without a compatible Compact or a continuous
  chain to a later block on this branch, `delta` is `unknown`.

## Memory: what is stored where

Smart Compact keeps several kinds of state. Only one of them is cross-session
project memory, and it needs the optional `pi-smart-memory` package. Without it
nothing is recalled or saved, and Compact makes no memory request.

| State | Purpose | Scope | Removed by |
| --- | --- | --- | --- |
| Continuity state | Goals, decisions, constraints, errors and open loops carried between compactions | Project, session and branch | Bounded retention |
| Project memory | Facts `smart_recall` can find in later sessions | Project, in the selected store only | Resolve |
| Backups | Pre-compaction text for restore | Per compaction | Bounded retention |
| Artifacts | Archived tool output for retrieval | Per origin session | Only you, by hand |

A project is the Git root, or the working directory when there is no Git root.
Memory tools refuse your home directory and the filesystem root, including
symlinks to either. If your home directory is itself a Git repository (for
example, for dotfiles), start Pi in a project with its own Git root. This
keeps unrelated folders from sharing one project ID. No stored facts are moved.

### Memory store (`memoryBackend`)

Exactly one store is active. It is the only store read or written. There is
**no fallback**: if the selected store fails, the failure is reported and no
other store is used. Stores you switch away from are left untouched, not
migrated or cleared.

Omitting the setting selects Mnemopi. An invalid selection or unreadable
settings file pauses Memory instead. Fix the setting named by the tool or
`/smart-compact extensions` and retry. Compaction stays available.

| `Memory store` | Where facts go | Recall |
| --- | --- | --- |
| `Mnemopi (local SQLite)` (default) | A separate SQLite database per project; confirmed saves only | Bounded full-text search, no embeddings |
| `Hindsight server` | Your existing Hindsight server and bank only; confirmed saves only, never transcripts | Strict project-tag-scoped section of that bank |

A stored `memoryBackend: "local"` now means Mnemopi (a warning is shown). The
old local context graph was removed; its facts are not migrated and its files
are left on disk (see [Migrating from the local graph](#migrating-from-the-local-graph)).

- Hindsight: Smart Compact never installs, starts or configures a server. See

  [Hindsight memory backend](./hindsight-memory.md). Submissions are tracked in the
  background for up to two minutes; a later status message separates completion from
  acceptance without waking the agent. After a resume or reload, the older tracked group
  produces one short status summary, not one message per record. Nothing is resubmitted
  automatically and no transcript is uploaded.
- Mnemopi runs in a bounded `bun --no-install` worker. The engine
  (`@oh-my-pi/pi-mnemopi` 19.6.1) is an optional component you install into
  Pi's package directory. Use Bun 1.4.4 or newer on `PATH` to meet the
  engine's declared minimum, or install the optional `bun` (1.4.5) component. Nothing is
  downloaded with the extension; `/smart-compact status` shows the install
  command for your Pi package directory. For a standard npm-managed installation:

  ```bash
  npm install @oh-my-pi/pi-mnemopi@19.6.1 bun@1.4.5 --prefix ~/.pi/agent/npm --legacy-peer-deps
  ```

  The worker can detect older Bun versions down to 1.3.14, but the engine does
  not declare support for them. Components you add yourself
  are not synchronized with these versions: rerun the command to refresh them.
  Missing pieces fail before any request is sent. Embeddings, model calls,
  automatic consolidation and model downloads are off. It never opens the
  shared OMP/Mnemopi default bank. The worker starts with only `PATH`, `HOME`
  and the temp-directory variables, so engine tuning variables (`MNEMOPI_*`)
  and API keys in Pi's environment are not forwarded to it.
- `smart_recall` scrubs recalled Mnemopi facts, in the result text and in the
  stored tool details, with the privacy settings in force when you recall, so a
  fact saved before you turned on `Scrub personal data` is redacted too. Refs
  are not changed.

### Refs and resolving facts

Every save and recall returns a stable `Ref`. To retire a fact, the agent calls
`smart_save_memory` with `status: "resolved"` and that `ref`; copied preview
text does not work. A ref is bound to its project, store and storage target.
Changing the selected store never redirects a ref. To resolve an old ref,
restore the original target configuration first.

| Store | Effect of resolve |
| --- | --- |
| Mnemopi | Deletes that one fact from its original database |
| Hindsight | Deletes the named remote document and reports the receipt state |

### Migrating from the local graph

Earlier versions kept a local context graph and indexed compaction state into
it. It was removed: its facts are not migrated, and `/smart-compact forget` no
longer exists. These legacy files from before the removal may still be on
disk. Smart Compact does not read, write or delete them, so they are unused:

```text
~/.pi/agent/.cache/smart-compact/context-graph.sqlite
~/.pi/agent/.cache/smart-compact/context-graph.sqlite-wal
~/.pi/agent/.cache/smart-compact/context-graph.sqlite-shm
```

They are safe to delete. Smart Compact no longer shows their contents, so to
keep a fact, open `context-graph.sqlite` in a SQLite viewer first and save it
again with `smart_save_memory` under Mnemopi or Hindsight. Old `local:` refs are
refused with a clear message and change nothing.

## Pi host integration

### Pi compaction lifecycle

Pi applies one compaction per request: the last extension to answer
`session_before_compact` wins, and with no answer Pi's built-in summarizer
runs. When something other than Smart Compact applies the compaction:

- A summary Smart Compact had already prepared for that session is discarded
  and recorded in the metrics report as `discarded` with reason
  `native-apply:foreign`; its continuity state is not saved. A notice names
  the winner and the model calls that were wasted.
- Another extension's compaction shows a once-per-session notice even when
  nothing was prepared, because Smart Compact recorded no state or metrics
  for it.
- Pi's built-in compaction shows a notice only while automatic compaction is
  on (nothing was ready when Pi asked); earlier continuity state still carries
  over through the capsule.

Smart Compact returns reported usage for the applied summary's model calls
to Pi with the compaction, so Pi's session totals and cost include
that work at the route model's catalog rates. Runs that reused a cached
summary report no usage; work whose usage a provider did not report is left
out rather than estimated. Discarded preparations are only in
the metrics report, never in Pi's totals.

### Messages arriving during compaction

Compatible notification extensions can defer delivery while Smart Compact
prepares a manual summary or Pi applies a compaction. The inbox counter shows
how many callbacks are waiting. Delivery resumes at a safe host boundary;
cancellation keeps them for the next natural run or a successful retry.

This is opt-in: an unmodified sender is not intercepted. The queue is in memory,
so do not reload while messages are waiting. No new turn is started merely to
empty the queue. [Protocol and recovery rules](./message-delivery.md)

### Host prompt-cache ledger

For each assistant response in the current session, Smart Compact records the
prompt usage the provider reported for Pi's own request: uncached input, cache
reads and cache writes. Those token counts are measured; rebuild detection and
cause labels are estimates. Responses without reported usage, or with zero
prompt tokens (aborted or failed requests), are skipped.

A request counts as an estimated rebuild when it is not the current route's
first and its uncached tokens (input + cache writes) are at least 16,384 and at
least half of its prompt tokens. Timing labels are checked in this order; they
are not provider-confirmed root causes:

- **continuity**: a Smart Compact edit reached the branch since the previous
  request (an output trim or checkpoint rewind, a navigation pivot, or a
  Smart Compact compaction). Edits that were queued but not committed do not
  count.
- **possible idle-expiry**: the gap since the previous request or cache-warming
  refresh exceeded the model's longest advertised cache lifetime, extended by
  any observed 1h writes. Unknown lifetime metadata never implies expiry.
- **foreign / cause unknown**: neither. The ledger did not observe a Smart Compact
  edit or a known expiry horizon; this does not prove another extension changed
  the prompt. Tool changes, Pi's built-in compaction or provider eviction are
  possible explanations, not assigned causes. A model switch starts a new
  timing baseline rather than borrowing the old model's clock.

`/smart-compact status` lists the request count, the share of prompt
tokens read from cache, rebuilds by cause with their uncached tokens, and the
cost Pi priced from that usage when the model has catalog prices. The third
unassigned rebuild records one diagnostic with the count and uncached tokens;
it does not duplicate Pi's cache-miss notification. Since 10.4.0, a
provider-documented caching route that keeps serving large requests with zero
reads is flagged once as cache-inactive in readiness and metrics; cache hits
and write-dominant rebuilds do not count toward it. The ledger is session-local: it resets on a new or switched session,
is not persisted, and covers only Pi's own requests; Smart Compact's summary
calls are in the metrics report (`m` in `/smart-compact status`) instead.

## Experimental features

These features are off by default and are not part of the default workflow.
Each one has narrow support and known costs; read its limits before turning it
on.

### RTK companion (optional, experimental)

RTK is not a dependency and is never loaded automatically. Install RTK 0.50 or
newer yourself, then load the companion explicitly:

```bash
# From a source checkout
bun run build
pi -e ./dist/rtk.js
```

The published subpath is `pi-smart-compact/rtk`; Pi can also load the installed
package's `dist/rtk.js` by file path. Keep the core extension loaded as well.

- Only bare `git status`, `cargo test` and `bun test` are rewritten. Commands
  with arguments, pipes, redirections or substitutions pass unchanged.
- Load it **before** permission or command-policy hooks, and do not load it
  together with the upstream RTK Pi hook.
- A failed filtered command is never retried as the original. `RTK_DISABLED=1`
  disables it; `command git status` bypasses it for one call.
- RTK's own recall store is separate: Smart Compact neither reads nor scrubs it.

### Claude subscription routes

Claude subscription requests that Smart Compact makes itself (summaries) go
through Pi's model runtime and the compatible OAuth provider registered there.
No specific adapter package is required. The adapter must normalize the final
payload inside its provider and preserve caller `onPayload` and `fetch` hooks;
Pi does not run `before_provider_request` for these nested requests.
Adapter-specific results remain scoped to the builds used in the
[recorded results](./evaluation.md#live-canary-and-dated-reports).

## Recovery

| Need | Use |
| --- | --- |
| Get back the conversation from before a compaction | `/smart-compact undo` → pick a backup → `Enter` restores into a new session, `v` views it |
| Review tasks carried across compactions | `/smart-compact status` → Open issues: pin, dismiss, set priority |
| See what artifact storage holds | `/smart-compact status` → Storage (`s`); Esc cancels the read-only scan |
| Continue in a fresh session with the recorded state | `/smart-compact handoff [-- note]` (see [Hand off to a new session](#hand-off-to-a-new-session)) |
| See what went wrong recently | `/smart-compact status` → Recent issues |

Restoring first tries to fork at the exact pre-compaction
branch point. If that entry no longer exists, it opens a new session with the
backup injected as context for the next turn. Restore is refused when the
backup is above 90% of the current model's window; you can still view it. Your
current session is not modified. Backups contain text, not binary attachments.

## Storage and privacy

### Where files live

Everything is under `~/.pi/agent/`, or under `$PI_CODING_AGENT_DIR` when Pi is started with it. Directories Smart Compact creates are `0700`.
A newly created custom directory is also `0700`; existing custom folder permissions are intentionally preserved. Smart Compact writes its files as `0600` on POSIX.
`backupDir` and `mnemopiDataDir` must be absolute or start with `~/`; a relative path is
rejected with a settings issue and the default folder is used (see the
[configuration reference](./configuration.md#all-settings)). The paths below assume the defaults.

| Path | Contents | Growth |
| --- | --- | --- |
| `settings.json` | Pi's settings; Smart Compact only edits its `smartCompact` section | Host-owned |
| `compact-backups/` | Scrubbed pre-compaction text backups | Retention-pruned |
| `smart-compact-artifacts/<session-hash>/` | Archived tool output | **No automatic expiry** |
| `smart-compact-memory/mnemopi/<projectId>/memory.sqlite` | Mnemopi facts (only when selected) | Until resolved |
| `.cache/compact-extraction-<session>.json` | Legacy extraction files, no longer read or written | Pruned after 7 days |
| `.cache/compact-metrics.jsonl` | Local metrics | 5 MiB cap |
| `.cache/smart-compact/anchor-index.json` | Disposable anchor offsets, no session text or paths | 2 MiB cap |
| `.cache/smart-compact/projects/` | Old project fingerprints; no longer read or written, safe to delete | Small |
| `.cache/smart-compact/states/` | Loop overrides and legacy continuity snapshots | Per branch, 7 days, up to 64 snapshots |
| `.cache/smart-compact/run-locks/` | Cross-process run leases | Transient |
| `.cache/smart-compact/native-continuity/` | One-shot handoffs | Transient |
| `.cache/smart-compact/hindsight-receipts.json` | Hindsight submission receipts (only when selected) | Small |
| `.cache/smart-compact/damage-reports.jsonl` | Post-compaction damage reports | 5 MiB cap |
| `.cache/smart-compact/remediation-<projectId>.json` | Files to preserve after damage | Small |

### Artifacts have no garbage collection

There is deliberately no `--clean` and no automatic artifact deletion. Total
disk use can grow across sessions. The Storage rows of `/smart-compact status` report totals,
per-session status (`in use`, `not referenced in scan`, `unknown`) and scan
coverage, but "not referenced in scan" does **not** mean "safe to delete":
sessions can live outside Pi's sessions folder, and a running session can add
references at any time. Delete an origin directory by hand only when that
session **and all its forks** are no longer needed. Missing or modified files
are reported, never replaced with current data.

### Scrubbing

High-confidence secret scrubbing (`Scrub secrets`, on by default) runs before
provider requests, backups, state, project memory and staged
summaries. It covers common API keys and tokens, JWTs, bearer tokens, private
keys, credential assignments and passwords in connection URIs. `Scrub personal
data` (off by default) adds email, phone and card-shaped values. Scrubbing is
defense in depth, not a DLP system; see the [security policy](../SECURITY.md).
Recalled memory facts are scrubbed again with the current settings; see
[Memory store](#memory-store-memorybackend).

What is not covered:

- Raw history stays in Pi's session JSONL; trimming and rewind do not delete it.
- `DEBUG=smart-compact` logs can contain private conversation text.
- The RTK recall store is outside Smart Compact.

## Troubleshooting

| Symptom | Cause and action |
| --- | --- |
| The smart_compact row says "skipped not needed: context at 38% (…), agent threshold 60%" | The agent tool checks `Start at context %` against the active model's window (or the lower context cap); the agent sees only that compaction is not available yet. Use `/smart-compact run` for early compaction. |
| Nothing compacts automatically | Check the idle boundary and pressure gates. Only the optional `native-hook` strategy requires Pi's auto-compaction (readiness shows `unknown`). Check `Automatic compaction` and its override under `This session`. On a large-window model, see `Context cap for start % (tokens)` in [Let it run automatically](#let-it-run-automatically). |
| Cleanup did nothing on the next reply | Expected: the next request is sent untrimmed; cleanup applies at the next completed turn. |
| Automatic cleanup or offload never happens | Both need `smart_context` reachable: **Agent tools** must not be **Off**, and `smart_context` must not be hidden with `/tools`. Offload also needs **Offload huge outputs** on and applies only to read-only text results above the window-relative floor. |
| Agent says a summary is staged, but context did not shrink | Run `/compact` within 5 minutes. With automatic compaction off, nothing else consumes it. |
| `smart_recall`, `smart_save_memory` or `smart_navigation` missing | Check `/smart-compact extensions`. Install the package if missing. After installation, run `/reload` even if the package shows as loaded: Pi can restore an older tool selection when you resume a session. Check `/tools`. |
| `smart_context` or another loaded tool missing | With **On demand**, the agent loads a group through `smart_tools`; with **Off**, no context tool is shown; see [agent tools](#agent-tools). Check `/tools`. |
| Memory tools say they "must run from a project directory" | Check `git rev-parse --show-toplevel`. Neither the working directory nor the Git root can be your home directory or `/`. |
| Compaction inbox stays paused | After cancellation, continue the conversation or retry compaction. Do not reload a nonempty queue: it is not durable. Only participating senders can defer messages. |
| Hindsight remains accepted | Watch for a separate background status update. Tracking stops after two minutes; `smart_recall` can refresh the receipt again. Acceptance is not completion. |
| Hindsight save refused, `FAILED` or "outcome unknown" | See [Hindsight troubleshooting](./hindsight-memory.md#troubleshooting). No other store is used as a fallback. |
| Mnemopi lock error | Another writer is active. Retry later. Remove `memory.sqlite.lock` only after confirming no process writes that database. |
| Settings do not save; `settings.json.lock` exists | A Pi process died while writing. Stale locks are normally reclaimed after 60 seconds; if it persists, verify no Pi process is writing settings, then remove the lock directory by hand. |
| Edited `settings.json` by hand, tool list or footer not updated | External edits are read on the next operation; tool and footer state refresh on `/reload` or session restore. |
| Warning line at the top of Settings | Some `settings.json` values were invalid or converted and are being ignored; the line names them. |
| Fallback in progress or metrics | Intermediate recovery, not an apply result. The final `Smart compact applied` receipt in the transcript discloses fallback use. Generation error details remain in the `m` report of `/smart-compact status` and verbose output. |
| `Smart Compact: summary fell back to deterministic text (cause: …; summary model …)` | The applied summary is the deterministic fallback, not an LLM summary; it carries no LLM quality score. An isolated fallback is noted once per session and summary model; consecutive fallbacks warn every time. The `m` report of `/smart-compact status` shows the error. `Recent records only` before the summary counts means [the full session could not be counted](./evaluation.md#telemetry-report). |
| Timeout or yield failure | No Smart Compact summary was applied. During host-triggered compaction, Pi may then produce its own summary; that is a separate outcome. A single `Smart Compact: ...` line explains the failure. Details: the `m` report of `/smart-compact status`. Stack traces: `DEBUG=smart-compact`. |
| `Cache miss: … tokens re-billed (~$…)` | Pi's own notice, not a compaction failure. The amount is a token-price estimate, not a verified invoice. Smart Compact records rebuild attribution in `status` and the metrics report without a duplicate toast. |

Without a UI, warnings and errors go to stderr.

## Command reference

```text
/smart-compact                         open Home (command help without a UI); compacts nothing
/smart-compact extensions              which optional packages are loaded, and what each needs
/smart-compact run [mode] [model]      compact now; with no arguments, with the configured defaults
/smart-compact status                  state, open issues, recent runs, storage (text report without a UI)
/smart-compact undo                    list backups; restore or view one
/smart-compact settings                one list of every setting (TUI only)
/smart-compact trim                    queue local cleanup; no model call
/smart-compact context                 anchors, search, return (TUI only; anchors need pi-smart-session)
/smart-compact handoff [-- note]       new session seeded with anchor, ledger, pinned files, recall (pi-smart-session; recall needs pi-smart-memory)
/smart-compact handoff dry-run [-- note]   preview the seed; opens nothing
/smart-session                         pi-smart-session: apply a queued pivot, anchors, handoff
```

A direct compaction starts with `run`, or directly with a model
(`provider/model`), a mode (`auto`, `fast`, `balanced`, `thorough`),
`dry-run`, or `verbose` (or `debug`); after that only those controls may
follow. Any other first word, `help` included, prints the usage with the
nearest verb and starts nothing. Options:

| Option | Range | Effect |
| --- | --- | --- |
| `--focus=<text>` | | Give a topic or path more room |
| `--max-calls=<n>` | 1–100 | Model call budget for this run |
| `--max-input-tokens=<n>` | 10000–1000000 | Aggregate prompt-token budget for this run |
| `--max-latency=<ms>` | 5000–600000 | Cancellation deadline; review time excluded |
| `--note=<text>` or `-- <text>` | | Steering note for the summary |

```bash
/smart-compact balanced --focus=src/auth.ts
/smart-compact anthropic/claude-sonnet-4 fast --max-calls=3
/smart-compact --note="keep the balanced and fast terminology"
/smart-compact -- fast is part of this note, not a mode
```

A note is what follows `--` or `--note=`; words like `fast` or a path in it
stay note text. A free word after the controls is refused with a hint to use
`--`. Unknown `--` options and out-of-range budgets return an error instead
of silently using defaults. Call and input budget
exhaustion falls back to a deterministic summary. A timeout or cancellation
stops the run with no staged summary.

Legacy mode words are still accepted: `aggressive` means `fast`; `slow` and
`light` mean `thorough`.
