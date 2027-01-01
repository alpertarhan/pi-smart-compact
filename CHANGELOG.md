# Changelog

> Older entries are in the git history of this file.

## [Unreleased]

## [11.2.2] - 2027-01-01

- Keep more recent turns after compaction. Tool output often costs the model more tokens than Smart Compact estimated, and the difference was reserved as fixed context. The estimate now follows the active model's own usage in the session. Summary length and preset targets are unchanged. In 165 recorded 11.x compactions, the median error of the size estimate fell from about 28,600 to 5,000 tokens.
- Shorten old tool output when compacting and use the room for earlier turns. The agent can still read the originals with `smart_context read`. Replanning 182 recorded 11.x compactions kept a median of 84 messages instead of 57 at the same planned size. This follows **Automatic cleanup** and needs **Agent tools** enabled.
- Clean up old `codemode` output that came from any shell command, as for direct shell calls. Output from commands that name an instruction file, such as `AGENTS.md`, now always stays.
- Stop saving the placeholder "Continue the current task." as the goal. When no goal is stored, Goal points to the user's latest open request if the summary shows it.
- Replace more temporary message numbers, such as "received at m171", with session entry IDs, or mark the source unavailable. The same number means a different message after the next compaction.

More stays in context after a compaction, so the next one comes sooner. No settings or data migration is required. Run `/reload` after updating. To roll back, finish one turn after the last compaction, then reinstall Compact 11.2.1. Before that turn ends, 11.2.1 sends the shortened output in full again. If it does not fit, Pi compacts again only when its own automatic compaction is on; otherwise run `/compact`.

The release owner approved direct stable publication for this patch only. The checks listed under 11.2.0's validation limits remain unverified, and shortening output during compaction was not tried in a live session.

## [11.2.1] - 2026-12-31

- Apply Smart Compact's summary when Pi compacts at its own threshold. It was dropped, and the main model summarized instead, when the result was estimated above the preset's target or when the model's output limit was close to its context window (Kimi K3, DeepSeek V4, MiniMax M3). In six recorded sessions this took 4 to 11 seconds instead of 44 to 351.
- Keep notes recalled by AgentMemory out of summaries. They stay in the session. When both are enabled, Status explains that Smart Compact does not call AgentMemory's `memory_search`.
- Add `Claude 1h cache` (`contextCacheRetention`) to the Session settings, for use with Session 0.1.3.

No settings or data migration is required. Run `/reload` after updating. To roll back, reinstall Compact 11.2.0. The release owner approved direct stable publication for this patch only. The checks listed under 11.2.0's validation limits remain unverified.

## [11.2.0] - 2026-12-23

### Smart Compact

- Keep user decisions and their conditions together. A new user decision must match a whole message of up to 2,000 characters after scrubbing. A model suggestion cannot replace it. Scope changes, withdrawals and reinstatements to the choice the user named.
- Separate verified work in **Done** from unconfirmed claims in **Reported**. Match a retry to the failed operation and check test counts against the latest matching result. An edit inside `codemode` can satisfy a matching edit step, not a review or a test.
- Keep recognized one-time approvals out of standing instructions. Mark old open issues for rechecking. Treat branch, worktree and process status as observations, not decisions.
- Give active decisions and open issues more room in short summaries. At the 30-decision storage limit, keep pins first, then sourced user choices. Some model notes and unpinned paths may no longer fit.
- Replace recognized window-local citations with session entry IDs. Show how many rules, decisions and issues reached the handoff in Status → Metrics. Keep the summary boundary intact when compaction interrupts a checkpoint.
- Use the reader's context percentage consistently for Auto. Distinguish preset retention from manual targets. Skip unnecessary map lookups and avoid preparing a manual summary when Pi must keep the entire conversation. Track discarded preparations and omit incomplete cost totals.

### Smart Session 0.1.2 (optional)

- Open the latest anchor or compaction on this branch with `view`. Exact names and labels still win. Pivot targets are unchanged.
- Mark historical views and report newer activity. With Compact 11.2.0, `include_delta` counts changes between linked compactions, not file edits.
- Shorten handoffs between records to preserve conditions. Skip stale compaction anchors and exclude withdrawn goals from memory queries.

### Upgrading from 11.1.0

Update Compact first, then Session if installed, and run `/reload`. Memory stays at 0.1.1. No settings or data migration is required. To roll back, reinstall Compact 11.1.0 and, if used, Session 0.1.1.

### Validation limits

The release owner approved direct stable publication for 11.2.0 only. The [candidate measurements](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md#continuity-in-1120-rc3) compare local builds, not published prereleases. The independent four-session replay, 50 live compactions over three days on two machines, live downgrade and return, Data Confidence ≥85 and a fresh Claude subscription adapter check remain unverified.

## [11.1.0] - 2026-12-17

### Smart Compact

- Confirm the complete rewind before counting research as finished. Avoid competing background preparation and explain how to continue if compaction invalidates a checkpoint.
- Mark interrupted research in Smart Compact summaries with the topic and recent evidence references when they fit.
- Show how often research gets another turn after 84% of the model window in interactive status metrics. No warning is sent.
- Count applied summaries across session branches without losing older runs to other sessions. Label partial counts when the full history is unavailable.
- Shorten empty sections when a calibrated reader prices a small handoff over budget. Keep pinned files and distinguish quoted user evidence from instructions.
- Keep issues open when the only evidence for closing them is a failed result. Mark carried goals as unconfirmed on fallback and keep old summary wrappers out of decisions.
- Show full decisions when space permits. Check the first messages after compaction for lost context and distinguish missing reports from zero scores.
- Keep file-path instructions and current work visible when old model notes repeat. Recover the exact archived page for ranged and parent-session reads.
- Use the same evidence and user turn for model selection and compaction. Keep map calls within the selected provider's concurrency limit and preserve batch order.
- Estimate missing or zero-filled usage without miscounting cache hits. Release all acquired background slots on failure.
- Record expired tool preparations as discarded spend. Count only applied savings in totals and exclude neutral outcomes from group reliability.
- Apply only the summary the user approved and keep lazy tool selections across tree navigation.

### Optional packages

- `pi-smart-session` 0.1.1 keeps the requested anchor in batched calls, resolves hidden anchors without masking labels and limits how much history recall caches.
- `pi-smart-memory` 0.1.1 stops on invalid destinations, distinguishes Hindsight replacements from retries and reports unconfirmed indexing without hiding recall results. The optional Mnemopi engine is now 19.6.1. Use the install command from the installed version of Memory.

### Upgrading from 11.0.0

Update Compact first, then update the optional packages you already use and run `/reload`. No data migration is required. Compact and Hindsight do not require Mnemopi.

### Validation limits

The independent four-session replay, multi-day observation on two machines, live downgrade and return checks, and a Data Confidence score of at least 85 have not been verified for this version. Offline checks do not establish model quality or savings.

## [11.0.0] - 2026-12-14

Smart Compact 11 brings the rc.4 compaction engine to npm `latest`.
Upgrading from rc.4 requires no configuration or data migration.

### Upgrading from 10.x

- Install `pi-smart-compact` first. Add `pi-smart-session` for anchors, pivots and handoff or `pi-smart-memory` for project memory, then run `/reload`. Do not load the add-ons alongside a bundled version.
- The local graph is no longer read. The Memory package uses Mnemopi by default or your existing Hindsight configuration. See the [migration guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md) before updating.

### Changed

- Block replaces the previous four-stage engine. It tracks rules, decisions and issues across compactions and gives direct instructions priority over repeated notes.
- Cleanup keeps old tool output retrievable without a model call. Use `/smart-compact extensions` to check which optional tools are available.

### Validation limits

The release owner approved 11.0.0 before independent replay, live use on two machines, live downgrade checks and verification of Data Confidence ≥85. The [offline comparison](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/evaluation.md#native-pi-eesv-and-block) measures request size, not live quality or cost.

## [11.0.0-rc.4] - 2026-12-14

Prerelease for npm `next`. Upgrading from rc.3 does not require reinstalling Session or Memory.
Independent replay, live use on two machines and downgrade checks are still required before [stable](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md#4-roll-out-the-rc).

### Fixed

- Repeating a decision preserves its evidence without taking another slot. Repeated model notes no longer crowd out distinct rules as easily. Direct user instructions come first, and the stored records stay separate.
- Codemode batches show the first and last results within a shared preview budget. Older model rules keep short previews and cannot be grouped based on a clipped prefix.
- A handoff now checks blockers against open issues, removes superseded plans and shows the newest cited results first. Earlier assistant proposals overtaken by a confirmed result and a new plan stay available in the record rather than prompting another request. A successful retry no longer leaves the original failure as a new issue.

## [11.0.0-rc.3] - 2026-12-14

Prerelease only. Independent replay, live use on two machines and downgrade checks are still required before stable.
See the [release checklist](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md#4-roll-out-the-rc).

### Upgrading from a bundled version

- Update `pi-smart-compact` first. It now provides compaction and context cleanup only. For anchors, pivots and handoff, add `pi-smart-session`; for Hindsight or Mnemopi, add `pi-smart-memory`. Do not load the add-ons alongside rc.2 or an older bundled version.
- Existing settings, anchors and memory records need no conversion. Load the corresponding package and run `/reload` to use them again. If a required add-on is unavailable, stay on the bundled version until you can install both together. See the [migration guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md).

### Changed

- `/smart-compact` opens Home in the TUI. `/smart-compact extensions` shows which packages are loaded and how to set them up. Settings groups and lazy tool selection follow the loaded packages.
- Status opens without scanning session files. Open Storage for the inventory or Metrics for the detailed report. Lists keep their selection on resize.
- Read-only codemode scripts can be cleaned up and recovered as a single result when the recorded calls are complete. Use direct calls for checkpoint, rewind, trim, anchor and pivot.

## [11.0.0-rc.2] - 2026-12-14

Release candidate for npm `next` only. The independent replay, the live
soak on two machines and live downgrade checks are required before stable,
not completed checks for this candidate. See the
[release checklist](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/RELEASE.md#4-roll-out-the-rc).

### Changed

- The [block engine](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md#block-engine) replaces the old summarization pipeline. It carries rules, decisions and open issues on the active branch, keeps peer requests separate from user instructions and reports when it has to fall back to notes. It does not score coverage.
- `/smart-compact` alone prints a five-verb menu (`run`, `status`, `undo`, `settings`, `handoff`) in every mode: a notice in the TUI, text without a UI. **A bare command without a UI no longer compacts; use `/smart-compact run`.** No mode compacts implicitly.
- `status` is one list: state, agent tool, open issues (pin, dismiss, priority), recent issues, last runs and storage. `m` writes the effective state, every recent issue, the metrics report (with the last 30 runs across sessions and the phase timings of the latest run) and the storage inventory into the transcript. Without a UI it prints one text report.
- `undo` is one list of backups, newest first: Enter restores into a new session, `v` shows the backup.
- `settings` is one list instead of tabs: this session's overrides first (`inherits` uses the saved setting), then presets, models and the rest. `r` resets a row; retention rows are read-only.
- Bare `handoff` in the TUI runs on Pi's own dialogs: an optional note, the whole seed in the scrolling viewer, then `Go back` (the first choice) or `Open the new session`; `Go back` or `Esc` there brings the note editor back with the note, as does `Esc` in the dialog that holds the wait for the seed; a failed or empty collection brings the note editor back too. The handoff panel and its screen kit are gone.
- `/smart-compact context` opens the anchors list instead of the navigation panel: one list with the keys of the status and undo lists. Enter returns to an anchor after a carryover and a confirm, `v` reads the summary, `n` marks this point, `s` searches this project's earlier sessions, widens to all projects when pressed again, and returns to this session the third time; a search waits in one of Pi's dialogs, and Esc stops it.
- All projects anchor search reuses a local index after a restart. It scans new or changed sessions in full and keeps all matching anchors.
- `replay-eval` skips session files over 250 MB before reading them and prints their names in the terminal. The JSON report includes only the skipped count for those files.

### Removed

- The engine switch, verifier, planned zero-call mode and extraction cache. See [Migrating to v11](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md) for retired settings and model routing.
- The Home screen, the settings tabs, the metrics dashboard, the open-loops and storage screens, the readiness panels and the compaction picker. `/smart-compact run` with a mode and a model covers the picker.
- The plan-fit pre-check ("Not started: <stage> model ... cannot run <mode>") lived only in the compaction picker and is gone with it.
- The navigation panel's extras: the optional next message after a return (type it yourself), the keyword filter and the page keys (one scrolling list), and the **How navigation works** row (`smart_tools guide` and the docs keep the guide).
- Until 11.1.0, `metrics`, `dashboard`, `loops` and `storage` answer with one line that points at `status`, and `restore` answers "restore is now undo". None of them forwards.

### Fixed

- Metrics and staged tool results identify the block engine. Saved compaction entries keep the old method field for readers in 10.9.0 and rc.1.
- Compaction respects dismissed issues, pins and priority changes, including choices saved after a summary was prepared.
- A previous summary no longer counts as a new user decision. Standalone progress checks such as “What are we waiting for?” no longer replace the goal or become blockers.
- Compaction keeps answered `ask_user` questions separately when Pi records structured answers. A skipped question no longer replaces a previous answer.
- File lists now include successful `read`, `edit` and `write` calls inside `codemode` when Pi recorded their arguments, even if the script later failed.
- Starting a prompt no longer reads unrelated sessions’ native handoffs. Saving project memory no longer loads the conversation.
- Trim, automatic cleanup and `smart_context` trim were always refused on Claude models whose requests Pi sends with `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` (Opus 5.5, Sonnet 5.5 with thinking on). The signed-thinking guard steps aside once a request for the current model and thinking level was seen to carry it; Anthropic then drops the thinking after the edit, and the prompt cache rebuilds from there. Reported by @ritvij14 in #350.
- Restoring a backup from another session with undo closed Pi.
- A failing step while a session opens closed Pi in the same way: queueing the restored backup in undo, or writing the handoff seed. The session now opens and its notice names the failure.

## [11.0.0-rc.1] - 2026-12-07

Release candidate on npm `next`, not a stable promotion. No external canary
cohort or live provider-quality evaluation is claimed. The previous stable
release, 10.9.0, remains on `latest`. This is a major release: read the
breaking changes below and the migration note before installing.

### Breaking

- Pi 1.6.1 or newer is required. Peer ranges, the docs and the publish compatibility check use it.
- Removed settings. A stored value is ignored. Smart Compact shows a "was removed and is ignored" notice once per session unless the stored value equals the old default; a stored value that still matches the old default is dropped silently. `docs/configuration.md` lists each key with its old default.
  - Always fixed at the old default: `autoTrimBreakEvenRequests` (24), `autoTrimMinSavingChars` (16384), `hindsightRecallMaxTokens` (2048), `contextAnchorCacheEnabled`, `contextAnchorStatusEnabled`, `contextGuidanceEnabled` (all `true`).
  - Behavior now always on: `contextPressureOnly` (cleanup runs only under context pressure, or for free once the prompt cache has expired), `focusWeighting` (a `--focus` topic always steers the summary), `codexMaxCallMs` (the stuck-call timeout is automatic) and `pendingFingerprintTtlMs` (a prepared summary is never served past `pendingTtlMs`). The `smart_context` status result no longer reports `pressureOnly` or `deferredTrim`.
  - Removed with their feature: `compactionEngines`, `telemetryChannel` (and the release channel in metrics and telemetry; old rows that carry one still load), `contextGraphEnabled`, `providerContextEditing`, `promptCacheRoutingEnabled`, `adaptiveDamageFeedback`, `onlineDamageMonitor`, `visualArchiveEnabled`, and `hindsightLocalFallback` (every stored value is reported).
  - `profile` is removed. While `mode` is unset a stored `profile` still picks the mode; once `mode` is saved it has no effect. Use `mode`.
- The `SMART_COMPACT_LOG_CACHE_MAX` environment variable is ignored; the session-log caches keep 8 entries.
- The local context graph is removed. Compactions no longer index state into it, `smart_recall` and `smart_save_memory` have no local backend, and `/smart-compact forget` and its Home row are gone. A stored `memoryBackend: "local"` is reported and treated as `mnemopi`. Its facts are not migrated and its files stay on disk (`~/.pi/agent/.cache/smart-compact/context-graph.sqlite` with its `-wal` and `-shm` files); delete them yourself when you no longer need them. Old `local:` refs are refused without changing anything.
- The provider-native compaction engine is removed. Smart Compact's own engine is the only one. Pi's built-in `/compact` lifecycle and the `native-hook` trigger are unchanged.
- Image snapshots are removed, with the "Summary format" row in Home and the optional `@resvg/resvg-js` component. Summaries are text only; image data in old sessions is left unread.
- The Anthropic server cleanup option and the prompt cache routing option (a per-session `prompt_cache_key` on OpenAI-shaped requests) are removed.
- The damage feedback options are removed: Smart Compact no longer keeps extra recent context based on past damage scores and no longer watches the messages after a compaction. It still checks for lost details at the next compaction and warns.
- The HTML metrics dashboard (`smart-compact-report.html`) and the `dashboard` parameter of the `smart_compact` tool are removed. A call that still passes `dashboard: true` returns the text metrics report. Use `/smart-compact metrics` for the text report and `/smart-compact dashboard` for the TUI dashboard.
- The agent's anchor recall (`smart_navigation` with `action=recall`) reads only the current project. Searching all projects remains in the navigation panel.
- Running pi-toolkit's context hook alongside Smart Compact is not supported: recovery of tool output it truncated in place is removed, and the compaction window no longer keeps pi-toolkit's last anchor out of the summarized prefix.
- Sessions whose latest saved policy is in the version 1 or 2 format (written before 9.6.0) resume with the configured defaults for the agent tool, automatic trigger and footer status. Extraction cache files that hold only full entry-id arrays are no longer read; the next run re-extracts once.
- `backupDir` must be an absolute path or start with `~/`. A relative path is rejected with a settings issue and the default folder is used.

See [MIGRATING_TO_V11.md](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/MIGRATING_TO_V11.md).

### Added
- Standalone packages `pi-smart-session` (`smart_navigation`) and `pi-smart-memory` (`smart_recall`, `smart_save_memory`) can be installed without the rest of Smart Compact. Existing `pi-smart-compact` installs keep every feature without them.
- Installing the root package together with a standalone is safe: the extension loaded first provides the surface and the other registers nothing. It is not a supported combination; install the root or the standalones. Update pi-smart-compact before adding a standalone: an older root next to a standalone registers the same tools twice.
- Each package is audited from its own tarball, including every co-install order.
- The settings screen is one tabbed screen, one tab per group, switched with ←/→ or Tab. A `•` after a tab name marks a tab that holds a changed setting, and Esc closes the screen.
- Issues from the standalone packages are reported through one host event and shown once by the package that owns the display, so co-installed packages do not duplicate them.

### Changed
- Synthesis of a single batch uses the same batch pool as larger runs; its notices and fallback labels read "batch(es)" and "fallback(s)".
- Trim planning reuses per-entry markers across turns, so repeat plans on large sessions take about 1 ms instead of 6 ms.
- Project anchor search no longer re-reads unchanged sessions of other projects.
- Extraction cache entries older than one hour are reused when prefix, generation and content-hash still match (the 1-hour TTL was removed; generation, entry-prefix, content-hash and unknown-write guards are unchanged).
- Settings that may change or be removed are marked with an `Exp ·` label prefix in the
  settings overlay and listed in `docs/configuration.md`.
- Memory backends are Mnemopi (local, now the default) and Hindsight
  (remote). Mnemopi needs its optional component and
  Bun; until they are installed, Readiness & details shows the install command.
- Mnemopi recall output goes through the same control-character stripping and
  evidence wrapper as Hindsight recall.
- The published runtime JavaScript is minified: the build passes `--minify`
  for the extension, the RTK companion and the Mnemopi worker.
- The Mnemopi worker starts with a minimal environment (`PATH`, `HOME`,
  `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`, `SystemRoot`). `MNEMOPI_*` variables
  and API keys in Pi's environment are no longer forwarded to it.
- `smart_recall` scrubs recalled Mnemopi facts, in the result and in the stored
  tool details, with the privacy settings in force at recall time. Facts saved
  before a privacy setting was turned on are redacted too; refs are unchanged.
- Mnemopi recall marks excerpts and omitted results, and prints a ref only for
  an id that can be resolved.
- The Mnemopi and Bun install hint is one command.
- Anchor text in the navigation overlay is clipped by display width, so wide characters no longer overrun a row.

### Fixed

- Saved state, snapshots and caches: expired state snapshots and empty
  directories are swept, snapshots the loader still treats as fresh are kept,
  and orphaned extraction-cache temp files are pruned.
- Pivoting to a compaction summary anchor works, and an agent-requested pivot
  message is labelled as not written by the user, with control characters removed.
- Overlays, approval dialogs and memory text strip terminal escape sequences
  from session text.
- Secret scrubbing redacts private keys cut off before their end line (including
  key headers), cookies and `Cookie` headers, token auth, environment variable
  and connection-string passwords (including uppercase `PWD`), and the
  `SharedAccessKey` colon form. The private-key rule no longer rescans to the
  end of long input.
- Compiler and test errors, and diagnostics that look like search output, stay in
  saved state; errors that were resolved no longer appear in `lastErrors`.
- Providers that authenticate with headers only can run compaction.
- Verification accepts a fallback goal line as required evidence, rejects an
  all-tests-passed claim over a failing run, accepts cargo `Finished` as build
  success, and keeps a deferral rule that a later message restates.
- Extraction binds each tool result to the nearest preceding call with the same
  id, ignores malformed tool arguments, and no longer fails on CRLF summaries
  with code fences.
- File tracking understands more shell commands: backslash line continuations,
  here-strings, `git mv`, `git checkout`, `restore` and `rm`, a lone `&`
  separator, `cd` paths and abbreviated `sort` options. Reads taken before a
  write the tracker cannot see (for example `git clean`, `git stash` or a
  whole-tree `git checkout`) are dropped, and the extraction re-runs when new
  messages hold such a write or the delta deletes a file.
- A goal shift is not recorded when the goal text is unchanged.
- Prompt templates are filled in a single pass, so placeholders inside inserted
  text stay literal; a blank chunk summary followed by a field is rejected; the
  user note reaches the single-pass and assembly prompts.
- Project memory and state are not written under the shared id used for your
  home directory and the filesystem root; session-scoped state is kept.
- A session lease is released when slot creation fails, only one process reclaims
  a stale lease, and a lease without a start time expires at the stale ceiling.
- Hindsight receipt pruning keeps open receipts, save generations and the newest
  deleted receipt per document.
- Overrides saved while a compaction is staged survive; state files with a
  missing array or a bad goal or override list are rejected instead of loaded.
- Batch synthesis cache keys include the model API and base URL; archived reads
  are counted at commit, not at staging; a log cut keeps the first line when it
  lands on a line start; recovery reads only the entries it needs to restore.
- Cancelling a repair stops before hints are written.
- The conversation backup is written before the continuity state, so a crash no longer leaves a state without its restore point.
- A manually approved summary that is rejected at apply time cancels the compaction instead of being replaced by a fresh automatic summary or Pi's own compaction. A summary whose apply failed because Pi's compact call threw is no longer left staged.
- The verifier no longer skips the open-loops check because of an unrelated "unresolved" word, repairs of long summaries are no longer truncated at 8,192 tokens, and the merged state no longer records "Previous goal: undefined".
- The continuity capsule after Pi's own compaction is no longer lost when another entry is appended before the next prompt.
- Background preparation no longer takes the last free compaction slot, automatic compaction no longer stands back while this session's preparation is still running, and the notice when no slot is free no longer says the session is already running.
- The `smart_compact` tool refuses calls when tool loading is off, rate-limits dry runs, checks for a staged summary first and caps `focus` at 500 characters.
- A long run of blank lines in an error message no longer hangs the session, `constructor` and similar words are no longer parsed as modes or actions, and a compaction entry from another extension with malformed topics no longer crashes the continuity context.
- Smart Compact honours `PI_CODING_AGENT_DIR` for settings, state, caches, backups and anchor recall. Anchor recall skips symlinked session files.
- The scrubber keeps `constructor` and `__proto__` keys intact.
- Recalled memory cannot close its evidence wrapper with a tag split by a control character.
- Handoff memory recall stops after one Hindsight timeout instead of waiting up to four. A Hindsight save no longer reports an unknown result when the server confirmed completion but the local receipt ledger could not be updated. Saving while another Pi session writes the receipt ledger waits up to one second for the lock instead of failing with "nothing was sent", and ledger temp files left by a killed save are removed by the next save.
- The "Smart compact applied" notice reads the same for automatic and manual runs. Settings, Home, navigation and backup-restore errors show one scrubbed line instead of the raw message. The model picker in Settings follows remapped select keys and can be cancelled with Ctrl+C.
- Secret scrubbing redacts npm `_authToken=` values, SendGrid `SG.` keys, Google `ya29.` access tokens and the password in `-u user:pass`. With personal-data scrubbing on, the phone rule needs a leading `+`, a parenthesized area code or digit groups split by spaces or hyphens, so timestamps, dates and build numbers are no longer redacted; bare 10-digit numbers are no longer treated as phone numbers.
- Tool and settings descriptions no longer mention removed settings, and `smart_recall` no longer offers an unsupported session scope.
- The standalone session package applies agent pivots instead of sending an internal command to the model.

### Removed

- The pilot scripts (context compatibility, native host, RTK and session
  pilots). They are in the repository at tags v10.0.0 through v10.9.0 but were
  never in the npm package, and no release, CI or test step called them.
- The provider-eval package script.
- The package no longer ships `docs/`, `ARCHITECTURE.md` or
  `assets/README.md`; read them on the repository.
- The live mode of `task-eval` and its Docker sandbox, its cache-warming and background-preparation fixtures and trace output, and the `provider-eval:live` and `telemetry-report` scripts. The offline `task-eval` and `replay-eval` are unchanged.

## [10.9.0] - 2026-11-26

### Fixed

- Secret scrubbing now catches quoted JSON keys ({"api_key": "..."}),
  fine-grained GitHub tokens (github_pat_...), HTTP Basic credentials, and
  short password assignments (DB_PASSWORD=hunter2). Code that computes a
  secret (crypto.randomBytes(32).toString()) is no longer rewritten, and
  very long hyphen-joined input can no longer stall scrubbing for seconds.
  Redacted values keep their quotes and spacing, so scrubbed JSON still
  parses.
- The model picker follows remapped list keys (up, down, confirm, cancel)
  instead of typing them into the search field.
- The row summarising earlier Hindsight saves no longer shows done when a
  save failed or is still open.
- Expanding a handoff in the transcript shows its whole carried-over text,
  not only the excerpt.
- `smart_compact` reports when context usage is not measured yet instead of
  calling the context small.
- Short unquoted YAML passwords (`password: hunter2`) are redacted; type
  names, literals, object-literal variables, index access and interpolations
  stay readable, and punctuation after a redacted value is kept.
- On Linux, a compaction run lease whose PID now belongs to another process
  is reclaimed at once.
- On Linux, a lock whose owner is still running is never taken over, even
  after a long sleep, and a lock whose PID was reused is reclaimed at once.
- Rewind reports keep up to 16,000 characters (was 8,000): one report in
  five ran longer in real sessions. The tool result says when a report was
  shortened, and the parameter states the budget.
- A lock folder left behind by a killed process no longer blocks later
  metrics, settings, and memory writes forever; it is reclaimed when its
  owner is gone. Saving a setting writes through a symlinked settings.json
  instead of replacing the link, drops the legacy semanticCompact key, and
  no longer re-permissions pre-existing directories.
- A compaction run that sleeps with the laptop keeps its run lease for up
  to a day instead of two hours, so waking does not let a second run start
  beside it.
- The agent-facing smart_compact tool no longer carries per-run call,
  token, or latency budget knobs; the configured maxLlmCalls and
  maxLlmInputTokens ceilings govern every run it starts. The deprecated
  profile alias is gone from its schema (mode remains).
- A project's fingerprint session count no longer restarts at 1 after 30
  idle days.
- Session-log recovery uses the host-reported session file instead of
  scanning Pi's session directories.

### Changed

- The agent no longer receives context-fullness percentages or
  tool-output-share figures, injected or in tool results: compaction gate
  refusals are one plain sentence, and smart_context status/plan results
  carry the decision inputs only. The numbers moved to the human-facing
  tool rows and the footer status line (`ctx 72% · cleanup available`).
- Memory status updates and recorded anchors render in the transcript as
  one plain status line with the fact's title instead of a tagged block
  with identifiers; expand the row to see the reference or the anchor
  summary. Toasts lead with the outcome and name the reason or point at
  /smart-compact metrics.
- Over-long agent texts (rewind reports, anchor summaries and carryovers,
  navigation messages) are shortened head+tail and accepted instead of
  bouncing the call for a rewrite. smart_save_memory keeps refusing text
  over its hard caps, because stored facts are never silently truncated.
- A read that a later call edited or re-read in full is now trimmed from
  512 characters instead of waiting for the general 2,048-character floor:
  it is removed because it is stale, and the marker says so.
- Pressure-only cleanup now also commits a planned trim when the prompt
  cache has already expired at the turn boundary, when rewriting history
  costs nothing. The savings floor and cooldown still apply.
- Recording an anchor or committing a checkpoint rewind counts as the end
  of a unit of work for automatic compaction: it clears the retry
  cooldown, so a due compaction is requested at that boundary instead of
  later, mid-task.
- The artifact offload floor follows the active model's window (2% of it,
  bounded to 8k-64k characters) instead of a fixed 16,384 characters.
- Verification records which kinds of content a summary initially missed,
  including summaries it rejects;
  the next run for that project tells the summary model to take extra care
  with them. Compaction metrics gain an archivedReads count of how often
  archived output was re-read since the previous compaction.
- The manual compaction review shows the summary plan for the selected
  model (planned requests, largest request size, window), and the summary
  model picker is searchable and shows the same plan facts per model.
- smart_tools stays hidden in eager tool-loading mode, where every group
  is already loaded; it appears in on-demand mode or when shown via
  /tools. This removes its schema from every request in the default mode.
- Development baseline: pi 1.6.1, bun 1.4.5, typebox 1.4.7; the optional
  Mnemopi component pin moves to 19.2.0 (facade unchanged; existing
  stores open as before). The pi >=0.87.1 floor is unchanged.
- When a capped metrics or damage log fills, it is trimmed to half the cap
  instead of being rewritten on nearly every append.
- The test suite runs against a throwaway HOME, so it neither reads nor
  writes the developer's real Pi caches.
- The published package drops declaration maps, and its type declarations
  use .js import specifiers that standard module resolution accepts.
- Removed dead code: the pre-8.1 continuity-state migration, the unused
  synchronous locked append/trim, and one of two identical SQLite
  transaction adapters.

## [10.8.1] - 2026-11-06

The release owner explicitly requested this stable release under the
version-specific stable exception in `docs/RELEASE.md`. No external canary
cohort is available; this is not a telemetry `PROMOTE` result. Live evidence
is limited to the selected MiniMax-M3.1-Flash route: three transport-success
runs with synthetic raw verifier scores 73/95/57 and latencies of
8153/2512/13573 ms — not full-pipeline, applied-host or canary-quality
evidence, and no other live route has proof. The deterministic release gate
and required PR CI remain mandatory. No automatic stored-state migration,
stage-model reroute, or local-installation update.

### Changed

- CI audits dependencies on every run and opens or comments on a tracking
  issue when the scheduled pi-latest job fails red unseen. (#143)

### Fixed

- Compaction is priced in the active reader's token domain. The window walk,
  native split, manual-preflight preview and final yield check price the
  active model's per-API replay: measured output for unchanged same-model
  messages, API-verified image rules with two-tier Claude pricing, opaque
  signatures and base64 payloads no longer priced by opaque character length
  (retained content and images still carry provider- and replay-aware cost),
  and codex whole-prompt trim pricing keyed on the API rather than the
  provider name. Mid-session model switches reproject the stale measured
  usage on a frozen basis, staged compactions revalidate idempotently
  against a raw tail baseline, and an unproven reprojected basis refuses
  application while legacy staged compactions without carried pricing keep
  the old formula. (#148)
- Synthesis keeps full LLM coverage within call budgets: when the remaining
  calls cannot cover one request per batch plus final assembly, contiguous
  history chunks repack into the minimum admissible request plan with the
  same coverage, and exploration derives its reserve from that minimum
  instead of spending a feasible full-coverage synthesis allowance. (#145)
- Deterministic evidence stays accurate: in-place `sed` scripts are no longer
  recorded as edited files, and passing command chains that end with a
  clean-output exit 1 are no longer cataloged as unresolved errors even when
  marked `isError`. (#144)
- Extraction caches are stamped with the writing build's version; a missing,
  old or malformed stamp is a miss before any fingerprint match. Constraints
  typed by the user keep their `human` origin through compaction continuity:
  the injected-fact filters and state merges retain them instead of dropping
  the rule as a repeated custom message. (#146, #147)
- The deterministic fallback keeps the previously tracked goal and the latest
  user direction as a raw, separately labeled pair: label-shaped text never
  gains raw authority, owned-pair verification requires exactly the canonical
  pair, and a missing pair is repaired by re-rendering it without nesting. (#149)

### Upgrade notes

- Extraction caches written by older builds miss once and are re-extracted.
- Facts and goals that older builds lost or never proved are not reconstructed.
- The legacy 30-constraint cap and characters-per-token estimates remain limits.

## [10.8.0] - 2026-11-05

The release owner explicitly approved this release on npm `latest` under the
version-specific stable exception in `docs/RELEASE.md`. No external canary
cohort is available; this is not a telemetry `PROMOTE` result. Live evidence is
limited to dry runs of two real compaction inputs on one summary route, both
producing LLM summaries, and read-only replays of one real session. The
deterministic release gate and required PR CI remain mandatory. No stored data
or stage-model routing is migrated.

### Added

- Trims can archive old `process` output and `list` results, old `ad-process:notification` messages, and
  `agent_mesh` deliveries that a later successful reply answered. Markers keep the process status, or the sender, id
  and first line. Unanswered deliveries and `agent_mesh` tool results are never archived. (#133)
- `summarySource` (`llm` | `fallback` | `zero-call`) on compaction details and metrics. Status, metrics, canary and
  provider-evaluation reports show the LLM-versus-fallback split. A committed fallback notifies with its cause and
  route, and warns while fallbacks repeat. A canary is held when fewer than 10% of at least 5 planned LLM summaries
  succeed. (#136)

### Changed

- `requireApproval: false` now waives only the confirmation dialog for early anchors. Their cleanup must pass the
  same pressure, readiness and economics gates as agent anchors. (#131)
- No automatic trim, agent trim or anchor cleanup runs while an automatic `settled`/`background` compaction is due.
  Human trims and dialog-confirmed anchors are unchanged. Below the compaction gate, agent trims must pay back within
  `autoTrimBreakEvenRequests`, like automatic trims. (#131)
- `openai-codex` trims are priced as whole-prompt cache misses. (#131)
- Custom messages (extensions, peer agents, process notifications) are never mined as the user's goals,
  constraints, decisions or open loops. LLM transcripts label them `[Extension message: <type>]`. Restored backups
  stay user turns. (#132)
- Facts carried from earlier summaries or saved state are dropped when they only repeat injected custom-message text.
  The user's own rules, and rules quoted by reports, anchors or peers, are kept. Prior summaries never become open
  loops. (#137)

### Fixed

- Reasoning summary models (for example MiniMax-M3.1-Flash) no longer fall back on every run. Single-pass, batch,
  assembly, exploration and repair requests reserve thinking headroom above their visible target. The run output
  budget includes that headroom when any route model reasons. The batch length retry also works for reasoning
  models. (#130, #134)
- The prompt-cache tier now comes from the tier actually written (`cacheWrite1h`), so cold trims and `idle-expiry`
  labels follow 5-minute caches. (#138)
- The package typechecks against Pi 1.5. Tool enums use a TypeBox string enum that emits the same JSON. (#140)
- Background Hindsight tracking checks every receipt at least once. (#135)
- Attention notes name a trim only when it is ready and pays back. The signed-thinking refusal no longer suggests an
  action the model cannot take. (#131)
- `replay-eval` reproduces recorded sessions: on a real session, the none policy now estimates within 1% of the
  recorded cost (it estimated 5.7 times too much). (#139)

### Upgrade notes

- With `requireApproval: false`, an early `smart_navigation anchor` below the pressure band is now only a recall
  point.
- Extraction caches whose prefix contains custom messages miss once after the upgrade.
- Reasoning routes need about 16K more window per request. Feasibility rejects plans that no longer fit.
- With `autoTriggerStrategy: "settled"`, keep Pi's own auto-compaction enabled as a backstop during long tool runs.
  Smart Compact still writes the summary at or above `minContextPercent` (docs/guide.md).

## [10.7.3] - 2026-10-29

The release owner explicitly approved this hotfix on npm `latest` under the
version-specific stable exception in `docs/RELEASE.md`. No external canary
cohort or live provider-quality/cache-recovery evaluation is available; this
is not a telemetry `PROMOTE` result. The deterministic release gate and required
PR CI remain mandatory. No stored data or stage-model routing is migrated.

### Fixed

- State synthesis output targets in prompts and separate the final summary target
  from its hard completion ceiling. Single-pass and assembly receive bounded
  completion headroom; model, provider and run-budget checks remain enforced.
- Retry a length-truncated batch once with bounded output headroom even when
  reasoning is already minimal. Preserve the final assembly call and continue to
  reject malformed or truncated output instead of caching partial summaries.

### Upgrade notes

- Completion headroom can increase actual generated output, within the existing
  run budgets. Persistent provider truncation still uses deterministic fallback.
- The separate Claude OAuth adapter cache-prefix fix is not bundled in this
  package. Updating Smart Compact alone does not fix transient adapter docs
  injection; see [adapter PR #11](https://github.com/minzique/pi-claude-oauth-adapter/pull/11).

## [10.7.2] - 2026-10-26

The release owner requested an immediate stable hotfix on npm `latest` for the
Hindsight notification flood on resume/reload. This version-specific exception
under `docs/RELEASE.md` has no external canary or live provider-quality evidence;
it is not a telemetry `PROMOTE` result. The deterministic gate and required
PR CI remain mandatory. No server change or application data migration is needed.

### Fixed

- Summarize the older Hindsight receipt group once on session resume/reload,
  instead of appending one completion message per historical record. Preserve
  individual notifications for current-session saves, honest mixed outcomes,
  compaction-safe delivery and suppression after shutdown or target changes.
  Existing session history and remote memory are not rewritten.

## [10.7.1] - 2026-10-25

Dependency and toolchain maintenance patch. The release owner explicitly
approved `10.7.1` as a stable release on npm `latest`, under the version-specific
exception in `docs/RELEASE.md`. No external canary cohort or live
provider-quality evaluation is available. This is not a telemetry `PROMOTE`
result and does not waive the deterministic release gate or required PR CI.

### Changed

- Refresh the pinned development Pi SDK trio (`pi-ai`, `pi-coding-agent`,
  `pi-tui`) to `1.4.0`; the supported host floor remains `0.87.1`.
- Update the optional Mnemopi engine to `18.12.6`, Bun/runtime types and the
  CI toolchain to `1.4.4`, and the development `undici` override to `8.12.3`.
  Keep optional-component peers, readiness commands and setup docs aligned.
- Update publisher npm to `12.2.1` and align the release checklist.
- Update development TypeBox to `1.4.3`; retain its wildcard host peer and
  external bundling. No Pi host or user memory store is automatically
  upgraded by these project changes.
- Document how to update an existing installation, refresh optional components
  deliberately, and inspect raw npm registry metadata after publication.

### Upgrade

- Use `pi install npm:pi-smart-compact` for the stable channel, then restart Pi
  after the current turn and compaction have finished. See the
  [update guide](docs/guide.md#update-an-existing-installation).
- Optional Mnemopi/Bun components are not automatically synchronized by an
  extension update. Refresh only components you use with the commands in
  [Optional components](README.md#optional-components).
- Pi `0.87.1+` and Node.js `22.19+` remain supported. Commands, settings and
  storage paths are unchanged; this patch requires no application data migration.

## [10.7.0] - 2026-10-25

The release owner requested `10.7.0` as a **stable release on npm `latest`**,
instead of remaining on the preceding RC. This is the version-specific owner
exception allowed by `docs/RELEASE.md`: no external canary cohort or live
provider-quality evaluation is available. It is not a telemetry `PROMOTE`
result and does not waive the deterministic release gate or required PR CI.

- Ships the Smart Compact documentation and visual identity, compaction-safe
  notification delivery, background Hindsight tracking, and memory-outcome fixes
  described in `10.7.0-rc.1` below.
- Only the version metadata and this release record differ from the RC; no
  runtime behavior, defaults, supported host versions or data formats change.
  No migration is required. The existing RC remains on npm `next`.

## [10.7.0-rc.1] - 2026-10-25

Release candidate on npm `next`, not a stable promotion. No external canary
cohort or live provider-quality evaluation is claimed. The previous stable
release remains on `latest`. Package, command, settings, paths and memory ref
formats are unchanged; no migration is required.

### Changed

- Restore **Smart Compact** as the single product name across the README,
  guides, package metadata, support and runtime messages. Historical release
  notes keep their original names.
- Replace the old header with an original illustrated workbench: session pages,
  a binding press, a checked working folio and retrievable evidence. Add a
  distinct bound-folio emblem, light/dark wordmarks and package artwork, all
  reproducible from a self-contained vector master with `bun run brand`.
- Reorganize the README and documentation index around reader tasks. Correct
  stale cleanup limits, version guidance and `requireApproval` explanations;
  add documentation-link and visual-asset regression checks.

### Security

- Override the development/CI install's `undici` to `8.12.2`, fixing the three
  advisories reported against the Pi SDK's exact `8.10.2` dependency. Supported
  Pi versions and runtime dependencies are unchanged. This override does not
  patch a user's separately installed Pi host.

### Fixed

- Participating notification extensions can defer delivery throughout manual
  summary preparation and native compaction using a session-bound FIFO queue.
  Delivery waits for a safe post-compaction boundary instead of treating the
  commit hook as idle; cancellation retains queued messages for the next natural
  run or a successful retry. Silent-host watchdog recovery waits for real idle
  and cannot release another request's scope. Failed senders no longer block
  healthy notifications. A queue counter and cancellation guidance make the
  waiting state visible, with an explicit in-memory/reload warning. This opt-in
  protocol does not intercept unmodified senders or add disk durability.
  On older supported Pi hosts, delivery waits for `turn_start` when the
  pre-start hook still reports idle, preventing a nested prompt after cancellation.
  Passive messages remain recorded for the next request without an extra wake.
  See [message delivery](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/message-delivery.md).
- Hindsight accepted/unknown submissions now receive bounded background status
  tracking and non-waking completion/failure updates, instead of looking pending
  until a later recall. Tracking resumes current-project receipts on session
  start, respects compaction and target changes, and never submits new memories.
  Late status checks cannot undo a concurrently resolved receipt.
- Mnemopi lock guidance preserves an unknown write outcome instead of incorrectly
  claiming nothing changed. Background memory-status notices cannot replace the
  real task goal or become extracted constraints.

## [10.6.2] - 2026-10-18

- The release owner approved `10.6.2` as a stable patch release to `latest`
  without a canary cohort. Evidence: the deterministic release gate
  (source/scripts/test/bench typechecking, the full suite, the adversarial
  gate, bench, build, packed-install audit, latest-Pi compatibility),
  minimum-Pi (0.87.1) compatibility, `bun audit`, and per-pull-request CI on
  the exact merged commits. Evidence limits: no external canary cohort and no
  live session run of this version; recorded here as the owner exception
  required by `docs/RELEASE.md`.

### Fixed

- The verification gate no longer reports a `semantic-contradiction` for a
  self-consistent constraint whose only negation sits in a subordinate clause
  such as "no need to check config" (issue #116, fix #117). Source polarity is
  now derived from the clause containing the semantic anchor, and target
  negation is scoped the same way. Known limit: a real negation sharing the
  same punctuation-free clause as a "no need" phrase is skipped with it, and
  polarity only counts within two tokens of the anchor — accepted as a
  conservative trade-off. `DEBUG=smart-compact` now traces every
  `semantic-contradiction` decision with the source/target fragment pair, the
  anchor and the polarity flags, and `supersedesConstraint` is covered by
  direct polarity tests.
- A Hindsight save whose same-revision status check uncovers a definite
  server-side failure now resubmits once with a fresh operation id in the same
  call instead of reporting a failure the caller had to save again (#120).
  Unknown outcomes keep the old operation id and stay idempotent.
- Open Hindsight receipts saved against a server or bank that is no longer
  the configured target drained nowhere: every recall filtered them out by
  scope, so they could never refresh and held ledger capacity forever (#121).
  A recall now drains them locally to `failed` after the same 24-hour window,
  without contacting the old server. The recall footer "Prior saves" is
  renamed to "Receipts refreshed" because it counts only the receipts that
  call refreshed.

## [10.6.1] - 2026-10-18

- The release owner approved `10.6.1` as a stable patch release to `latest`
  without a canary cohort. Context pressure after a trim or rewind now comes
  from the last measured usage instead of Pi's text-only estimate, which can
  change when automatic cleanup and compaction start. Evidence: replay of 7 real
  rewinds (anchored figure 0.3–2% from the next measured input), the
  deterministic release gate, and minimum-Pi (0.87.1) compatibility. Evidence
  limits: no external canary cohort and no live session run of this version;
  recorded here as the owner exception required by `docs/RELEASE.md`.

### Changed

- Optional component pin: `@oh-my-pi/pi-mnemopi` 18.12.1 (was 18.11.3). Its
  source and types are unchanged; its own dependencies moved to 18.12.1. An
  installed 18.11.3 keeps working, because Smart Compact checks that the
  component is present, not its version. Readiness shows the 18.12.1 install
  command. The README disk-use figure is corrected to 140 MB, measured on
  macOS arm64 with the documented install command (both pins measure the same).

### Fixed

- Context pressure no longer drops after a trim or rewind and jumps back on the
  next response. Pi's `getContextUsage()` stops using the measured usage once a
  context edit follows it and counts only visible text (missing encrypted and
  signed reasoning); on real rewinds it read 14–33% below what the provider
  measured next. Smart Compact now keeps the last measured usage and applies
  only the edits' estimated change (0.3–2% from the next measured input), with
  Pi's own estimate as the floor. Pi's footer is unchanged.
- Research rewind also archives large research outputs inside batches it keeps
  (a batch stays when it contains an instruction read, an error or a
  side-effecting call). Those outputs become recoverable markers; the report
  states how many were archived and their size. Under signed Anthropic thinking
  the markers are skipped when they would invalidate it.

## [10.6.0] - 2026-10-17

- The release owner approved `10.6.0` as a stable minor release to `latest`
  without a canary cohort. Default cleanup behavior changes (trims consider
  outputs from 2,048 characters; research rewind removes read-only shell
  commands); Anthropic server-side context editing stays `off` by default. The
  deterministic release gate covers the touched paths. Evidence limits: no
  external canary cohort, no live provider-quality evidence, and Anthropic
  `context_management` was not exercised against the live API; recorded here
  as the owner exception required by `docs/RELEASE.md`.

### Added

- `providerContextEditing` (`Anthropic server cleanup`, default `"off"`): for
  direct Anthropic sessions, adds Anthropic context editing to the session
  model's requests. Old shell and read-only research tool results are cleared
  server-side from the cleanup band; `"tool-results-and-thinking"` also clears
  thinking older than the last 4 turns. The session history is unchanged and
  signed thinking stays valid, which local trims cannot provide there.
- Research rewind removes shell commands that only read: allowlisted commands
  (`rg`, `grep`, `cat`, `sed -n` ranges, `git diff/log/show`, ...) without
  variables, globs, substitutions, heredocs or file redirects. With signed
  Anthropic thinking, a detour that only reads can therefore be rewound.

### Changed

- Trims consider tool outputs from 2,048 characters (previously 4,096).
- Anchors, trims and rewinds report why nothing was cleaned up (no eligible
  output, savings under the floor, or cooldown) with their numbers. A rewind
  report states the characters removed and the tool batches kept; a refused
  rewind names the kept batches.
- The context-pressure hint no longer suggests an anchor when cleanup is
  blocked. It states when a rewind can still apply.

- Optional component pins: `@oh-my-pi/pi-mnemopi` 18.11.3 and `bun` 1.4.3.
  The install commands in readiness messages and the README use these versions.
  The Pi peer floor stays `>=0.87.1`. Development now runs against Pi 1.3.0.
- The yield check accepts a verified summary up to 5% over the planned
  post-compaction target (previously 1 token). Staged candidates are
  revalidated with the same rule.
- Constraint findings from the verification gate name their origin: `message
  #N`, `continuity state`, `focus`, or `compaction note`.

### Fixed

- Synthetic compaction anchors no longer repeat the compaction summary in the
  model context. The summary stays in the anchor's details for navigation.
- `smart_navigation` anchor results no longer repeat the summary passed in the
  call.
- Heredoc bodies are no longer parsed as shell, so `x => y` in a heredoc no
  longer records `y` as a modified file.
- Smart Compact's own context-pressure hints are no longer summarized as open
  loops.
- Runs with deterministic fallback batches no longer credit the synthesis
  route with the summary's quality score in metrics.
- MiniMax-M3 compaction calls no longer end at `max_tokens` without text. A
  `minimal` thinking level is now sent without thinking: MiniMax-M3 thinks only
  when asked, and enabled thinking ignored `budget_tokens`. The `minimax`
  output cap is raised from 4096 to 8192, so the 6000-token balanced summary
  budget is no longer cut.
- The verification gate no longer fails every run on evidence it can never
  accept. The floor's own "Topics Covered" lines are not mined as rules. Of
  two required rules the gate reads as contradicting, the newer one retires
  the older. A steering focus can no longer be scored as contradicted.
- `smart_compact` metrics reports now list recent issues. Gate failures
  record their first findings there.
- Summary-route, explore, batch, single-pass and assembly fallbacks now show
  their literal cause in the TUI and in Recent issues, once per session per
  cause. Verbose or debug mode is no longer needed.
- `smart_compact`'s own failures are no longer carried into summaries as
  unresolved session errors.
- Only the Constraints section of a host compaction summary is mined for
  rules. Its other sections are history.

## [10.5.0] - 2026-10-14

### Release approval

- The release owner approved `10.5.0` as a stable minor release to `latest`
  without a canary cohort. Defaults are unchanged (`requireApproval` stays
  `true`), so with default settings every dialog behaves as in `10.4.0`; the
  deterministic release gate covers the touched paths. Evidence limits: no
  external canary cohort and no live provider-quality evidence; recorded here
  as the owner exception required by `docs/RELEASE.md`.

### Changed

- `requireApproval: false` now also covers the anchor early-cleanup dialog and
  the project-memory save/resolve confirmations, and permits headless memory
  writes. It previously governed only the manual compaction apply screen.
- The `smart_save_memory` tool description now reflects the `requireApproval`
  setting at registration instead of always claiming a confirmation dialog.

## [10.4.0] - 2026-10-11

### Release approval

- The release owner approved `10.4.0` as a stable minor release to `latest`.
  Every new behavior is opt-in or conservative by default: with default
  settings, trim timing, hold logic and safety guards behave as in `10.3.1`,
  and no new model request is added. Publication is gated on this exact
  candidate's deterministic release checks and required CI. Offline
  regressions and recorded-session replay do not establish production
  cache-hit savings or invoice-level cost; the cache-inactive route detector
  and the readiness surfaces report observed cache behavior instead.

### Added

- **Configurable trim economics.** `autoTrimBreakEvenRequests` (default 24,
  range 1–1000) and `autoTrimMinSavingChars` (default 16384, range 0–10000000)
  replace the fixed automatic-trim limits. Planning now walks a tail-aware
  candidate frontier — the rewritten cache suffix runs from the first edited
  entry, so dropping an early low-value output can let the rest pay back its
  cache rewrite — and the largest feasible batch by saved characters wins.
  Plans without price data behave exactly as before.
- **Fingerprint-aware pending lifetime.** `pendingFingerprintTtlMs` (default 0
  = off, range 60000–3600000) lets a prepared summary serve past its
  wall-clock lifetime, until the configured ceiling, while the live branch
  still matches its captured prefix. Consume-site revalidation, append-only
  growth accounting and all safety checks are unchanged.
- **Provider cache-capability matrix.** Documented marker levels, selectable
  TTLs, write/read price multipliers and routing keys per provider.
  Anchor-cache rewriting skips routes documented to ignore message-level
  markers (Moonshot's Anthropic-compatible top-level-only contract);
  unverified providers keep current behavior.
- **Cache-inactive route detection.** Three consecutive large requests with
  zero cache reads flag a documented-caching route once in metrics and
  readiness. Cache hits and write-dominant rebuilds reset the streak; unknown
  providers without a documented discount are never flagged.
- **Routing-key stamping (opt-in).** `promptCacheRoutingEnabled` (default
  false) stamps a stable per-session `prompt_cache_key` on OpenAI-shaped
  request payloads for engine-routing stickiness. Anthropic-shaped payloads,
  existing keys and unresolved sessions are untouched.
- **Long-context pricing visibility.** Context pressure surfaces report the
  200K-token long-context pricing crossing for first-party Anthropic routes
  on larger policy windows.
- **Trim ROI.** `smart_context status` reports archived outputs, archived
  characters and net saved characters derived from the branch's own trim
  records; foreign-edited references drop out of the totals.
- **Summary pseudo-anchors.** A committed Continuity compaction becomes a
  synthetic anchor at the post-compaction leaf: a recall surface and pivot
  target. In-session lists keep the newest two visible; name collisions get
  numbered suffixes; cross-session lineage recall shows all of them.

### Changed

- Automatic trim planning is tail-aware (see above); with the default
  settings and prices this only unblocks cleanup that previously stayed
  blocked, and never trims more per boundary than the existing 32-output cap.

## [10.3.1] - 2026-10-10

### Release approval

- The release owner explicitly approved `10.3.1` as a stable patch to `latest`
  with a version-specific canary exception. Publication remains gated on this
  exact candidate's deterministic release checks and required CI. No
  version-specific applied-canary cohort or live provider-cache validation
  exists; offline regressions and recorded-session replay do not establish
  production cache-hit savings, invoice-level cost or a `PROMOTE` result.

### Fixed

- **Cache-aware early cleanup.** Reaching the early cleanup gate no longer
  bypasses cache break-even checks for automatic trims. Below the compaction
  gate, unknown prices or poor payback leave cached history unchanged in the
  default pressure-only mode, without queuing a cold-cache rewrite. At the
  compaction gate, safe cleanup can still prioritize freeing context over
  cache economics. Profitable early cleanup, explicit manual/agent requests,
  opt-in cold-cache timing, safety guards and preparation ordering remain
  covered by regression tests. No new setting or model request is added.

## [10.3.0] - 2026-10-06

### Release approval

- The release owner explicitly approved `10.3.0` as a stable release to `latest`
  with a version-specific canary exception, not an RC. Publication remains
  gated on the exact candidate's deterministic release checks and required CI.
  No version-specific applied-canary cohort or live provider/signature test
  exists. Offline regressions do not establish provider-side signature
  acceptance, cache-hit savings, production quality or a `PROMOTE` result.

### Added

- **User-confirmed early anchors.** In pressure-only mode, an explicitly
  user-requested anchor can ask Pi for one-time host confirmation, then save the
  anchor and request one safe cleanup below pressure or with unknown usage.
  No model argument grants permission and no setting changes. Rejection,
  cancellation, stale session/history and revoked navigation/tool access fail
  closed; confirmed cleanup still revalidates the originating batch, policy,
  prepared work and signed thinking. Autonomous actions retain their timing
  gates. No extra summarizer request, automatic full compaction or general
  pressure bypass is added.

### Fixed

- **Model-aware cache lifetime.** Economic cleanup, the host cache ledger and
  replay estimates now share Pi's model cache-lifetime metadata instead of
  assuming five minutes for every provider. A 30-minute cache is not cold at
  minute six. Unknown/invalid lifetimes cannot authorize a cold trim; pressure
  and manual cleanup remain available. With no recorded retention choice the
  longest advertised tier is used, and shorter tail writes do not retire an
  observed 1h prefix. Model switches do not reuse the previous route's clock.
  Ledger expiry/cause labels are explicitly estimates. Replay assumes no cache
  reuse when lifetime metadata is unknown, without changing measured baseline
  usage. Automatic cleanup thresholds and provider routes are unchanged.
- **Research checkpoint/rewind semantics.** A bounded read-only investigation
  can return to its checkpoint with one findings report even below pressure,
  with unknown usage, or after pressure clears before commit. Automatic
  cleanup and autonomous agent trim/anchor retain their pressure gates. Active checkpoints
  cannot be silently replaced. Guidance distinguishes research return from
  cleanup and points an active investigation at rewind rather than a new anchor.
  Transient owned pressure hints inside the detour leave active context too;
  checkpoint-prefix and unrelated extension messages are preserved.
  Known read-only graph, diagnostic and web tools participate in recoverable
  cleanup; source snippet first deliveries and explicit instruction reads stay
  protected. Branch, permission, preparation, side-effect and signed-thinking
  safeguards remain in force; no extra summarizer request or per-turn notice.

## [10.2.1] - 2026-10-05

### Release approval

- The release owner approved `10.2.1` as a stable patch with a version-specific
  canary exception. Publication remains gated on the deterministic checks for
  this exact candidate. No version-specific applied-canary cohort or live
  provider/signature test exists; offline regressions do not establish cache-hit
  savings or a `PROMOTE` result.

### Fixed

- **Native compaction prefix.** Reuse Pi's complete system/tool transcript
  instead of prepending the current prompt and loadout a second time. Legacy
  histories without an initial system message retain their fallback. Real-adapter
  regressions cover initial and repeated native compaction; provider-side
  thinking-signature acceptance is not claimed by these offline tests.
- **Context attention follows execution gates.** Do not recommend trimming over
  prepared compaction. Recompute prompt-start guidance instead of parking stale
  pressure in `nextTurn`, and describe settled, background and native-hook
  strategies separately. History guidance remains available with navigation off;
  checkpoints no longer promise that a later rewind will be safe. Anchor advice
  does not guarantee cleanup or cache hits, and manual-mode compaction advice
  distinguishes staging from applying. A real offline Pi lifecycle regression
  covers compaction between a completed high-pressure turn and the next prompt.

## [10.2.0] - 2026-10-05

### Release approval

- Minor release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.2.0`; the feature is evidenced by unit tests
  only. The note is gated by `Navigation guide` (`contextGuidanceEnabled`)
  and turns off with it.

### Added

- **Context attention.** Context pressure used to reach the model only through
  the human status line and `smart_context status` results, so the anchor,
  checkpoint/rewind, trim and compaction tools sat idle until a person asked
  for them. The extension now sends the model one short note when usage
  enters the cleanup band and one more at the compaction band, naming only
  the actions available right now: `smart_navigation anchor` (with the lazy
  `smart_tools` load step when needed), `smart_context checkpoint`/`rewind`
  and `trim` only when history edits are possible on this model (signed
  Anthropic thinking blocks them), plus whether automatic compaction will
  prepare. Mid-turn the note rides along with the next tool batch; at a turn
  end a cleanup note waits for the next prompt and a compaction note is
  skipped under auto-trigger because settled compaction runs first. One note
  per band per session, re-armed once pressure clears; the note is a tail
  message, so the cached prefix is untouched. Gated by `Navigation guide`
  (`contextGuidanceEnabled`), tool loading and agent tool access.

## [10.1.5] - 2026-10-05

### Release approval

- Patch release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.1.5`; the fix is evidenced by unit tests and
  offline replay of a recorded session's cache usage only.

### Fixed

- **Anchor prompt cache no longer evicts the rolling cache marker on OAuth
  payloads.** pi-ai places `cache_control` on both OAuth system blocks (the
  Claude Code identity line and the system prompt), so an Anthropic request
  already carries four breakpoints: identity, system prompt, tools, rolling
  tail. Adding the anchor marker made five, and the limit enforcement dropped
  the first foreign message marker, which was the rolling tail. From the
  first turn after an anchor every request then read only the prefix up to
  the anchor and wrote nothing: `cacheWrite` stayed 0 while uncached input
  grew turn by turn (a recorded session fell from 99% to 40% cache hits and
  stayed there through a compaction that kept the anchor). The rolling tail
  is now never an eviction candidate; the redundant identity marker goes
  first, then the tools marker, both of which only cover prefixes of the
  system-prompt marker. API-key payloads (one system marker) were unaffected.

## [10.1.4] - 2026-10-02

### Release approval

- Patch release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.1.4`; the fix is evidenced by unit tests and
  offline replay of recorded sessions only.

### Fixed

- **Evidence lines no longer manufacture a file by cutting through a path.**
  `summaryEvidenceLine` cut at the character limit wherever it fell; the
  cross-compaction delta cuts loop summaries at 60 characters, and in a
  recorded session that landed inside `.json`, so the summary carried
  `OPENCLAW_HOME/.openclaw/openclaw.js`, a file that never existed. The
  verifier flagged it as fabricated (repairable, so not blocking), but a
  reader of the summary would have looked for it. The cut now backs off to
  the last separator inside the split token (a true directory prefix) or to
  the token start; shorter cuts remain prefixes of longer renderings, so
  needle checks keep matching.

## [10.1.3] - 2026-10-02

### Release approval

- Patch release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.1.3`; the fix is evidenced by the state-step
  regression test and offline replay of recorded sessions only.

### Fixed

- **The post-state gate no longer rejects a summary that passed the
  post-synthesis gate.** Synthesis, the deterministic floor and the
  post-synthesis gate verified against the previous snapshot while the
  post-state gate verified against the merged state, whose collections are
  bounded (constraints capped at 30, current facts first). A rule the previous
  snapshot carried in an older form — "`lucky-phoenix` writes production code …
  Avoid parallel writes" beside its current form ending "`lucky-phoenix` not
  active" — was required at the first gate, so the floor rendered both; the
  merge dropped the older form past the cap, so at the second gate it was no
  longer required, and the current rule's negated anchor read it as a
  summary-authored contradiction (80/100, not deterministically repairable,
  session uncompactable; recorded three times on 10.1.2). The extract step
  now previews the merge (`previewMergedContinuity`) and every earlier stage
  verifies against that preview, so all gates demand the same evidence.
  Offline replay of five recorded sessions: post-state 100/ok.

## [10.1.2] - 2026-09-30

### Release approval

- Patch release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.1.2`; the fix is evidenced by the test sweep
  and offline replay of recorded sessions only.

### Fixed

- **The deterministic quality floor can no longer fail its own verification
  gate.** The floor rendered every extracted constraint, including ones the
  user had since released (`factOverrides`), stale implicit decisions, and its
  own `[focus]`/`[note]` steering tags, while the verifier required a
  different set; a released prohibition beside its live replacement, an error
  message naming the action a rule forbids ("daemon restart failed" beside "Do
  not restart the daemon"), or a steering focus that named that action, each
  scored as a semantic contradiction, which deterministic repair cannot fix,
  so every candidate was rejected. The floor now renders exactly the
  verifier's required evidence (`collectVerificationEvidence`), written
  whole; the contradiction scan treats required error lines and the steering
  focus as polarity-free; and the floor's goal falls back to the continuity
  goal. Summary-authored contradictions and two live rules of opposite
  polarity still fail. A 512-combination sweep over the evidence sources
  (retired rule, low-confidence inverse, non-live text, continuity-only rule
  or goal, overlapping errors, implicit inverse decision, coverage overflow,
  over-limit texts) asserts no non-repairable gap.
- A user steering note longer than the constraint line limit is required,
  rendered and repaired whole; a summary that cuts its trailing prohibition
  is still rejected as altered evidence.
- Display labels `Critical:`, `Open loop:`, `Unresolved error:` and
  `Resolved error:` (plain or bold) are stripped before semantic comparison
  like `Constraint:`/`Goal:`/`Decision:` already were.

## [10.1.1] - 2026-09-30

### Release approval

- Patch release approved by the release owner after the deterministic gates
  on the exact candidate. No version-specific applied-canary cohort or live
  provider run exists for `10.1.1`; the verifier and extraction fixes are
  evidenced by offline replay of recorded sessions only.

### Fixed

- Verification no longer rejects every candidate over its own required
  evidence. Two recorded defects had the same shape: the deterministic floor
  is built from exactly the lines the verifier demands, so a line the verifier
  also scores as a defect leaves nothing that can pass, the session stays
  uncompacted at 99% context, and Pi's own summarizer then hits its output
  cap. First, the contradiction scan judged "Continue to avoid commits,
  installation, or live daemon restart ... (`agm restart` deliberately
  deferred)" as a positive "restart" beside "avoid live daemon restart":
  negation near the anchor cannot see a coordinated list or a split clause.
  Required evidence lines are now compared by sentence-level polarity, the
  judgment the scan already applies to its source, so lines that agree are
  not scored against each other; two required lines of opposite polarity
  ("Do not publish stable" beside "Must publish stable now") remain a gap,
  and summary-authored contradictions are never exempt. Second, the outcome
  claim scan read a recorded bug ("message lost with no error surfaced") as
  a success claim, repair removed it, and the next pass reported the
  constraint missing. Exact renderings of required evidence are no longer
  outcome claims; prose that echoes such a phrase still needs tool evidence.
- Extraction ignores harness-injected `user` messages: pi-processes
  `<process_event>` notifications, this extension's own continuity bridge
  ledger, and agent-mesh envelopes. They were mined as the active goal, as
  constraints (with `Constraint:` labels accumulating across generations),
  decisions, and recent user requests. Continuity labels quoted by Pi's own
  compaction summary are stripped before constraints are stored.

### Changed

- Automatic runs are capped at 300 seconds instead of 60, and
  `autoTriggerTimeoutMs` defaults to 300,000 ms. Recorded MiniMax M3 runs took
  26–45 s when they finished and ~40% of automatic attempts were cut at the
  old 60 s cap, each leaving the session for Pi's own compactor.

### Repository

- Research reports and review findings are now local, ignored artifacts rather
  than tracked repository content. Existing files stay on disk; Git history
  and published release tags are unchanged.

## [10.1.0] - 2026-09-29

### Release approval

- The release owner explicitly approved shipping `10.1.0` to stable without
  a new version-specific applied-canary cohort or a `PROMOTE` result for this
  version. Deterministic release gates and protected PR CI still apply. This
  is an approval and evidence limit, not a claim that live quality or savings
  were measured for `10.1.0`, and not a claim that final release checks have
  already passed.

### Added

- Native tool rows for all six agent tools (`smart_tools`, `smart_context`,
  `smart_navigation`, `smart_recall`, `smart_save_memory`, `smart_compact`):
  compact status lines with honest states (queued, staged, dry-run, skipped,
  pending, failed, cancelled are never shown as done/applied/saved), bounded
  previews when collapsed, and the full original result text when expanded
  via the configured native expansion key. Rows are call-time snapshots with
  no polling.
- Memory saves surface stable refs and titles: completed saves are marked
  searchable, accepted saves are clearly not yet searchable, and uncertain
  outcomes keep their operation identity. Recall shows prior-save receipt
  states (completed/pending/failed/unknown) from the refresh it already runs,
  and long recalled facts are marked as excerpts rather than complete memory.
- Shared usage/pressure gates in `smart_context status`, navigation footer and TUI.
- `task-eval --tool-loading=eager|lazy`, with tool schemas included in normalized
  prefix comparisons. Offline results remain lifecycle evidence, not billing proof.
- A documented cache-first configuration using idle compaction and initial
  output offload, pressure-only cleanup and no speculative preparation.

### Changed

- Intermediate synthesis fallbacks stay in progress/metrics instead of warning
  toasts; applied results still disclose fallback use. Prompt-cache attribution
  stays in Readiness/metrics without duplicating Pi's cache-miss notice.
- Pressure-first defaults: stable eager tool exposure, early batched cleanup,
  and idle compaction at 80%. `contextPressureOnly: false` explicitly opts into
  earlier economic/cold-cache cleanup. Human commands keep early-operation access.
- Agent anchors now request one safe cleanup of their new region through the
  existing trim controller. Prior anchor prefixes and recent work stay protected;
  append-only anchors no longer discard paid background preparation.

### Fixed

- EESV preserves verbatim constraints and negative contractions, verifies explicit
  question–answer pairs (including short and numeric choices), and keeps the
  latest answered decision across fallback, verification and continuity state.
  Repair cannot certify a wrong answer by merely appending the correct one.
- Constraint retirement requires directed release evidence instead of treating
  questions, criticism, reported behavior or denied permission as authorization.
  Genuine user rules are no longer discarded merely for saying “do not bypass
  verification.” Dialog results are paired by tool-call ID, and fresh/cached
  extraction use consistent retry-result classification, including sibling retries.
- Single-pass and final assembly reject known nonterminal or fence-truncated
  responses before synthesis caching and use the existing deterministic fallback.
- Credential availability checks honor run cancellation without holding the run
  lock until auth finishes. Late auth results cannot resume the cancelled run.
  The settled watchdog distinguishes a busy host from an idle missing result
  instead of suggesting a conflicting manual retry while Pi is busy.
- Exploration now leaves two calls for batch synthesis and final assembly,
  including probe/direct/retry paths. Batch retries and queued workers also
  preserve the final assembly call instead of exhausting the shared budget.
- Continuity display labels (`Constraint:`, `Goal:`, `Decision:`) no longer make
  an unchanged carried fact fail semantic verification. Actual contradictions
  still block apply.
- Automatic idle compaction now cools down after failed and timed-out attempts,
  not only successful compactions, preventing repeated idle events from spending
  another model budget. Manual compaction and Pi's own recovery stay available.

- Client trim/rewind refuse edits that would invalidate retained signed Anthropic
  thinking. Background candidates validate system/tool changes; configured
  `pendingTtlMs` now governs both staged and background summaries. Loaded tools
  remain stable across compaction.

## [10.0.1] - 2026-09-28

### Removed

- Name-based startup scanning of unrelated extensions and instructions to
  disable or uninstall them. An unrelated command name no longer produces a
  guessed extension-conflict warning. Actual compaction lifecycle and
  continuity-state checks remain in place.
- Unrelated extension lists and compatibility-policing guidance from current
  product documentation and release notes. Required and optional dependency
  instructions, legacy session-data support and license attribution remain.

## [10.0.0] - 2026-09-28

**Pi Continuity**: the stable release of the context-hygiene and session-continuity
rework. This release includes the work recorded in the unpublished
`9.8.0-canary.*` candidates below; those candidates were never npm releases.

### Upgrade from 9.x

- Requires Pi **0.87.1+** and Node.js **22.19+**. The npm package remains
  `pi-smart-compact`; commands, settings namespace and stored paths are not
  renamed. See the [upgrade guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#upgrade-from-9x).
- A bare `/smart-compact` opens Home in the TUI. Use **Compact now** for the
  interactive flow; print/RPC/SDK use still runs compaction directly. Apply a
  reviewed summary with **A**, not Enter.
- Agent tools load on demand through `smart_tools` by default. **Always
  available** remains an explicit alternative; tool visibility is not permission
  to bypass compaction or memory confirmation controls.
- Mnemopi, its optional Bun runtime and image rendering are separate optional
  components, not automatic downloads. Readiness shows the correct install
  command. The default local graph does not require these components.
- Claude subscription requests require the separate adapter with final-payload
  normalization; the published adapter `0.2.2` alone does not cover nested calls
  (upstream PR #10).

### Added

- Recoverable context hygiene: queued manual and automatic cleanup, large-output
  offload, checkpoint/rewind, archived-output search and paged reads. Automatic
  cleanup uses pressure, catalog-price break-even or a cold-cache boundary;
  shell calls, failures, instructions and recent work retain their protections.
- Session anchors, read-only recall across earlier sessions and branch navigation
  with required carryover. Handoff opens a fresh session from recorded state
  without a model call; lineage retrieval reaches parent-session evidence.
- A five-choice Home screen, task-oriented settings, effective-state/readiness
  diagnostics, storage reporting and a host prompt-cache ledger.
- Exclusive project-memory backends: the local graph, an optional local Mnemopi
  engine or an existing Hindsight server. Explicit saves need confirmation;
  stable backend-bound refs support resolution without silent store fallback.
- Opt-in background preparation, provider-native compaction, image snapshots
  and an explicitly loaded RTK companion. EESV text remains the default;
  experimental provider/image results are not proof of semantic fidelity or
  billed savings.
- Read-only session replay estimates and paired continuation/memory evaluation
  tooling, with offline defaults and explicit approval for live provider use.
- GitHub-release-driven npm Trusted Publishing. `publish.yml` uses OIDC instead
  of a stored npm token, preserves the full `prepublishOnly` release gate and
  maps stable releases to `latest`, prereleases to `next`.

### Changed

- Documentation now separates quick start, usage/reference and historical
  evidence; long guides have clearer navigation and troubleshooting. Corrected
  local-memory defaults, automatic-cleanup tool requirements, settings refresh
  behavior and optional Hindsight authentication. Shipped pages link to
  repository-only material without depending on excluded local files.
- Pi Continuity has a unified return-path mark, outlined vector banner and
  reproducible SVG/PNG exports. The catalog image URL is unchanged; the README
  uses a font-independent PNG banner. Asset ownership and export instructions
  are documented in `docs/identity.md` and `assets/README.md`.
- Contributor and issue templates reflect current tools, privacy boundaries
  and package contents. Repository paths and runtime identifiers are unchanged.
- Dated reports and pilot data moved to `docs/reports/` and, like the review
  findings, are no longer packed into the npm package (about 150 KB less per
  install; `docs/README.md` still indexes them).
- `replay-eval` gained `--since=DAYS` and `--progress`, and a session file that
  changes while it is being read (a live session) is now skipped and counted
  instead of failing the whole run.

### Fixed

- Context edits, queued navigation and staged compactions revalidate branch,
  session, model, configuration and cancellation state before applying. Rewind
  and pivot change context, never files or external side effects.
- Archived-output integrity, lineage authorization and target-bound memory refs
  reject tampered or mismatched evidence instead of silently reconstructing it.
- Provider calls use the requesting Pi session's model runtime, preserving
  registered provider overrides. Native replay requires matching provider state
  and the exact host summary wrapper.

### Release decision

The release owner explicitly approved **10.0.0 stable** instead of another
canary. The available canary report was `HOLD`, with no completed candidate
cohort; this is a version-specific release-owner exception, not a `PROMOTE`
result. Deterministic checks and offline pilots do not establish live-model
quality, billed savings or a completed production observation window.

