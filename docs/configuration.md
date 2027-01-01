# Smart Compact configuration

[Overview](../README.md) · [Documentation](./README.md) · [User guide](./guide.md)

This page lists every setting, its default and how settings combine. For
task-oriented instructions, start with the [user guide](./guide.md).

All extension settings live under `smartCompact`. Open
`/smart-compact settings` to inspect effective values before editing a file.
Defaults describe the current checkout; use the [changelog](../CHANGELOG.md)
to compare it with your installed version.

## Contents

- [Where settings live](#where-settings-live)
- [How settings combine](#how-settings-combine)
- [Presets](#presets)
- [Automatic strategies](#automatic-strategies)
- [Modes and budgets](#modes-and-budgets)
- [Models and reasoning](#models-and-reasoning)
- [Context hygiene and archives](#context-hygiene-and-archives)
- [Agent tools and session navigation](#agent-tools-and-session-navigation)
- [Memory](#memory)
- [Privacy and backups](#privacy-and-backups)
- [All settings](#all-settings)
- [Experimental settings](#experimental-settings)
- [Block engine](#block-engine)
- [Legacy and removed keys](#legacy-and-removed-keys)
- [Examples](#examples)

## Where settings live

Global settings are stored in the `smartCompact` section of
`~/.pi/agent/settings.json` (Pi's own settings file). Only this global file is
read for `smartCompact`. When `PI_CODING_AGENT_DIR` is set, that directory
replaces `~/.pi/agent` here and in the default backup and Mnemopi folders below.

| Way to change | Notes |
| --- | --- |
| `/smart-compact settings` | Grouped by scope and task (TUI only) |
| Edit `settings.json` | Any key; read on the next operation |

`This session` changes only the current branch. The other groups apply to
all projects: `Compaction`, `Models & budgets`, `Agent`, `Context` (`Context & navigation`
with Session), `Memory` (with Memory) and `Privacy & storage`. Rows and groups for a package that is not loaded
(`pi-smart-session`, `pi-smart-memory`) are hidden; their stored values are kept
and work again once the package loads. There is no `enabled` flag: loading a package
is the opt-in. `/smart-compact extensions` shows what each package needs. Find the mode preset under `Compaction` and
model routing under `Models & budgets`. Enter or Space opens or cycles a row;
Esc goes back one level. Stored keys and values are unchanged.

Settings list behavior:

- `•` marks an explicitly saved value, even if it equals the current default.
- `r` resets the selected row: the key is removed from `settings.json` so the
  built-in default applies again. On a `This session` row, `r` goes back to
  `inherits`.
- Rows that depend on another setting stay visible, marked inactive with the
  reason (for example "used only when Memory store = Hindsight server").
- The retention rows (`Backup retention`, `Cache retention`) are read-only and
  show the numbers the code uses.
- Invalid or converted values in `settings.json` are listed in one warning line
  above the list.
- Each change is validated as a whole before writing. A preset is one atomic
  write. Other Pi and extension keys are preserved.

Writes use a lock directory, `~/.pi/agent/settings.json.lock`. While another
process holds it, a write waits about two seconds and then fails. A lock left by
a process that has exited is reclaimed automatically. If writes keep failing,
verify that no Pi process is writing settings, then remove the lock directory by
hand.

Compaction uses defaults for rejected values or unreadable settings and
reports a warning. Memory pauses instead if defaulting could change its
destination or remove authentication. See [selection rules](#memory-selection).

### When changes take effect

| Change | Takes effect |
| --- | --- |
| Agent access, automatic compaction, footer status, memory tool exposure (from the TUI) | Immediately; tool schemas and prompt guidance update on the next agent turn |
| Mode, models, budgets, privacy, paths, profiles, monitoring | Next compaction or indexing; a running compaction keeps its starting configuration |
| Hand edits to `settings.json` | Next operation (the file's modification time is checked). Active tools and footer refresh on `/reload` or session restore; no file watcher runs. |

Changing agent-tool settings from the TUI re-applies the tool list at once.
In optional lazy mode, loaded groups are forgotten at session start and branch
changes, but retained across compaction to preserve the tool prefix; see
[agent tools](./guide.md#agent-tools).

## How settings combine

From lowest to highest precedence:

1. Built-in defaults.
2. Global `smartCompact` settings in `~/.pi/agent/settings.json`.
3. Branch overrides (`This session` rows) for three settings only.
4. Per-run options on `/smart-compact` or the `smart_compact` tool (mode, focus
   and budgets).

Hard caps apply on top of all of them, for example the
[automatic run cap](#automatic-runs-cap).

### Branch overrides

The `This session` rows hold sparse overrides stored in the session history, not in
`settings.json`. Moving in Pi's session tree restores each branch's overrides.

| Row | Values | Overrides |
| --- | --- | --- |
| `Agent can compact` | `inherits`, `Follow Pi`, `Allowed`, `Not allowed` | `agentToolAccess` |
| `Automatic compaction` | `inherits`, `enabled`, `disabled` | `autoTrigger` |
| `Footer status` | `inherits`, `enabled`, `disabled` | `showStatus` |

`inherits` means "use the saved setting". Each row shows the effective value.

## Presets

Presets are shortcuts. The current preset is derived from the stored flags;
nothing new is stored.

### How it runs

| Preset | `autoTrigger` | `autoTriggerStrategy` | `contextHygieneEnabled` | `agentToolAccess` |
| --- | --- | --- | --- | --- |
| `Pressure-first (default)` | `true` | `settled` | `true` | `inherit` |
| `Manual only` | `false` | unchanged | `false` | `disabled` |
| `Manual + agent` | `false` | unchanged | `false` | `enabled` |
| `Cleanup only` | `false` | unchanged | `true` | `disabled` |
| `Fully automatic` | `true` | `settled` | `true` | `disabled` |

`Pressure-first (default)` is the built-in default, not a preset you pick.
Cleanup timing defaults to pressure-only. Other combinations are shown as `Custom`. Existing
`native-hook` configurations are not migrated to `settled`.

### Models

| Preset | Effect |
| --- | --- |
| `Chat model` | Both routes use the model you are chatting with (both model keys `null`) |
| `Choose summary model` | Sets `summaryModel`; the map route inherits it |
| `Advanced model routing` | Set each route separately |

## Automatic strategies

`autoTrigger` is the master switch for Smart Compact's own automatic
compaction. `autoTriggerStrategy` chooses how it starts.

| `autoTriggerStrategy` | TUI label (`Start when`) | Who decides when | Needs Pi auto-compaction |
| --- | --- | --- | --- |
| `native-hook` | `Before Pi's compaction` | Pi | Yes |
| `settled` (default) | `When idle` | Smart Compact, at an idle boundary | No |
| `background` | `Prepare in background` | Smart Compact; also prepares early | No |

Rules that hold for all strategies:

- `autoTrigger: false` disables **both** `settled` and `background`, and
  `native-hook` replacement. It does not disable Pi's own compactor. Changing
  the strategy never turns a disabled trigger back on.
- All strategies use Pi's normal compaction lifecycle. A summary is committed
  only when Pi confirms the matching compaction.
- For compaction, `requireApproval` applies to manual runs only. It also controls
  confirmation for early-anchor cleanup and explicit memory save/resolve.

### native-hook: passive

Smart Compact acts only when Pi starts a compaction. `minContextPercent` is a
**replacement gate**, not a schedule: below it, Smart Compact lets Pi's own
summary run. Overflow recovery skips the percentage gate. Extensions cannot read
whether Pi's auto-compaction is enabled, so readiness reports it as `unknown`,
not as on. If it is off, nothing compacts automatically.

### settled: idle boundary

At the next idle, queue-empty boundary where context is at least
`minContextPercent` of the active model's window (and at least 5,000 tokens),
Smart Compact asks Pi to compact. A running tool loop is not interrupted. Every
finished attempt starts a 10-minute cooldown, including errors, synchronous
host failures and missing-callback timeouts, so repeated idle events do not
spend another compaction budget. Confirmed compactions also start the cooldown.
Manual requests and Pi's own threshold and overflow triggers stay available.

### background: early preparation

Like `settled`, but a summary is prepared earlier, on a completed turn's
snapshot, without adding a tool call or blocking the next turn. Preparation
hides latency, not cost: an unused summary still spends its model budget.

| Item | Value |
| --- | --- |
| Prepare gate | `prepareContextPercent`; must be 0–100 and strictly below `minContextPercent` |
| `prepareContextPercent: null` (Auto) | Starts 12.5% of the apply-token threshold earlier, bounded to 8,192–32,000 tokens |
| Concurrency | One speculative task per extension |
| Retry cooldown | 10 minutes |
| Ready result lifetime | `pendingTtlMs` (default 5 minutes) |
| Context hygiene | Pressure-gated trims run even if `contextHygieneEnabled` is off, below the compaction gate and only with break-even; at the gate the due compaction replaces the context instead. A batch planned when the prompt cache has already expired commits cold with hygiene enabled. |

Example: with `prepareContextPercent: 60` and `minContextPercent: 70` in a 200k
window, preparation starts at 120k and applies at 140k. With Auto and an 80%
apply gate in a 200k window, preparation starts at 140k (160k minus a 20k lead).

At apply, the prepared summary is revalidated against session, branch,
projected content, model, effective system/tool definitions, configuration, target and response headroom. A
changed, expired or unfinished preparation is discarded, and Smart Compact
falls back to a normal run or Pi's own compactor. New messages after the
snapshot stay verbatim. When cleanup changes the context first, preparation
waits for a later boundary. Preparation is silent while healthy; its state
appears in the effective-state view (`/smart-compact status` and the metrics report).

### Context cap for automatic percentages

`maxContextTokens` (default `0`, off) caps the window that automatic trigger
percentages are measured against: `min(model window, maxContextTokens)`. It
applies to the `native-hook` replacement gate, the `settled` trigger, the
`background` preparation window and the automatic run's admission gate. With
`maxContextTokens: 200000` and `minContextPercent: 60`, a 1M-window model
compacts from 120k tokens instead of 600k.

It does not change model requests, the model window Pi reports, Pi's own
compaction threshold, summary and retention sizing, or the hard response
headroom checked before a summary is applied; those keep the real window. A
cap at or above the model window has no effect. When a model window exceeds
400k tokens and no smaller cap is set, `/smart-compact status` shows a warning while automatic
compaction is on.

### Automatic runs cap

Automatic runs (native-hook, settled and background) are capped at **300
seconds** and **four model calls**. `autoTriggerTimeoutMs` defaults to 300,000
ms and accepts up to 300,000 ms; the effective automatic deadline is
`min(autoTriggerTimeoutMs × provider timeout multiplier, 300 s)`. The call cap is
`min(mode call budget, 4)`. When an automatic run times out or fails, it unwinds
so Pi's own compactor can run.

Manual runs are not subject to this cap; they use `maxLatencyMs` (default: no
limit) and the mode budgets below.

## Modes and budgets

All modes run the block engine; see [Block engine](#block-engine).

| Mode | Calls | Prompt tokens | Output tokens | Summary budget | Recent tail kept raw | Context target |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `fast` | 3 | 100K | 20K | 3K | 10K | 30% |
| `balanced` | 6 | 200K | 40K | 6K | 20K | 40% |
| `thorough` | 8 | 300K | 80K | 10K | 30K | 50% |

- `auto` (default) is a selector, not a fourth policy. It picks `fast` below
  70% context or at 85% and above, and `balanced` in between.
- A reasoning summary model adds 16,384 output tokens of thinking headroom per
  allowed call (automatic `fast`: 20K + 3 × 16,384).
- For agent runs and background preparation the mode's context target is
  binding: a plan that cannot reach it is not used. Once Pi has started a
  compaction, the target is a goal. Declining would only make the main model
  write the summary, which costs more and takes longer. The 10% minimum saving
  still applies. Manual runs keep the mode's recent tail instead.
  Recent turns stay raw only if they fit the planned tail.
- The summary and tail sizes come from the profile each mode uses (`fast` →
  `aggressive`, `balanced` → `balanced`, `thorough` → `light`). Change them in
  the `Mode budgets` rows (`profiles`), which list them by mode:
  `Fast`, `Balanced`, `Thorough`. `auto` uses the budgets of the mode it picks
  for the run.

### How a budget is chosen

For calls (`maxLlmCalls`) and prompt tokens (`maxLlmInputTokens`):

| Source | Result |
| --- | --- |
| Per-run option on `/smart-compact` (`--max-calls`, ...) | Used as given, even above the mode limit |
| Agent tool (`smart_compact`) | No per-run budget options; the configured ceilings and mode limits govern |
| Config value `0` | The mode limit |
| Config value above `0` | `min(config value, mode limit)` |
| Automatic run | Additionally capped at 4 calls and 300 s |

With the default `maxLlmCalls: 8`, every mode keeps its own limit, because 8 is
not below any mode's call limit. A config value can only lower the limit.

Per-run options accept narrower ranges than the settings:

| Budget | Per-run option | Setting |
| --- | --- | --- |
| Calls | `--max-calls`: 1–100 | `maxLlmCalls`: 0–100 |
| Prompt tokens | `--max-input-tokens`: 10,000–1,000,000 | `maxLlmInputTokens`: 0–1,000,000 |
| Deadline (ms) | `--max-latency`: 5,000–600,000 | `maxLatencyMs`: 0 or 5,000–7,200,000 |

Map calls leave at least one call for the reducer. This does not raise call,
token or time limits, and cannot guarantee provider success.

Running out of calls or tokens falls back to a deterministic summary. A deadline
or cancellation stops the run: no staged summary, no apply, and a manual
timeout does not start Pi's compactor.

### Provider capability guards

- Every request is clamped to the model's advertised output limit before it is
  reserved and sent. 4,096 tokens of SDK headroom are also reserved.
- The model picker and `status` check planned requests against each
  model's window. Models that cannot fit are unavailable with a reason. Sizes
  known only after generation are rechecked before each request.
- ChatGPT/Codex subscription endpoints reject output-limit fields. Smart
  Compact uses a client-side per-call watchdog (derived from the
  output limit, 15–90 s) and a streamed-output ceiling instead. This is not a hard provider
  limit.
- Missing or partial provider usage is estimated conservatively.

## Models and reasoning

| Route | Key | TUI label | Default |
| --- | --- | --- | --- |
| Summary (reducer and single pass) | `summaryModel` | `Summary model` | The chat model |
| Map (batch notes) | `segmentationModel` | `Map model` | The summary model |

Model values are `provider/model` strings. Manual, agent and automatic runs use
the same routes. Choosing a summary model never switches the chat model.

| Key | TUI label | Default | Values |
| --- | --- | --- | --- |
| `summaryThinkingLevel` | `Summary thinking` | `minimal` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `null` (provider default) |
| `segmentationThinkingLevel` | `Map thinking` | `minimal` | Same, for map calls |

`summaryThinkingLevel` covers the reducer and single-pass calls. Both default to
`minimal` because reasoning tokens add up over multi-call compaction. An
explicit call-level reasoning option takes precedence. A reasoning route
gets 16,384 more completion tokens for thinking on every request; stated output targets do not change.

Choosing a route based on evidence is covered in
[provider routing evidence](./evaluation.md#provider-routing-evidence).

## Context hygiene and archives

Pressure-gated automatic trimming is on by default; offload
remains opt-in. Automatic trimming and offload run only
while the model can reach `smart_context`: active, or loadable through
`smart_tools` in On demand mode. With agent tools `off`, or `smart_context`
hidden with `/tools`, new automatic trims and offloads stop; existing archives
stay on disk and manual `/smart-compact trim` still works.

| Key | TUI label | Default | Effect |
| --- | --- | --- | --- |
| `contextHygieneEnabled` | `Automatic cleanup` | `true` | Batched, recoverable trimming. Needs 16,384 characters of net savings and eight assistant turns since the last trim, rewind or compaction. Works with `autoTrigger: false`. Each compaction also shortens old tool output it keeps, to make room for earlier turns. |
| `artifactOffloadEnabled` | `Offload huge outputs` | `false` | Saves eligible read-only text results above a window-relative floor (2% of the active model's window, bounded to 8,192–65,536 characters) before the model sees them. Independent of pressure gates. |
| `pinPaths` | `Always-kept files` | `[]` | Paths every summary must keep |

User-guided early anchors use Pi's native confirmation when `requireApproval`
is on; turning it off provides standing host approval and skips that dialog.
Standing approval saves the anchor but is not consent to early cleanup: its
cleanup keeps the agent's pressure and readiness gates. There is no model-settable override. A dialog approval is scoped to one anchor/cleanup;
`contextHygieneEnabled: false` disables periodic cleanup and shortening at compaction, not explicit confirmed
work. Tool/navigation permissions, prepared work and signed-thinking guards
still apply; the last steps aside on Claude models whose requests Pi sends with
`drop_block`, once one was seen for the current model and thinking level (the
[guide](./guide.md#checkpoint-and-rewind) has the trade-off). See [user-guided anchors](./guide.md#user-guided-early-anchors).

### Fixed hygiene limits

These limits are not configurable. Behavior and examples are in the guide's
[Clean up tool output](./guide.md#clean-up-tool-output).

| Item | Limit |
| --- | --- |
| Trim per boundary | At most 32 outputs of 2,048+ characters (512+ for outputs a later call edited or re-read in full; large stale content goes first, small stale content last); the latest four assistant turns stay |
| Trimmed output types | Successful text from read-only tools, shell (`bash`) output and `process` `output`/`list` results whose call stays in context, and `smart_context` `read` pages (their markers point back at the source ID). Old `ad-process:notification` messages, and `agent_mesh` deliveries a later successful `agent_mesh` `reply` answered by `reply_to`. Errors, writes, other `process` actions, unknown tools, mixed turns, `agent_mesh` tool results and unanswered deliveries stay whole. |
| Digest marker | At most 6 lines and 400 characters: retrieval line, call subject, first output line, up to three error/warning lines. A notification keeps `process <name> (<id>) <status> [exit code]` and its summary; a peer message keeps `answered agent-mesh message <id> from <sender>` and its first line |
| Order within the 32 | Read-only outputs whose path a later call writes, edits or deletes; then those read again in full later (a plain `read` without `offset`/`limit`); then the rest, each in session order. Markers note `(superseded: edited later)` or `(superseded: read again in full later)`. Paths compare after `path.normalize` only (relative never matches absolute). Superseded outputs are also eligible from 512 characters instead of the general 2,048 floor: they are removed because they are stale, not to save space. |
| Integrity | Trim and rewind records store a SHA-256 and length of each archived output; `smart_context` `read`/`search` refuse text that no longer matches. Records from earlier versions have no hash and are read as before. |
| Automatic cleanup batch | At least 16,384 characters of net savings and eight assistant turns since the last trim, rewind or compaction |
| Offload | Read-only text results above the window-relative floor (2% of the active model window, bounded 8,192–65,536 characters); each artifact at most 2 MiB; at most 256 files or 32 MiB per origin session, after which new offloads stop |
| Retrieval | At most 4,096 characters per `read` |
| `scope: "lineage"` | Follows `parentSession` headers (handoff or fork) at most 3 levels, reads only files of at most 64 MiB, stops at a missing file or a cycle, and never writes them. Search limits apply across all sessions, active branch first. |
| Artifact retention | No expiry or garbage collection; see [storage](./guide.md#storage-and-privacy) |

### Automatic trim timing

By default, automatic cleanup is considered only at the shared early gate:
`prepareContextPercent`, or the adaptive lead when null. Between that gate and
`minContextPercent`, a ready trim must also pass the cache break-even check

below. An unknown price or poor payback leaves history unchanged at that
boundary; if the prompt cache has already expired, the ready batch commits
as a cold trim instead (below). At the compaction gate, freeing context takes
priority over cache economics, unless automatic compaction (`settled` or
`background`) is due when the turn settles: then automatic and agent trims
are skipped, since the compaction replaces the context they would rewrite.
Human trims and dialog-confirmed anchors still apply. A 400k policy window with the default 80% apply
gate considers economical cleanup from 288k and allows pressure cleanup and
compaction from 320k. Unknown usage does not authorize automatic cleanup.
First-delivery offload and metadata checkpoints do not rewrite cached history. Explicit research rewind
is also independent of pressure: it returns to a valid checkpoint with a report,
subject to the same branch, permission, preparation and safety checks.

Cache economics apply to automatic trims below the compaction gate. A batch
planned when the cache has already expired commits cold (with
`contextHygieneEnabled: true`), because rewriting an expired prefix costs nothing.
Let `X` be the estimated tokens a batch removes (net of its markers) and `T`
the estimated tokens of every message from the first trimmed output to the
end, the part of the prompt cache a trim rewrites. For `openai-codex`, `T`
covers every message: 6 of 11 observed trims there lost the whole cached prompt. With the active model's
catalog prices, `r = cacheRead / input` and `w = cacheWrite / input` (`w = 1`
when no write price is listed). The trim pays back after
`N* = ((w - r) × T) / (r × X)` further requests (`0` when cache reads are
free). `N* ≤ 24` and the 16,384-character savings floor are fixed.
Planning is tail-aware: eligible outputs sorted by branch position form a
prefix-drop frontier, and the largest batch whose first edit still pays back
its rewrite wins, so one early low-value output no longer blocks the rest.

At a completed turn boundary a ready batch commits with cause:

- `pressure` when usage reached the compaction gate and no automatic
  compaction is due (`autoTrigger` off or `native-hook`);
- `break-even` when `N* ≤ 24` and the early cleanup gate is reached;
- `cold` when the prompt cache has already expired at the boundary. The
  horizon comes from Pi's model `promptCache` metadata (seconds), not a universal
  five-minute TTL. Since the chosen retention tier is not recorded, the longest
  advertised tier is used; an observed 1h write can extend it. Short tail writes
  never shorten an older 1h prefix. A different model or context epoch cannot
  supply the clock. Missing/invalid lifetime metadata disables `cold` timing, not
  manual cleanup or pressure-based cleanup.

An unknown price only allows `pressure` at the compaction gate and `cold`
(the latter still needs lifetime metadata). Manual and permitted agent trims
commit at the next boundary (causes `manual`, `agent`). Below the compaction
gate, a priced agent trim or anchor cleanup with `N*` above the limit is refused.

A Pi cache-warming refresh counts as a response for this expiry. Prices and
cache lifetimes here are heuristics, not measured provider cache behavior.

Trim/rewind refuse edits that would invalidate retained signed Anthropic
thinking. Keeping thinking bytes unchanged alone is insufficient.
A new anchor can request one safe cleanup of its new region before first replay;
previous anchor prefixes and recent turns remain protected. Anchor creation alone
does not invalidate an append-only background snapshot.

## Agent tools and session navigation

The `Agent` and `Session` groups of `/smart-compact settings`. Session rows need `pi-smart-session`; `pi-smart-compact` alone exposes `smart_compact` and `smart_context`.

| Key | TUI label | Default | Effect |
| --- | --- | --- | --- |
| `toolLoading` | `Agent tools` | `eager` | `eager` (Always available): permitted tools are present from the start, keeping their prefix stable; the `smart_tools` loader itself stays hidden, since every group is already loaded. `lazy` (On demand): Compact loads groups through `smart_tools`; late loading can rebuild the cache. When Compact is absent there is no loader, so standalone tools stay available unless set to `off`. Loaded groups reset at session start/branch change, not compaction. `off`: no agent context tools; human commands and navigation keep working. |
| `contextNavigationEnabled` | `Session navigation` | `true` | Anchors, search and returning to an anchor. Off hides the anchors list and `smart_navigation`; recorded anchors and the keys below are kept. |
| `contextRecallEnabled` | `Search other sessions` | `true` | Read-only search of earlier anchors. Agent recall stays in this project. The anchors list starts here too; press `s` again to include all projects. |
| `contextPivotEnabled` | `Return to an anchor` | `true` | Returning to an anchor on a new branch with a required carryover. |
| `contextCacheRetention` | `Claude 1h cache` | `auto` | Message cache lifetime once a session has an anchor. Applies only when Pi uses long retention (`PI_CACHE_RETENTION=long`) on Anthropic-style requests. `auto` (After a long pause): five minutes until the branch has its first pause over five minutes, then one hour. `long` (Always): one hour from the start. System prompt and tools stay at one hour. With short retention Pi's five-minute cache is left as it is. Needs Session 0.1.3. Compact before 11.2.1 does not show this row; set the key in the settings file. |

When the loader is visible, `smart_tools(action="guide")` opens the context
guide on request. It is not injected automatically. Session 0.1.2 can ask
Compact 11.2.0 for [change counts between compaction anchors](./guide.md#agent-tools)
with `include_delta=true` on a targeted view. This is a per-call option,
not a setting.

Group permissions apply in both `lazy` and `eager` modes: `compaction` follows
`agentToolAccess`, `memory` (when `pi-smart-memory` is loaded) is always permitted, and `navigation` needs `contextNavigationEnabled`. Tools hidden
with Pi's `/tools` stay hidden until you show them again.

## Memory

Needs `pi-smart-memory`; without it these keys are hidden in the TUI, kept in `settings.json` and unused, and nothing contacts a memory store. Hindsight needs an existing server URL and an explicit bank; a stored URL and bank show configuration, not that the server is reachable. `hindsightTimeoutMs` applies to Hindsight only.

| Key | TUI label | Default | Notes |
| --- | --- | --- | --- |
| `memoryBackend` | `Memory store` | `mnemopi` | `mnemopi` (`Mnemopi (local SQLite)`, default; needs the optional `@oh-my-pi/pi-mnemopi` component and either Bun 1.4.4+ on `PATH` or the optional `bun` component — `/smart-compact status` shows the install command, see [Optional components](../README.md#optional-components)) |
| `hindsightBaseUrl` | `Server URL` | `null` | HTTPS, no credentials, query or fragment; plain HTTP only for loopback |
| `hindsightBankId` | `Memory bank` | `null` | Required; 1–128 letters, digits, `.`, `_`, `-`, starting with a letter or digit; never guessed |
| `hindsightApiKeyEnv` | `API key variable` | `null` | Name of the environment variable holding the key, not the key: 1–128 uppercase letters, digits and `_`, not starting with a digit |
| `hindsightTimeoutMs` | `Request timeout (ms)` | `12000` | 1,000–60,000; Hindsight only (Mnemopi has its own bound) |
| `mnemopiDataDir` | `Mnemopi data folder` | `null` | Absolute or `~/` path; relative paths rejected. Default `~/.pi/agent/smart-compact-memory/mnemopi/<projectId>/` |

#### Memory selection

- With no settings file or no backend selection, Memory defaults to Mnemopi.
  An unreadable file (including a broken symlink), malformed JSON, an invalid
  settings section or an unknown `memoryBackend` pauses Memory instead.
- For the selected store, fix invalid `mnemopiDataDir`, `hindsightBaseUrl`,
  `hindsightBankId` or `hindsightApiKeyEnv` before using Memory. A rejected
  key name never becomes anonymous access. Invalid settings for the other
  store do not block the selected one. The next operation checks for changes.
- The selected store is the only store read or written. There is no fallback
  to another store and no local copy; `hindsightLocalFallback` is gone.
- Switching stores leaves the others untouched. Refs stay bound to the store
  and target where they were created.
- Continuity state, backups and artifacts do not depend on the memory store.
- Memory readiness never blocks compaction.

Hindsight setup, data flow and troubleshooting:
[Hindsight memory backend](./hindsight-memory.md). Accepted/unknown saves have
bounded background status tracking (five-second checks, two-minute lifetime,
up to 32 receipts and three concurrent reads). These are fixed limits, not
settings. Tracking does not retry writes or start an agent turn.

## Privacy and backups

| Key | TUI label | Default | Notes |
| --- | --- | --- | --- |
| `scrubSecrets` | `Scrub secrets` | `true` | High-confidence credential redaction before anything is sent or saved |
| `scrubPii` | `Scrub personal data` | `false` | Email, phone and card-shaped values |
| `backupEnabled` | `Backups` | `true` | Prepare a scrubbed backup; written only after Pi confirms the compaction |
| `backupDir` | `Backup folder` | `""` | Empty uses `~/.pi/agent/compact-backups`. In `settings.json`, an absolute path or one starting with `~/`; a relative path is rejected with a settings issue and the default is used. The settings screen accepts absolute paths only |
| `requireApproval` | `Ask before applying` | `true` | Manual review; only `A` applies. Also confirms early-anchor cleanup and memory save/resolve. `false` is standing host approval for memory save/resolve, including headless writes, and skips the early-anchor dialog; that anchor's cleanup then needs context pressure like any agent anchor. |

## All settings

| Key | Type or range | Default | TUI label |
| --- | --- | --- | --- |
| `mode` | `auto` \| `fast` \| `balanced` \| `thorough` | `auto` | `Mode` |
| `profiles` | per-profile numeric overrides | built-in | `› Mode budgets` |
| `summaryModel` | `provider/model` \| `null` | `null` | `Summary model` |
| `segmentationModel` | `provider/model` \| `null` | `null` | `Map model` |
| `summaryThinkingLevel` | level \| `null` | `minimal` | `Summary thinking` |
| `segmentationThinkingLevel` | level \| `null` | `minimal` | `Map thinking` |
| `agentToolAccess` | `inherit` \| `enabled` \| `disabled` | `inherit` | `Agent can compact` |
| `toolLoading` | `lazy` \| `eager` \| `off` | `eager` | `Agent tools` |
| `autoTrigger` | boolean | `true` | `Automatic compaction` |
| `autoTriggerStrategy` | `native-hook` \| `settled` \| `background` | `settled` | `Start when` |
| `minContextPercent` | 0–100 | `80` | `Start at context %` |
| `prepareContextPercent` | `null` or 0–100, below `minContextPercent` | `null` | `Cleanup / prepare at context %` |
| `maxContextTokens` | `0` (off) or integer 16,384–2,000,000 | `0` | `Context cap for start % (tokens)` |
| `autoTriggerTimeoutMs` | integer 1,000–300,000 | `300000` | `Automatic run time limit (ms)`; capped at 300 s |
| `requireApproval` | boolean | `true` | `Ask before applying` |
| `showStatus` | boolean | `true` | `Footer status` |
| `maxLlmCalls` | integer 0–100 | `8` | `Max model calls per run` |
| `maxLlmInputTokens` | integer 0–1,000,000 | `0` (mode limit) | `Max input tokens per run` |
| `maxLatencyMs` | `0` or integer 5,000–7,200,000 | `0` (no limit) | `Run time limit (ms)` |
| `pendingTtlMs` | integer 1,000–3,600,000 | `300000` | `Prepared summary lifetime (ms)` |
| `contextHygieneEnabled` | boolean | `true` | `Automatic cleanup` |
| `artifactOffloadEnabled` | boolean | `false` | `Offload huge outputs` |
| `pinPaths` | string array | `[]` | `Always-kept files` |
| `contextNavigationEnabled` | boolean | `true` | `Session navigation` |
| `contextRecallEnabled` | boolean | `true` | `Search other sessions` |
| `contextPivotEnabled` | boolean | `true` | `Return to an anchor` |
| `contextCacheRetention` | `auto` \| `long` | `auto` | `Claude 1h cache` |
| `scrubSecrets` | boolean | `true` | `Scrub secrets` |
| `scrubPii` | boolean | `false` | `Scrub personal data` |
| `backupEnabled` | boolean | `true` | `Backups` |
| `backupDir` | string | `""` | `Backup folder` |
| `memoryBackend` | `mnemopi` \| `hindsight` | `mnemopi` | `Memory store` |
| `hindsightBaseUrl` | URL \| `null` | `null` | `Server URL` |
| `hindsightBankId` | string \| `null` | `null` | `Memory bank` |
| `hindsightApiKeyEnv` | env var name \| `null` | `null` | `API key variable` |
| `hindsightTimeoutMs` | integer 1,000–60,000 | `12000` | `Request timeout (ms)` |
| `mnemopiDataDir` | absolute or `~/` path \| `null` | `null` | `Mnemopi data folder` |

Notes on specific keys:

- `minContextPercent` is relative to the **active model's** window, or to
  `maxContextTokens` for automatic runs when that is smaller. It is the
  apply gate for automatic and agent runs and the replacement gate for
  `native-hook`. Manual `/smart-compact run` shows a warning and ignores it. A
  5,000-token floor always applies.
- `pendingTtlMs` governs staged and ready background summaries (default five
  minutes), as well as how long a staged result waits for host confirmation. Changing it
  never permits reuse of a changed prefix or an unsafe retained tail.
- `showStatus` turns Smart Compact's footer segment off: no compaction state,
  failure or due warning appears in the footer. `trigger off` is part of the segment
  only while a compaction is due and automatic compaction is off; background
  preparation is never shown there.
- `agentToolAccess: "inherit"` (`Follow Pi`) respects Pi's `/tools`, host
  allowlists and other extensions. Manual `/smart-compact run` works regardless.

`profiles` accepts, per profile (`light` for `thorough`, `balanced` for
`balanced`, `aggressive` for `fast`; `› Mode budgets` shows them by mode):

| Field | Range | `light` (Thorough) | `balanced` (Balanced) | `aggressive` (Fast) |
| --- | --- | ---: | ---: | ---: |
| `summaryBudgetTokens` | 256–100,000 | 10,000 | 6,000 | 3,000 |
| `keepRecentTokens` | 1,000–500,000 | 30,000 | 20,000 | 10,000 |
| `singlePassMaxTokens` | 1,000–500,000 | 40,000 | 30,000 | 20,000 |
| `batchMaxTokens` | 1,000–500,000 | 30,000 | 24,000 | 18,000 |

Pi's own `compaction.keepRecentTokens` is separate from the preset above.
On hosts that expose effective settings, a manual run skips model calls
when retaining Pi's recent messages would leave nothing to summarize.
This check includes overrides for the active model. A dry run can still
preview that window and make model calls.

`summaryBudgetTokens` is the requested summary length, not a hard provider cutoff.
`singlePassMaxTokens` is the largest input the reducer takes in one call;
a lowered `batchMaxTokens` forces batching instead. A reasoning summary model gets 16,384 more tokens per
request for thinking; stated targets do not change. Requests stay within the
model's advertised output limit (the provider table when none is advertised) and
the run output budget.
Batch prompts state their output budget. A `length` stop may retry once with
minimal reasoning and up to twice the original output allowance (a reasoning
model keeps its first, headroom-sized cap), including when reasoning is already minimal; retries must leave the final assembly call available.
Malformed or still-truncated responses continue to use deterministic fallback.

## Experimental settings

These settings may change or be removed. The settings overlay marks their rows
with the prefix `Exp ·`; settings without a row are listed here only.

| Key | Purpose |
| --- | --- |
| `artifactOffloadEnabled` | Stores very large tool outputs outside the context |

Each release reviews these settings. A setting graduates to a normal setting
on eval or issue evidence, or is removed in the next major release.

## Block engine

`block/1` is the only compaction engine. There is no environment variable,
setting or preset that selects another one, and summaries written by earlier
releases are not rewritten.

- The summary model writes the final update. When the conversation needs
  multiple batches, the map model first extracts
  notes. The engine reserves room for the final update and marks unsummarized
  batches. No step assigns a coverage score.
- Check **Constraints & Preferences** for omitted rules and **Critical Context**
  for rejected changes. Rules and user decisions share a 2,000-character
  limit after scrubbing. A longer message or a preview cannot replace an
  active decision. Restate the change in a shorter, self-contained message.
- A stored rule that does not fit the summary stays in `details.block`.
  The separate storage limit is 30 open decisions, not 30 rules or issues.
  Pinned decisions take precedence, then sourced user choices, then
  model choices. A larger summary budget cannot restore an evicted decision.
  Pinned issues keep their IDs even when their previews shrink. `pinPaths`
  still applies. At very small custom targets, the renderer shortens empty
  sections before giving up space for required content. Headings, pins and
  fallback evidence can still exceed `summaryBudgetTokens` for a highly
  calibrated reader. The final context and savings checks still apply.
- A run can still make provider calls. Review the proposed summary before
  applying it.

[Processing and fallback](../ARCHITECTURE.md#block-engine) ·
[Measured behavior](./evaluation.md#block-engine-comparison)

## Legacy and removed keys

| Key | Behavior |
| --- | --- |
| `semanticCompact` (root key) | Read when `smartCompact` is absent |
| `agentToolEnabled` | Converted to `agentToolAccess` (`enabled`/`disabled`) with a warning when `agentToolAccess` is absent; otherwise ignored |
| `mode: "aggressive"` | Converted to `fast` with a warning |
| `hindsightLocalFallback` | Removed; ignored, with a notice for any stored value (no default was ever recorded) |
| `memoryBackend: "local"` | The local context graph was removed; reported and treated as `mnemopi`. Its facts are not migrated and its files stay on disk |
| `compactionEngines` | Removed; ignored, with a notice unless the value is the old default (`["eesv"]`) |
| `verificationModel` | Removed with the old verifier; ignored, with a notice unless the value is `null`. The summary model now runs every reduce step |
| `zeroCallEnabled` | Removed with local-only summaries; ignored, with a notice unless the value is `true` |
| `profiles.*.minChunkTokens`, `profiles.*.maxChunkTokens` | Removed; ignored, with a notice for values other than the old profile defaults |
| `SMART_COMPACT_ENGINE` (environment) | Removed; the opt-in engine switch is gone and the variable has no effect |
| `telemetryChannel` | Removed; ignored, with a notice unless the value is the old default (`"stable"`) |
| `autoTrimBreakEvenRequests` | Removed; fixed at 24 requests. Ignored, with a notice unless the value is `24` |
| `autoTrimMinSavingChars` | Removed; fixed at 16384 characters. Ignored, with a notice unless the value is `16384` |
| `contextAnchorCacheEnabled` | Removed; the Anthropic prompt-cache marker on the newest anchor is always on while session navigation is on. Ignored, with a notice unless the value is `true` |
| `contextAnchorStatusEnabled` | Removed; the footer status is always on while session navigation is on. Ignored, with a notice unless the value is `true` |
| `contextGuidanceEnabled` | Removed; the navigation guide is always available on request while session navigation is on. Ignored, with a notice unless the value is `true` |
| `hindsightRecallMaxTokens` | Removed; fixed at 2048 tokens per recall (rendered output is also capped locally at about 3000 characters). Ignored, with a notice unless the value is `2048` |
| `adaptiveDamageFeedback` | Removed; compaction no longer widens its retention after earlier damage reports. Ignored, with a notice unless the value is `false` |
| `onlineDamageMonitor` | Removed; compaction no longer watches the next messages for lost details. Damage is still checked at the next compaction. Ignored, with a notice unless the value is `true` |
| `profile` | Removed. While `mode` is absent from `settings.json`, a stored `light`, `balanced` or `aggressive` still selects `thorough`, `balanced` or `fast`; the `Mode` row notes this. Once `mode` is saved, `profile` has no effect. Ignored with a notice unless the value is the old default (`"balanced"`) |
| `pendingFingerprintTtlMs` | Removed; a prepared summary is never served past `pendingTtlMs`. Ignored, with a notice unless the value is `0` |
| `codexMaxCallMs` | Removed; the stuck-call watchdog is always automatic (15–90 s). Ignored, with a notice unless the value is `0` |
| `focusWeighting` | Removed; a `--focus` topic always gets more room in the summary. Ignored, with a notice unless the value is `true` |
| `contextPressureOnly` | Removed; automatic cleanup is always pressure-only (or free once the prompt cache has expired), and the agent `smart_context` status no longer reports `pressureOnly` or `deferredTrim`. Ignored, with a notice unless the value is `true` |
| `contextGraphEnabled` | Removed; ignored, with a notice unless the value is the old default (`true`) |
| `visualArchiveEnabled` | Removed with image snapshots; ignored, with a notice unless the value is the old default (`false`). Old image data in compaction entries stays inert |
| `providerContextEditing` | Removed (Anthropic server cleanup); ignored, with a notice unless the value is the old default (`"off"`) |
| `promptCacheRoutingEnabled` | Removed (per-session `prompt_cache_key` on OpenAI-shaped requests); ignored, with a notice unless the value is the old default (`false`) |

## Examples

### Cache-first automatic compaction

Keep roomy cached history stable, clean under pressure, and avoid paying for
speculative summaries that may expire unused:

```json
{
  "smartCompact": {
    "autoTrigger": true,
    "autoTriggerStrategy": "settled",
    "toolLoading": "eager",
    "contextHygieneEnabled": true,
    "minContextPercent": 80,
    "maxContextTokens": 0,
    "artifactOffloadEnabled": true
  }
}
```

With the optional cap off, thresholds follow Pi's active model `contextWindow`,
including `models.json` overrides: a 400k window cleans at 288k and compacts at
320k; a 1M window cleans at 768k and compacts at 800k. The adaptive lead is bounded,
not a fixed 72% cleanup threshold. After editing model metadata, reselect the
model through Pi so its active model reflects the override. Overrides are scoped
to a provider/model pair and cannot enlarge the backend's actual capacity.

Existing summary budgets remain unchanged. Compaction waits
for an idle, queue-empty boundary; long tool loops can still grow before that
boundary, and preparing the summary adds latency when it is needed. Offload
shortens eligible large search/web results before their first model request,
not cached history; file reads and shell output stay inline. Bound those at
the tool call with ranges, symbols or concise command output. Retrieval can
spend tokens too, so smaller context alone is not proof of lower billed cost.
For a lower automatic trigger threshold on large-window models, set
`maxContextTokens`; it is not a hard per-request token limit.

### Other configurations

Cleanup and offload without automatic compaction, with every permitted tool
visible to the agent from the start:

```json
{
  "smartCompact": {
    "autoTrigger": false,
    "toolLoading": "eager",
    "contextHygieneEnabled": true,
    "artifactOffloadEnabled": true
  }
}
```

Human-only session navigation, with no context tools shown to the agent:

```json
{
  "smartCompact": {
    "toolLoading": "off",
    "contextNavigationEnabled": true
  }
}
```

Automatic compaction that does not depend on Pi's auto-compaction (the
`Fully automatic` preset):

```json
{
  "smartCompact": {
    "autoTrigger": true,
    "autoTriggerStrategy": "settled",
    "contextHygieneEnabled": true,
    "agentToolAccess": "disabled"
  }
}
```

Background preparation with explicit gates and a separate summary model:

```json
{
  "smartCompact": {
    "autoTrigger": true,
    "autoTriggerStrategy": "background",
    "prepareContextPercent": 60,
    "minContextPercent": 70,
    "summaryModel": "anthropic/claude-sonnet-4-6",
    "summaryThinkingLevel": "high",
    "segmentationThinkingLevel": "low"
  }
}
```

Mnemopi project memory in a custom folder:

```json
{
  "smartCompact": {
    "memoryBackend": "mnemopi",
    "mnemopiDataDir": "~/pi-memory"
  }
}
```
