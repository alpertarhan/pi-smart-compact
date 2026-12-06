# Changelog

## [Unreleased]

### Changed

- Memory backends are Mnemopi (local, now the default) and Hindsight
  (remote). A stored `memoryBackend: "local"` now means Mnemopi and is
  reported as a settings issue. Mnemopi needs its optional component and
  Bun; until they are installed, Readiness & details shows the install command.
- Mnemopi recall output goes through the same control-character stripping and
  evidence wrapper as Hindsight recall.

### Removed

- BREAKING CHANGE: the local context graph. Compactions no longer index
  state into it, `smart_recall` and `smart_save_memory` no longer have a
  local backend, and `/smart-compact forget` and the Home row for it are
  gone. Its facts are not migrated, and its files are left in place on disk:
  `~/.pi/agent/.cache/smart-compact/context-graph.sqlite` with its `-wal`
  and `-shm` files. Delete them yourself when you no longer need them. Old
  `local:` refs are refused without changing anything.
- BREAKING CHANGE: the `contextGraphEnabled` setting. Settings files that
  still hold it load normally; the key is ignored. Memory tools now follow the
  selected backend only.

- The provider-eval package script and the release channel in metrics and
  telemetry; old rows that carry a channel still load.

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
  See [message delivery](./docs/message-delivery.md).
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
  renamed. See the [upgrade guide](./docs/guide.md#upgrade-from-9x).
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

## [9.8.0-canary.8] - 2026-09-28

Integration candidate for the maintainer's daily Pi (real-session data
collection on the cold-cache trim and the host cache ledger); not published.
Offline receipts, CI and the release audit are not a live evaluation or a
canary promotion.

### Changed

- The Mnemopi engine (`@oh-my-pi/pi-mnemopi`), its `bun` runtime and the
  image-snapshot renderer (`@resvg/resvg-js`) are no longer installed with
  the extension. They are optional peer dependencies for features that are
  off by default; a plain install used to download about 260 MB for them
  (macOS arm64). When a selected feature lacks its component, Readiness,
  the effective-state report and the failure notices show the exact
  `npm install … --prefix <Pi install root> --legacy-peer-deps` command
  (see README "Optional components"). The release audit now installs the
  components the user's way into a Pi-style npm root and proves they survive
  a Pi update.

### Added

- Automatic cleanup held for a cold prompt cache now waits while Pi's cache
  warming keeps the entry alive, and stops that warming once a refresh no
  longer pays by Pi's $0.05 rule, counted net of the cache write the held
  trim avoids; Home notes the stop. The host cache ledger and
  `replay-eval` count a `cache_warm` refresh as keeping the prefix alive.
- At session start a notice names loaded extensions known to compact or edit
  the same history (pi-openai-toolkit, context-fold, pi-fold,
  pi-context-prune, pi-dcp, pi-toolkit's `context` tool), matched by exact
  command/tool names and whole package path segments, and advises keeping
  only one loaded. Nothing is blocked; unknown extensions are not detected.
- `/smart-compact handoff [-- note]` opens a new Pi session seeded with one
  anchor message assembled from recorded state: the note, the latest branch
  anchor, the continuity ledger (last Continuity compaction, else the saved
  branch state), `pinPaths`, a memory recall through the selected store, and
  pointers back to the parent session. No model call writes it; it is
  scrubbed and capped at 16,000 characters, cutting recall first. Nothing
  opens when there is no anchor, ledger or note.
- Home → History & recovery → **Hand off to a new session**: write a note,
  review the seed (size, sources, full text), then confirm; the selection
  starts on Go back. `/smart-compact handoff dry-run [-- note]` shows the seed
  and opens nothing (TUI preview, a message in other UI modes).
- `smart_context` `status`/`search`/`read` take `scope: "lineage"`: they also
  reach archived output of the sessions this one was handed off or forked
  from, read-only, following `parentSession` up to 3 levels (files up to
  64 MiB; cycles and missing files end the walk). Parent sources carry
  `session` and `depth`; each parent's own archive records authorize and
  verify its outputs. The default `session` scope is unchanged. The handoff
  seed now points at it instead of `/resume`.
- Automatic cleanup (`contextHygieneEnabled`) no longer waits only for
  context pressure. A ready batch commits at a turn boundary under pressure,
  or when the model's catalog prices say it pays back its prompt-cache rewrite
  within 24 requests (`N* = ((w - r) × T) / (r × X)`); otherwise it is held
  and sent with the first request after the cache expired, then committed
  when that turn completes. Trim entries record the cause (`pressure`,
  `break-even`, `cold`, `manual`, `agent`); `smart_context` `status` reports a
  held batch as `deferredTrim`. The rule uses catalog price ratios and token
  estimates, not measured cache behavior.
- `bun run replay-eval --sessions=<dir|file>` replays recorded sessions read-only
  and estimates prompt tokens and catalog-priced cost per request under the
  `none`, `pressure` and `timed-<N>` trim policies (`--break-even`,
  `--rebuild-min`, `--limit`, `--json`), next to the recorded usage. Replay
  estimates only; see `docs/evaluation.md`.
- The compaction result returned to Pi carries the provider-reported usage of
  the applied run (EESV stage calls or the provider-native compaction
  request), priced at each route model's catalog rates, so Pi's session
  totals and cost include the extension's own work. Cached or estimated runs
  contribute nothing rather than a guess.
- A foreign compaction (another extension's, or Pi's built-in one) no longer
  passes silently: a prepared Continuity summary it displaces is recorded as
  `discarded` (`native-apply:foreign`) in the metrics log and a once-per-
  session notice names the winner; Pi's built-in compaction is reported only
  while automatic compaction is on.
- `maxContextTokens` (default `0`, off) makes automatic trigger percentages
  (`minContextPercent`, the background preparation window and the automatic
  admission gate) count against `min(model window, maxContextTokens)`. Model
  requests, summary sizing and hard headroom checks keep the real window.
  Settings › Compaction has a row for it, and Home warns when a model window
  above 400k tokens is uncapped while automatic compaction is on.
- A session-local host prompt-cache ledger records the provider-reported
  input, cache-read and cache-write tokens of Pi's own requests and classifies
  cache rebuilds (uncached ≥ 16,384 tokens and ≥ half the prompt) as following
  a committed Continuity edit (trim/rewind, pivot, compaction), idle expiry of
  the cache lifetime, or foreign. Home › Readiness & details shows the tallies;
  the third foreign rebuild in a session shows one notice. `smart_context` and
  navigation gain an `onContextEdit` hook that fires only once an edit is on
  the branch.
- Trimming also archives old, successful shell (`bash`) output of 4,096+
  characters. The shell call itself stays in context; errored results and
  turns that mix shell with writes or unknown tools stay whole. Rewind still
  keeps shell exchanges.
- Old `smart_context` `read` pages are trimmable like read-only output; the
  marker points at the original source ID so the agent re-reads the source.
  Other `smart_context` results (`status`, `search`, `plan`, `trim`, `rewind`)
  are never trimmed.
- Trim and rewind records store a SHA-256 and length per archived output
  (`archives: [{ id, sha256, chars }]`). `smart_context` `read`/`search`
  refuse text that no longer matches its record, `status` sources show
  `hashed`, and a rewind withholds mismatched outputs from recovery and says
  how many. Records from earlier versions have no hash and read as before.

### Changed

- Home's `Clean up tool output` row shows `held for a cold cache` with the
  estimated savings and pay-back when automatic cleanup is holding a batch;
  selecting it applies the batch at the next completed turn. Settings and
  profile texts for automatic cleanup now name all three commit causes; the
  `handoff` "nothing to hand off" notice says how to record something.
- Trim markers are now a deterministic digest of at most 6 lines and 400
  characters: the retrieval line, the call's subject (read path, first shell
  command line, or search pattern), the first non-empty output line, and up
  to three error/failure/warning lines, each whitespace-normalized and cut to
  100 characters.
- Trimming archives superseded output first: read-only results whose path a
  later call writes, edits or deletes (including literal `bash` targets),
  then results whose path a later plain `read` without `offset`/`limit`
  shows again in full, then the rest, each in session order, within the same
  32-output cap. Their markers add `(superseded: edited later)` or
  `(superseded: read again in full later)` to the
  subject line. Paths match after `path.normalize` only. Eligibility is
  unchanged; `smart_context` `plan` reports `superseded`.

### Fixed

- Sessions with automatic compaction on `background` and `contextHygieneEnabled`
  off trimmed at break-even or on a cold cache since the timing rule landed;
  the background strategy again trims only under pressure, as before.
  Break-even and cold-cache cleanup need `contextHygieneEnabled`. This also
  restored the offline evaluator's `no-compaction` baseline under
  `--background-prep` (it had started trimming, and Pi's idle cache warming
  stopped at every rebuilt boundary).
- A held automatic trim is applied through Pi's `context_with_system` event,
  not `context`: a changed `context` result makes Pi collapse
  mid-conversation system messages into one head, so the cold request and
  the committed transcript would differ. Verified against the checkout's
  `ExtensionRunner.emitContext`.
- The offline task evaluator (`release:audit`) no longer reaches the network
  when `rg` is missing: offline arms set `PI_OFFLINE=1` and fail before the
  first round without ripgrep; CI installs it. The offline guard now names the
  first blocked request and its caller.
- A trim that a cold request already carried was dropped at the end of an
  aborted or failed turn, at a boundary busy with preparation or compaction,
  and after a queued manual change: Pi records the interrupted response with a
  fresh timestamp, so the next request looked warm, went out untrimmed and
  rewrote the prefix the interrupted request had just cached. The carried trim
  now stays in every request until a boundary commits it, a newer context
  rewrite invalidates it, or the session changes. Turning automatic cleanup off
  forgets a held or carried trim.
- The cold-cache check took the prompt-cache lifetime from the last response
  only; a fully cached or interrupted response after a 1-hour write made a
  1-hour prefix look 5 minutes old, so the trim could be applied while the
  entry was still warm. The lifetime now comes from the last response that
  wrote cache, as the host cache ledger keeps it.
- Automatic trims need a reachable `smart_context`, as artifact offload does:
  digests point the model at that tool, so with agent tools off nothing is
  trimmed automatically. `Readiness & details` says so on the
  `Context hygiene` line. Manual cleanup from Home is unaffected.
- A queued context change (manual cleanup, agent checkpoint, rewind or trim)
  that met an aborted or failed turn vanished silently; it now leaves the usual
  "Context operation not applied" note.
- A committed rewind was counted as a `trim` in the host prompt-cache ledger;
  it is now `rewind`.
- Review reports under `docs/findings` stay out of the npm package.
- Settings opened from Home now apply limits, pinned paths, backup
  directory, Hindsight and model rows to the running session at once, as the
  standalone `/smart-compact settings` screen does; they used to be saved
  only.
- Home → Settings → How it runs → **This branch** opens the branch-only
  settings again; Enter on it did nothing.
- The Home header reads `Automatic: prepare in background` for the
  `background` strategy instead of `when idle`.
- When the readiness check fails, Home's `Status & help` row shows
  `unavailable` with the first line of the error instead of `checking`
  forever.
- Mode budget rows (Fast, Balanced, Thorough) update their "N changed" count
  after you edit a budget, and a failed budget or Hindsight reset reports the
  error instead of failing silently.
- `/smart-compact dashboard` outside the TUI says it needs TUI mode and
  points to `/smart-compact metrics` and the HTML dashboard path; it used to
  do nothing.
- `/smart-compact storage` and `/smart-compact metrics` without a UI print
  their report: to stdout in print mode, to stderr in JSON/SDK mode (RPC
  keeps the notice). Both were silent in JSON mode and `metrics` in print
  mode.
- Metrics p95 latency uses the nearest rank; with 20 runs it was the slowest
  run.
- The metrics dashboard pages to the terminal height (at most 24 lines), so
  the position line and key hints stay visible in short terminals.
- `/smart-compact storage` no longer marks the scan incomplete (and every
  owner `unknown`) when a session file holds a line longer than 1 MiB, such
  as a large tool result.
- An unreadable Hindsight receipt ledger is no longer read as "no pending
  saves": resolve refuses to delete and saves are refused, both naming the
  ledger file, which is left untouched for repair.
- Mnemopi readiness reports `ready` when the package and a supported Bun are
  found (worker and database still unverified); the package check no longer
  fails for an installed package.
- A settled or background auto-trigger whose host never reports back releases
  the session after the hook budget plus `autoTriggerTimeoutMs` and reports
  it once, so later triggers can run.
- A staged candidate confirmed for another session is discarded and recorded
  instead of lingering and later surfacing as missing local records.
- Anthropic native compaction reads the top-level usage when the response has
  an empty `iterations` list; it used to record zero tokens.
- Stored native compaction state larger than 1,024 items or 4 MiB is rejected
  instead of being replayed.
- Native compaction metrics classify tool runs like EESV runs and record the
  run's latency and provider-cache hit rate instead of zeros; native dry runs
  and declined native runs now appear in metrics.
- A failed apply (native or EESV) clears only its own staged candidate, and
  the once-per-route native skip notice no longer repeats for every session
  after 500 sessions.
- A resolved or superseded project-memory fact could come back as active in a
  project with more than 2,000 facts: pruning removed the resolved markers
  first, so a later compaction that still saw the old text re-added it. Active
  facts and resolved markers now have separate 2,000-entry limits, each
  trimmed oldest first.
- Resolved saved project memories count toward the resolved-marker limit
  instead of piling up until an explicit forget; active saved memories are
  still never trimmed.
- Deleting project-memory facts no longer scans every graph edge: edge
  targets are indexed, including in existing memory databases.
- The native continuity handoff no longer stops working for a directory after
  a crash while staging: a lock whose process is gone, or which is older than
  one minute, is taken over. Replacing a handoff keeps the previous one until
  the new one is written, and a handoff recorded for another scope is left in
  place instead of being deleted.
- Native compaction now counts against the run's output budget and records
  its real prompt and output tokens in the run budget (it used to spend
  nothing); an exhausted call or output budget fails the native attempt
  without sending a request.
- Native compaction's after-compaction estimate counts the system prompt and
  tool schemas as fixed context, like the smart summary planner, instead of
  shrinking them with the compacted messages; the estimate was optimistic.
- Native compaction now prepares the same scrubbed conversation backup as the
  smart summary (`backupEnabled`), written after Pi confirms the compaction;
  it used to write none.
- Hindsight: a resolve marks only the receipts it checked as deleted, so a
  save that lands during the delete stays open; a completed save or delete
  whose local receipt cannot be updated (e.g. ledger locked) is reported
  (`unknown`, or a warning on delete) instead of failing the tool, and the
  next `smart_recall` reconciles it.
- Hindsight status checks use the operation id the server acknowledged when
  it differs from the one sent; they used to stay `unknown` forever.
- Hindsight: `smart_recall` marks a receipt `failed` (`not_found`) once the
  server has reported its operation missing for 24 hours, so a full receipt
  ledger drains; the ledger-full message names the ledger file and no longer
  claims `smart_recall` alone clears it.
- Hindsight recall evidence turns line breaks and other control characters
  from the server into spaces, so remote text cannot forge `Ref:` or
  provenance lines.

## [9.8.0-canary.7] - 2026-09-27

Local-only integration candidate; not published or installed in daily Pi.
Offline receipts, a real-terminal walkthrough and loopback proofs are not a
live evaluation or a production canary promotion.

### Added

- Session navigation, owned by Pi Continuity: named anchors with summaries,
  read-only search of anchors from earlier sessions, and returning to an
  anchor on a new branch with a required carryover. Home → History & recovery
  → Session navigation, `/smart-compact context`, and the `smart_navigation`
  agent tool (`view`, `recall`, `anchor`, `pivot`). Anchors recorded earlier by
  pi-toolkit's `context` tool stay readable. The Anthropic anchor prompt-cache
  marker and the footer anchor status are included.
- On-demand agent tools: with `toolLoading: "lazy"` (default) the agent sees
  only the `smart_tools` loader (about 400 bytes of tool JSON in a stock Pi
  request) and loads the `navigation`, `history`, `memory` or `compaction`
  group when needed; loaded groups reset at session start, branch change and
  compaction. `eager` shows every permitted tool; `off` shows none while Home
  and the navigation panel keep working. The context-management guide is read
  only on request through `smart_tools` and is never injected into the system
  prompt; Pi does not list it as a skill.
- Settings → Agent tools & navigation: `toolLoading`,
  `contextNavigationEnabled`, `contextRecallEnabled`, `contextPivotEnabled`,
  `contextAnchorCacheEnabled`, `contextAnchorStatusEnabled` and
  `contextGuidanceEnabled`. Existing settings are preserved; turning
  navigation off keeps recorded anchors and the other switches.

### Changed

- Requests the extension makes itself (EESV stages and provider-native
  compaction) go through the requesting session's public model runtime
  instead of pi-ai's standalone completers, so request-time auth and provider
  overrides registered by other extensions apply. Explicit caller API keys and
  headers are no longer sent, so stored OAuth is never bypassed; stage auth is
  an availability preflight only.
- Removed the pi-toolkit cooperation contracts: the
  `pi-toolkit:adapt-provider-request` channel, the `pi-toolkit:context-pivot`
  pause, the `piToolkit.context.thinningEnabled` fixture and the task-eval
  `--toolkit` option (every arm now runs with `toolLoading: "eager"`).
  pi-toolkit's auto-context must not be loaded together with this extension.
  Claude subscription routes need the separate `pi-claude-oauth-adapter`; the
  published `0.2.2` normalizes the request body only for Pi's own turns, so a
  build that normalizes the final payload inside its provider is required for
  parity on nested requests. Such a patch was prepared and verified against
  `0.2.2` in isolation; it is not part of this package.
- Tool guidance for `smart_recall`, `smart_save_memory` and `smart_compact`
  moved from Pi's system-prompt tool metadata into the tool descriptions, so
  loading a group on demand does not rewrite the system prompt.
- The session, context-compat and native-host pilots run without a pi-toolkit
  checkout; the native-host pilot loads the standalone adapter from
  `PSC_CLAUDE_OAUTH_EXTENSION` and classifies its quota preflight as a
  non-model request.
- LICENSE credits the pi-toolkit auto-context origin (MIT, Ersin Tarhan, with
  the pi-provider-kimi-code and pi-better-messages-cache notices).

### Fixed

- A pivot queued by the agent was silently dropped when a threshold
  compaction started in the same idle window; compaction now pauses while a
  pivot is queued or applying.
- Returning to a human-made anchor kept the carryover but dropped the anchor
  and its summary; anchors are now labelled natively so the anchor text stays
  in context.
- Artifact offload never ran in the default on-demand mode because
  `smart_context` was not yet active; offload now runs while the agent can
  reach `smart_context` (active or loadable) and stops with agent tools `off`
  or `smart_context` hidden with `/tools`.
- The "Context OK" notice no longer refers to pi-toolkit.

## [9.8.0-canary.6] - 2026-09-27

Local-only corrected evaluation candidate; not published or installed in daily
Pi. Canary.5 was rejected before paid calls: a synthetic raw `KERN_PROCARGS2`
probe retrieved another host process environment despite native sandbox rules.
Its frozen archives remain unchanged.

### Fixed

- Replace native macOS tool isolation with fresh, networkless Linux containers.
  Mount only the synthetic fixture and owned HOME; keep the image read-only,
  drop capabilities, limit resources, and isolate host/sibling process tables.
  Resolve the prebuilt runtime image to an immutable ID before execution.
- Create each container before starting it, then remove the complete container
  on exit, cancellation or timeout, including detached children. File reads
  remain byte-preserving and bounded; startup probes fail before provider use.
- Preserve evaluator environment/transport restoration even when sandbox
  teardown fails. A local Docker daemon and separately built runtime image
  are evaluation prerequisites, not extension runtime dependencies.

## [9.8.0-canary.5] - 2026-09-27

Local-only evaluation-hardening candidate, retaining the canary.4 UI and
identity changes. Not published or installed in daily Pi. A bounded synthetic
live pilot is not production canary promotion evidence.

### Fixed

- Load only the selected custom provider/model and frozen credential in task
  evaluation; API keys no longer fail an OAuth-only expiry check. Credential
  commands, ambient templates, refresh and mutation are refused.
- Cap main responses explicitly; refuse output reservations that do not fit
  instead of silently shrinking a later response. Count cumulative Anthropic
  stream usage once, retain missing values as unknown, and snapshot per-arm
  request classes, actual usage and latency. JSON mode now emits its report.
- Observe live host tool results and the context actually sent at each probe,
  rather than offline-only counters or pre-compaction branch history. An
  archive lookup question alone no longer counts as delivery of its answer.
- Sandbox live model tools, fixture reads and oracle processes with a clean
  child environment and native macOS filesystem/network restrictions. Startup
  denial checks fail closed; unsupported platforms cannot enter live mode.

## [9.8.0-canary.4] - 2026-09-27

Local-only UI, identity and settings candidate; not published or installed in
daily Pi. Live task comparison and production canary promotion are separate
checks; offline validation alone does not satisfy the promotion gates.

### Changed

- Make Mode the only user-facing compaction selector. Advanced Mode budgets
  retain existing Fast/aggressive, Balanced/balanced and Thorough/light values;
  editing or resetting Mode does not rewrite legacy profiles or budget overrides.
- Run the adversarial gate on every CI pull request and push to main, matching
  the local release checks. Latest-Pi compatibility remains scheduled/manual.

- Adopt **Pi Continuity** as the product identity for context hygiene and session
  continuity. The npm package, repository, commands, tools, settings namespace
  and stored data identifiers remain unchanged; this is not a package migration.
- Replace the compaction-only artwork with a generated PNG continuity mark and
  self-contained SVG banner, retaining the established asset URLs.
- Restructure the README as an entry point, with separate user, configuration,
  architecture and evaluation references. Mark historical experiments as dated
  evidence and distinguish current unpublished behavior from the npm release.

- Simplified Home to five task-oriented choices, with effective context and
  automatic/agent status above the list. Settings, recovery and diagnostics
  remain accessible without competing with the primary compact action.
- Replaced technical setting labels with readable choices while preserving
  defaults, persisted values, branch overrides and experimental confirmation.
  Compact-picker cancellation now returns to Home.
- Compact and review screens show the decision first, with technical details
  under `D`. Capacity refusals explain the next step; provider fallback and
  verification warnings remain visible.

### Fixed

- Normalize legacy profile-only `aggressive` settings to Fast on load, while
  preserving explicit modes, custom budgets and the stored settings file.
- Result/help scrolling and narrow-terminal controls: summaries can be read to
  the end, selected truncated settings are disclosed in full, and compact
  actions remain visible when planner details need paging.
- Review no longer describes unresolved verification gaps as already patched.
  Approval still requires `A`; `Enter` does not apply a candidate.

## [9.8.0-canary.3] - 2026-09-25

Local-only reliability candidate; not published or installed in daily Pi.
Existing frozen candidates and user settings remain unchanged. Offline proof
does not establish live provider reliability or satisfy canary promotion gates.

### Fixed

- Deterministic fallback keeps each constraint’s full 300-character extraction
  bound and omits redundant category labels. The previous 200-character
  decorated preview could contradict its own source, causing repeated
  verification failures regardless of model. The verifier remains unchanged
  and still rejects genuinely contradictory output.
- Run-wide cancellation is no longer treated as a recoverable generation
  failure: it stops subsequent synthesis, verification, staging and apply.
  Timed-out previews cannot report success; host cancellation is recorded
  once as neutral `cancelled`, separately from `timeout`. Manual deadline
  notices no longer promise an automatic native fallback. Latency defaults
  and configured budgets are unchanged.
- Automatic behavior preset explicitly selects the existing `settled` trigger,
  which works with Pi auto-compaction off. Native-hook readiness states its
  host dependency and unknown host setting; threshold labels distinguish a
  replacement gate from actual scheduling. Existing disabled/native-hook
  configurations are not silently changed.

### Changed

- Ship only runtime JavaScript entries (`index`, `rtk`, `mnemopi-worker`) and
  declarations. Evaluation/report commands run source scripts from a checkout;
  installed `dist/*-eval.js` and `dist/telemetry-report.js` CLI paths are removed.
  Runtime context hygiene, continuity, recovery and memory features remain.
- Replace source/build-string and wording-only assertions with pipeline
  cancellation regressions, installed-package checks and real Pi lifecycle
  proof.

## [9.8.0-canary.2] - 2026-09-25

Local-only candidate; not published. Prepared for the fresh canary package
paired with the partner pi-toolkit build. The deterministic release gate
passed locally (four-project typecheck, full test suite, adversarial gate,
benchmarks, build, installed-package audit with package-owned Bun, and Pi
0.87.1/latest compatibility), but offline validation never replaces the
required live production canary evidence.

### Added

- `/smart-compact` Home: a bare TUI invocation opens one keyboard screen with
  Compact now (tokens/percent or the blocking reason), Queue local cleanup,
  Setup & readiness, How it runs, Output, Models, Memory, History, Metrics and
  Advanced settings. Behavior presets (Manual, Agent can compact, Local cleanup
  only, Automatic cleanup + compaction) are derived from the exact persisted
  flags, apply as one atomic settings patch, keep branch overrides visibly
  separate, and leave the unchanged built-in default labeled as the default.
  Output presets mark Visual hybrid as explicit opt-in and Native as
  experimental with a second confirming Enter, showing why a preset cannot
  apply for the current chat model.
- `/smart-compact trim` and the Home cleanup row queue the same zero-LLM trim
  through the one `smart_context` controller: no model call, no forced turn, the
  first next provider request is sent untrimmed, and the edit applies at the
  next natural completed-turn boundary. A pending Toolkit pivot or a newer
  boundary change cancels the queued request with a visible notice.
- `/smart-compact storage`: a strictly read-only inventory of saved tool output
  (totals, per-session in-use / not-referenced-in-scan / unknown status, scan
  coverage, self-managing retention neighbors). There is no `--clean` or
  artifact garbage collection: sessions can live outside Pi's sessions root and
  a running session can write new references at any time, so
  unreferenced-in-scan is never safe-to-delete.
- Model capacity feasibility: model rows and readiness use local estimates of
  planned stage requests from a retention-aware chunk/extraction plan, with
  requested output and 4,096 tokens of SDK headroom reserved — not the whole
  conversation against the stage model’s window. Ineligible rows are disabled; sizes that only exist
  after generation (explorer feedback, assembly, repair) cannot be pre-known;
  every actual dispatch re-estimates and revalidates the built request before
  the provider is contacted. Snapshots refresh after mode/model/privacy
  changes; the UI never refreshes authentication to build them.

### Changed

- The selected memory backend is exclusive. With Hindsight selected, confirmed
  saves and recall use only the user's existing configured server and bank —
  Smart Compact never installs or starts a server — with no local copy or
  fallback (`hindsightLocalFallback` is removed and reported as a stale ignored
  key); failures report themselves instead of quietly using another store.
  Mnemopi and local behave symmetrically, inactive stores are preserved
  untouched, and `scope: "session"` is unsupported on remote backends (skipped,
  nothing else is read). Structured continuity state, backups and artifact
  spill remain session mechanisms independent of the backend choice.
- Mnemopi runtime resolution is package-owned first: the pinned `bun` optional
  dependency (1.4.2), then its platform `@oven/*` package, then a supported
  Bun (>=1.3.14) on PATH. Normal installs ship the optional runtime and engine,
  so no global Bun is required; nothing installs itself at use time and missing
  pieces fail closed before any memory request is submitted.
- RTK companion eligibility is exactly bare `git status`, `cargo test` and
  `bun test`: `bun test` joined after an RTK 0.50.0 paired native/filtered
  runner check showed exit-code and failure/load-error parity plus full recall
  of the filtered output, with the command executed exactly once. `git diff`,
  `tsc` and vitest 5 stay untouched (measured lossy or growing), `npm test` and
  `node --test` have no rule, and commands with arguments or shell composition
  remain passthrough.
- Native compaction and replay are documented honestly about cache effects:
  the request prefix legitimately diverges across a native boundary, while
  checkpoint/rewind trims keep the checkpoint-stable prefix and archive removed
  middle evidence for retrieval.

### Verified

- The release audit now runs the installed, packed Mnemopi worker under stock
  Node with a PATH that offers no Bun — proving the package-owned runtime — and
  adds missing-engine and missing-Bun fail-closed negatives that create no
  store, make no model/network request, and keep the unselected local engine
  from starting.
- Long-session storage durability is pinned with real `SessionManager`
  fixtures: artifacts aged past 20 days (timestamps aged deterministically, not
  a wall-clock soak), retrieval through the public `smart_context` consumer
  after actual reload and fork, fail-closed missing/tampered bytes, and
  per-origin caps without losing earlier evidence.

### Unchanged

- The frozen 9.8.0-canary.0/.1 archives and the daily installation are
  untouched; no publish, tag or commit accompanies this candidate. Exact
  paired-archive hashes are recorded by the release owner at final packaging.

## [9.8.0-canary.1] - 2026-09-25

Local-only polish candidate; not published. Offline validation does not replace
the required live production canary evidence.

### Added

- Stable, backend- and target-bound refs in confirmed memory saves/recall. Resolve requires the ref instead of exact preview text, names the actual store for consent, and does not retarget when settings change. Hindsight refs additionally bind project and document; unrelated remote documents have no actionable ref.
- Explicit derived-only reset versus full local graph deletion, with saved/derived/legacy counts, confirmation, and clear exclusions for other backends, compaction state and backups.
- One read-only effective-state view for preflight (`S`), metrics and dashboard: routes, credential presence versus live verification, backend prerequisites, effective branch policy, pressure gates and runtime preparation.
- Packaged `task-eval` CLI: four paired stock-Pi continuation/memory arms, repeated-compaction probes, independent executable oracles, usage/cache and policy comparisons. Offline scripted transport is the default; the separate opt-in live path has explicit budgets and limitations, not an implied quality result.

### Fixed

- Promotion requires host-confirmed applied runs; cancellations cannot fill the 20-run minimum or manufacture failures. Unknown release channels are not stable evidence. Both cohorts need quality/damage coverage and canary data confidence must reach 85; native runs carry explicit cohort/route metadata.
- Copied cross-project Hindsight refs, missing targets and target-tail substitution are rejected before deletion. Unknown or missing retain status blocks deletion until terminal evidence, preventing delayed retain completion from recreating a deleted fact. Bounded recall refresh includes unknown receipts; lock failures identify the retained lock without removing it automatically.
- Current privacy settings re-scrub stored local facts before resolve confirmation without changing ref identity. Truncated recall previews and backend changes no longer make confirmed memories unresolvable.
- Completed but unused preparation is recorded once with discard reason, timing and cost; graceful session shutdown drains late work and metric writes. Used/discarded reports keep cache categories, reported/estimated usage, subscription billing labels and repair provenance distinct.
- Empty model pickers report missing credentials instead of cancellation; narrow rows preserve stored values, changed-setting markers refresh after edits/resets, and review accepts uppercase/Kitty Apply, Cancel and Quit keys.
- Evaluator `--help` exits without running tasks or creating reports.

### Unchanged

- Hygiene savings floors, cooldowns, pressure thresholds and preparation TTLs are not tuned from synthetic results. Daily installation, automatic-memory policy and live-provider approval remain untouched.

## [9.8.0-canary.0] - 2026-09-25

Local-only candidate; not published. Isolated validation is not the required
20-run production canary evidence.

### Added

- `compactionEngines`: an ordered engine list (default `["eesv"]`). Engines are tried in order; the first success applies. Unavailable engines are skipped with a reason, failures are recorded, and if none succeeds the conversation is unchanged and every outcome is reported. Settings offer four presets.
- Native engine: the current model's own provider compaction, for Anthropic Messages (API key and Claude subscription), OpenAI Codex subscription and OpenAI Responses API key. Works on stock Pi 0.87.1+ as an extension: one nested Pi request is sent once as the provider's compaction request (no retries). The state is stored in the compaction entry's `details.native` and replayed to the same provider and model through `before_provider_request`; it is opaque and not EESV-verified. If replay cannot be applied (it depends on Pi's request format), the model reads the text summary, which for OpenAI routes is only the retained user messages. Cuts keep whole turns; a result that is not smaller is rejected. Opt-in; the default stays `["eesv"]`. Live on stock Pi: Codex subscription (gpt-5.6-luna) validated (compaction accepted, replay after reload accepted and byte-exact; recall of incidental details lossy; re-compaction offline only). Claude subscription is experimental: Anthropic may bill the compaction request as extra usage (real-session attempts were rejected with "400 You're out of extra usage"; cause not isolated). Anthropic and OpenAI API-key routes: offline tests only. For subscription users, "Native, fall back to smart summary" is the safe preset. Known limitation: in sessions smaller than Pi's `compaction.keepRecentTokens`, Pi refuses to apply after the engine has run; Smart Compact reports it and the conversation is unchanged.
- Provider-request adaptation: nested Smart Compact requests to Anthropic Messages (native compaction, native replay and EESV calls) are offered to adapters on the `pi-toolkit:adapt-provider-request` v1 channel, because stock Pi does not run `before_provider_request` for extension-made requests. Claude subscription requests from extensions (native and EESV) require pi-toolkit's Claude OAuth adapter with this contract. A native "extra usage" rejection on a Claude subscription adds a hint to use an API key or put the smart summary engine first.
- Optional Hindsight memory backend (`memoryBackend: "hindsight"`): confirmed `smart_save_memory` saves also go to a configured Hindsight bank, and `smart_recall` adds a strict project-scoped remote section. The confirmation shows the exact server, bank and document; the key is read from a named environment variable. Accepted, completed, failed and unknown outcomes are reported as such, with a configurable local copy. No automatic uploads. See `docs/hindsight-memory.md`.
- Optional Mnemopi backend (`memoryBackend: "mnemopi"`): host-confirmed save/resolve and bounded full-text recall through the real local SQLite engine. A separate Bun worker preserves stock Node Pi support; private per-project databases, stable duplicate identity, checked provenance and cross-process locking prevent accidental cross-project or duplicate writes. Embeddings, model calls, shared default banks and automatic uploads remain off. Settings expose an optional absolute/`~/` data directory.
- Independent `prepareContextPercent` for background preparation, strictly below the existing `minContextPercent` apply gate. Auto/null preserves adaptive lead; the 5,000-token minimum, idle apply lifecycle and all target/yield checks stay in force. TUI validation refuses conflicting edits in both directions.
- Issue history: `/smart-compact metrics` starts with the last 20 problems (age, repeat count).
- Settings TUI: per-row reset with `r`, changed-setting marks, inactive dependent rows with a reason, and a warning line for ignored `settings.json` values.

- Repeatable offline full-AgentSession pilot with real tools, Toolkit cooperation, automatic hygiene, evidence retrieval, context-only rewind, correlated compaction and persistent reopen. Model transport is scripted, so results do not claim autonomous quality or provider-billing savings.
- Opt-in `contextHygieneEnabled`, independent of automatic compaction, and `smart_context plan` for non-mutating batch previews. Automatic trimming batches at least 16,384 saved characters and respects an eight-assistant-turn branch-persisted cooldown; no per-turn prompts.
- Separate, explicitly loaded RTK companion (`pi-smart-compact/rtk`), with CLI delegation, conservative command eligibility, cancellation/session guards and no execution retries. A real RTK 0.50 pilot restricts initial rewriting to bare `git status`/`cargo test`; lossy diffs and counterproductive typecheck filtering are left unchanged.
- Offline native-compaction compatibility probes against real Pi adapters. Pi 0.87.1's adapters do not parse or replay signed Anthropic or opaque OpenAI compaction data themselves, which is why the native engine sends its own compaction request and replays the state from `before_provider_request`.
- Opt-in `autoTriggerStrategy: "background"`: prepare EESV on a completed-turn snapshot before the pressure gate, then reuse it at native/idle compaction boundaries without a manual tool call. Single-task speculation, retry cooldown, TTL, cancellation, projected-content checks, and response-headroom/yield validation bound reuse; new tail messages remain verbatim.
- Regression coverage for non-blocking preparation, late completion, model/config/branch invalidation, and correlated application without a second LLM call.
- `smart_context`: one branch-local checkpoint, deferred context-only rewind with an agent-authored report, bounded trimming of old read-only output, and paged recovery from the original session log. Errors, side-effecting/unknown tools, recent turns, and tool pairs are preserved. Native boundary metadata survives reload without a second transcript store.
- Background mode tries local trimming before speculative EESV when the context tool is active, without repeatedly invalidating work already in flight.
- Opt-in `artifactOffloadEnabled`: persist large successful read-only text outputs before model input, returning a bounded preview and branch-owned reference. Private, integrity-checked, deduplicated files with per-origin quotas; failures keep original output and never claim incomplete recovery.
- `smart_context search` and line-range reads across existing archived outputs, visual excerpts and new artifacts. Literal matching, bounded scans/pages, source labels, explicit missing-file errors and re-scrubbing before retrieval; no additional model calls or database.
- Experimental `visualArchiveEnabled` (default `false`): locally rendered bitmap excerpts beside the verified EESV text summary. Optional Node-compatible resvg plus a licensed bundled font, bounded payload/source selection, branch/model/privacy validation, native-session reload/re-rendering, and text fallback. This preserves extra evidence at an additional image-token cost; the initial Sonnet 5 synthetic pilot found no token advantage over equivalent text excerpts.

### Fixed

- Native compaction rejects incomplete Codex responses and state missing the required Anthropic signature or OpenAI encrypted content instead of staging unusable context.
- Native replay requires Pi's exact summary wrapper; overlapping text in a new user instruction is never replaced. Re-compaction stops before sending a request if the prior native state cannot be replayed.
- Anthropic on-demand compaction removes incompatible `context_management`, including fields supplied by a request adapter. This does not establish the cause of the experimental Claude subscription billing rejection.
- A queued `smart_context` operation cancelled by a Toolkit pivot now produces a visible, model-delivered cancellation message instead of silently disappearing; context remains unchanged.
- Rejected settings edits no longer report warnings for hypothetical states that were never written, or hide the subsequent real invalid-file warning.
- Optional-backend recall labels its local graph section explicitly. Missing Mnemopi dependencies fail before a request is submitted rather than reporting an uncertain write.
- Notices from a run that finishes after a session switch no longer appear in the new session.
- Background-run problems are no longer written to stderr inside the TUI; they are shown at the next event.

- Artifact byte deduplication no longer overwrites distinct source labels. Paged discovery preserves each tool/source/content combination and authorized entry-ID reads while retaining existing content-hash IDs, branch revocation and re-scrubbing.
- Archived native-output discovery uses the shared path extractor, including `filePath`, `filename`, `target_file`, `file_uri` and `absolute_path` aliases.
- Bitmap admission compares equivalent text using the active reader's provider/model calibration, not the summarizer's calibration; checked before and after rendering.
- Staged summaries now revalidate reader identity/limits, current context growth, native reserve/headroom and yield before apply. New compact instructions, model changes and navigation invalidate old candidates; late native-hook work cannot reapply an invalidated plan.
- Early artifact offload leaves file/symbol read deliveries intact, preventing pi-lens from granting read-before-edit coverage for omitted middle content. Other eligible outputs still offload; historical trimming/retrieval is unchanged.
- Cooperate with the updated Toolkit's explicit thinning-off mode and versioned pivot notifications. Pending navigation pauses preparation/compaction/context mutations; matching completion releases it on success/cancel/failure without stale-operation leakage.
- Pre-compaction dedup now requires identical content, not only matching arguments, and preserves changed observations, unknown tools, media and instruction reads. Status-looking user text no longer authorizes deletion.
- Shared instruction/skill-source protection across recoverable trim, rewind, artifacts, visual selection and pre-compaction pruning. Recovery tool outputs are not recursively trimmed; missing trim boundaries fail closed.
- Multi-page rendering now uses a fresh child cancellation signal per page; resvg's native single-use AbortSignal binding previously rejected the second page with `InvalidArg` on Node and Bun. Added a regression test and a bounded, opt-in synthetic live pilot with recorded observations.
- Compaction and preflight now use Pi's native context projection, honoring `context_edit` replacements and omissions. Raw-log recovery restores only truncated, unedited entries rather than overwriting intentionally changed siblings.
- Extraction-cache reuse checks a message-content prefix hash as well as entry IDs. Staged summaries reject changed projected context even when their original branch IDs still exist.

### Changed

- Tools are exposed lazily, decided only at session start and after compaction: `smart_recall`/`smart_save_memory` once the project has memory (or with Hindsight/Mnemopi), `smart_context` when hygiene/offload/background is on or Toolkit's `context` tool is absent. Tool descriptions were shortened; a new session with Toolkit and no project memory now starts with about 267 tokens of Smart Compact tool text instead of about 1.56k. `/tools` choices are respected.
- Problems are visible without debug mode: each one is shown once per session as a one-line "Smart Compact: what happened. Effect. What to do." notice. Provider errors include their scrubbed first line (at most 160 characters). `DEBUG=smart-compact` now only adds stack traces.
- Nothing is added to Pi's footer while healthy. Background preparation no longer shows "preparing/ready", the RTK companion's "inactive" status became a one-time notice, and run progress moved out of the footer. `showStatus` now only shows a note when compaction is manual-only or disabled.
- Without a UI (print, RPC, SDK), warnings and errors go to stderr, and `/smart-compact` with no arguments runs with the configured defaults instead of reporting "Cancelled".
- Settings TUI reorganized by task into seven categories (Compaction, Models & reasoning, Memory, Context hygiene, Privacy & safety, This branch only, Advanced › Limits) with plain labels and descriptions. Setting keys and stored values are unchanged.
- Product focus: context hygiene and session continuity; existing package name and compaction APIs remain stable.
- Bitmap rendering crops blank width without shrinking glyphs. New archives require a validated model cost rule and at least 25% estimated benefit over equivalent text; unsupported/unprofitable cases retain verified text. No new live model calls or billed-savings claim.
- Minimum Pi version is **0.87.1**. Host packages remain external peers; development dependencies pin the minimum version for reproducible checks. Update older Pi installations before using this release.
- Existing `native-hook` default and manual approval behavior are unchanged. Visual evidence is opt-in; filesystem rollback is not included.

## [9.7.1] - 2026-09-23

### Fixed

- Verification gate no longer fail-closes on re-compacted sessions (#72): deterministic extraction no longer mines this extension's own error prose, `[x]` completion records, or compaction status lines as live constraints.
- Constraints released mid-session are retired instead of contradicting factually correct summaries. Explicit reversals are kept as critical context, and both verification gates honor them; standing rules still require a rich reversal.
- Added regression coverage for issue #72 poison classes, constraint retirement, gate behavior, and continuity-state persistence.

### Release notes

- Stable release approved with an explicit canary-evidence exception. The required 20 applied canary runs have not been collected; deterministic checks are not evidence of a completed live canary.

## [9.6.2] - 2026-09-05

### Fixed

- Verification preserves short negation, accepts faithfully copied multi-clause instructions without hiding additional contradictions, and stops treating grounded filenames such as `published.md` as release claims.
- Post-state verification uses the same path-evidence budget as synthesis, preventing Fast summaries from growing through false repair loops.
- Zero-valued call/input overrides resolve to preset budgets; native automatic runs keep the four-call ceiling through mode refinement.
- Planning and recovery preserve Pi-visible custom, branch-summary, and compaction-summary entries with their original IDs. Anchor boundaries use IDs rather than message-only offsets.
- Text serialization no longer silently truncates tool results at 2,000 characters, including deferred pre-prune backups. Redaction and context-exclusion boundaries remain intact.

### Changed

- Threshold skips explain the actual model window, configured threshold, and manual early-compaction path. Agent-tool responses explicitly distinguish five-minute staging from application.
- Provider failures have content-free categories, actionable warnings, and per-route failure counts even when deterministic fallback succeeds. Deterministic final assembly is labeled heuristic, not EESV generation.
- Error UI avoids raw response bodies and explains when a Pi restart with `DEBUG=smart-compact` is useful. Output-cap watchdogs no longer count as timeouts, and cyclic error causes cannot break classification.
- Preflight displays the actual calibrated post-summary reserve instead of a separate 25% estimate.

### Tests

- Added regression coverage for these verifier, budget, host-context, backup, diagnostic, and UI contracts, plus 20MB tool-history pruning, extraction, and lossless-text benchmark fixtures.

### Release notes

- Stable release approved by the maintainer with an explicit canary-evidence exception: the required 20 applied canary runs have not been collected. Deterministic checks are not evidence of a completed live canary.
- No configuration migration or automatic provider-route change. Live provider failure diagnosis remains open; the new categories make subsequent failures diagnosable. Fast still rejects summaries that cannot safely meet the target budget.

## [9.6.1] - 2026-09-04

### Changed

- The package now declares its emitted artifact as ESM, and release audit pins that metadata in both source and packed manifests.
- Internal `light` / `full` tiers are documented as admission/pressure labels; Fast, Balanced, and Thorough remain the controls that change synthesis strategy.
- The Pi compatibility workspace now declares `@earendil-works/pi-server`, and Bun declarations are updated to 1.4.0.

### Fixed

- Empty, truncated, partial, duplicate, or otherwise malformed batch-summary responses are rejected before cache insertion, so deterministic fallback is visible in telemetry and a retry can reach the provider.
- Pi 0.85 `session_compact_failed` events now clear correlated extension candidates, progress UI, and deferred backup state while recording exactly one error/cancellation outcome.
- Result overlays support Pi 0.85's split scrollbar track/thumb styling while retaining the Pi 0.84 API fallback.
- Runtime pipeline transitions now reject a skipped stage even when a fresh object carries no earlier stage marker.

### Performance

- File-reference extraction uses a semantics-preserving linear scanner instead of a regex with quadratic backtracking on long dotless tokens.
- Summary verification uses bounded path-suffix and ownership indexes, removing repeated reference × path normalization without unbounded suffix allocation.

## [9.6.0] - 2026-08-31

### Added

- `/smart-compact settings` is now the unified settings surface for every Smart Compact option. Branch-scoped controls remain separate from global defaults; categorized submenus add model selection plus validated numeric, path, pin, and profile-budget editors.
- Global settings updates preserve unrelated host configuration and use locked atomic writes. Runtime-owned tool, trigger, footer, and project-memory visibility settings apply immediately; other changes apply to the next operation.

### Changed

- Branch policy entries now persist sparse overrides with per-field reset-to-global behavior while retaining compatibility with earlier policy records.
- Project-memory tools leave the active tool list when the context graph is disabled and restore only tools hidden by that setting when re-enabled, keeping manual `/tools` choices intact.

### Fixed

- Settings loading safely handles invalid roots, isolates cached nested values, merges partial profile overrides with built-ins, and shares numeric limits with the TUI to prevent validation drift.
- Settings locks are owner-token-safe, never steal from a live slow writer, and clean partial initialization artifacts without deleting a successor's lock.
- Release audit resolves local peer dependencies through in-workspace symlinks, so `release:check` works under Bun 1.4.0's stricter `file:` path safety; toolchain pin moved 1.3.14 → 1.4.0 (#52).

## [9.5.0] - 2026-08-26

### Added

- `showStatus` supplies a permanent global default for the footer policy status line, with a matching "Footer status" control in `/smart-compact settings`. Disabling it clears the `smart-compact: ...` footer entry (e.g. "manual only") while the policy itself stays fully active; session branches keep restoring their own footer visibility. The default remains on, so existing setups see no change until they opt in.

## [9.4.0] - 2026-08-20

### Added

- `/smart-compact settings` provides branch-scoped TUI controls for agent access and automatic compaction. Agent access defaults to `inherit`, respecting Pi's host tool selection; explicit enable/disable remains available. Hiding agent access removes the `smart_compact` schema and prompt guidance while preserving the manual command, and disabling both controls creates a manual-only session. `agentToolAccess` supplies the permanent global default.

### Fixed

- Context-graph indexing now resolves an awaitable transaction result. Permanent SQLite open/write failures settle once, cannot enter a zero-delay retry storm, and appear as partial persistence in telemetry.
- Session policy writes roll back runtime tool/status changes when the host cannot append branch state. Tool pipeline and durable-memory failures now throw so Pi records an error result instead of a successful text result.
- Compaction file evidence uses locale-independent code-point ordering for reproducible prompts across hosts.

## [9.3.1] - 2026-08-15

### Fixed

- **Windows / GUI launches resolve `~/.pi/agent` correctly.** `home()` fell back to `"/tmp"` whenever `HOME` was unset — which is every Windows launch (Windows uses `USERPROFILE`, not `HOME`) and GUI launches that strip the environment. Settings, caches, run-locks, and backups were silently routed to `C:\tmp\.pi\agent`, so `settings.json` configuration (mode, models, thresholds, everything under `smartCompact`) was invisible to the extension. The fallback is now `os.homedir()`, matching how the pi host itself resolves its agent directory. The duplicated pattern in the session-log reader was unified onto the same helper (also fixing its path cache key).

## [9.3.0] - 2026-08-15

### Added

- Release gate now verifies host compatibility (`compat:pi latest`) as part of `release:check`, so upstream format changes surface before shipping instead of failing silently in the field.
- Backup transparency: when a conversation backup is written with redactions, a notice lists what was redacted (kind and count) so users know a restore will lack that data.
- Coarse Turkish suffix stemming in the semantic verifier: inflected restatements (`tabloları` → `tablolar`) now count as constraint/decision evidence, ending per-compaction duplicate re-injection of Turkish constraints. The stem guard protects short English words from two-letter suffixes.

### Fixed

- **Zombie open loops**: a bugfix loop is now retired when its source error later appears in `resolvedErrors` (prefix-safe match over normalized truncated summaries, minimum-length guarded). Previously a resolved error's loop contradicted every subsequent summary ("no unresolved errors" + stale loop) until manually overridden, permanently consuming the bounded loop budget.
- **Goal breadcrumb accumulation**: `Previous goal:` lines are transient — at most the latest goal shift survives a compaction cycle, instead of accumulating up to 20 stale lines that starved real critical context under the 20-item budget.
- **Secret redaction false positives** no longer corrupt ground truth or backups: key-based redaction requires string values of at least 8 characters (numbers, booleans and nested objects are configuration shapes such as map pins or parser options); the `pin` key no longer counts as secret-bearing; the credential pattern spares dotted environment references (`token: process.env.API_KEY`); payment-card detection requires Luhn validity so epoch timestamps and long numeric IDs survive PII scrubbing. Rejected candidates are no longer counted as redactions.
- Unreachable retry-loop extraction branch removed: every unresolved error already produced a bugfix loop, so the former "retry" branch could never add anything.
- Follow-up and blocked-loop deduplication now requires content kinship in addition to message proximity, so a genuine new task phrased within five messages of an error loop is no longer silently dropped.
- Completion scanning sees past ack-only user nudges ("devam et", "ok", "go ahead"), retiring loops whose completion lands one user turn later.
- Topic segmentation ignores generic basenames (`index.ts` and friends) as file-shift signals, preventing monorepo churn from shredding the conversation into micro-segments.
- Provider watchdog scales by the provider's timeout profile (`getProviderCaps().timeoutMultiplier`): slow providers are no longer cut at the raw 15–90s window and silently degraded to deterministic fallback summaries. Explicitly configured watchdog values are never scaled.
- Flaky lifecycle e2e timeout raised 5s → 20s (actual runtime ~6.5s on slower agents).

### Changed

- Repo-wide formatter pass (arrow parameter parentheses, multiline signature expansion, trailing comma normalization) with verified zero semantic changes.
- Internal hygiene: `summaryPathLine`/`renderBatchMessage` are module-private again, dead damage-window constants removed.

## [9.2.1] - 2026-08-11

### Fixed

- Retained tails now summarize complete historical tool exchanges whose names are not portable across providers, preventing dotted wrapper or MCP names from making the first post-compaction turn fail provider validation.

## [9.2.0] - 2026-08-11

### Added

- `autoTriggerStrategy: "settled"` can proactively request Pi's normal compact flow after an idle high-pressure agent run. The opt-in handler is session-scoped, queue-aware, deduplicated, and cooled down; it never runs EESV or mutates pending/commit state outside the correlated host lifecycle.

### Fixed

- Settled-triggered compaction reuses tool-staged summaries or runs the existing `session_before_compact` pipeline exactly once, preserving host cancellation, branch provenance, bounded auto budgets, native fallback, and apply-confirmed persistence.
- Verification failures now record the rejecting `post-synthesis` or `post-state` gate and every typed content-free gap kind, including missing read/deleted files. Invalid and prototype-inherited values are rejected; summary evidence remains absent from telemetry.

## [9.1.0] - 2026-08-11

### Fixed

- Provider-bound messages are recursively redacted before host serialization, secret-bearing object keys redact non-string primitive values, and exploration tool results are redacted and hard-capped before re-entering model context.
- Native apply now requires matching project/session branch ancestry, automatic hooks forward host cancellation into the shared abort path, stale run-lock leases are reclaimed atomically, and retained state snapshots are capped.
- Incremental extraction preserves bounded evidence and exact cache payloads; shell mutation tracking covers explicit literal targets without treating arbitrary command text as paths.
- Canonical summary parsing ignores headings inside fenced code, verifier patches reject truncation and unclosed fences, file-operation provenance is indexed once, and exact done-file checks no longer accept path collisions.
- Stable normalized goal identities prevent paraphrase-only goal shifts, and task-specific completion evidence can close completed follow-up loops without generic acknowledgements doing so.
- Zero/invalid context-window metadata follows one safe percentage policy, metrics tail reads honor the actual byte count, and nested `provider/model` identifiers are accepted by command and tool routing.

### Performance

- Window planning and extraction reuse token, tool-call, and referenced-file indexes; exact pruned extraction cache hits bypass recomputation.
- Batch synthesis uses a bounded worker pool, session-log path discovery is cached, metrics appends yield off the event loop, state ancestry lookup is filename-indexed, and pending-slot newest lookup is constant-time.
- Context-graph FTS rowids match their content rows, queued same-branch updates refresh in place, SQLite transactions share fail-closed rollback semantics, and one connection is reused per drain.

## [9.0.0] - 2026-08-09

### Changed

- Major hardening release: verified host-correlated apply, strict command/tool inputs, bounded automatic compaction, model-aware output ceilings, branch-scoped continuity, and fail-closed yield and evidence contracts are now enforced end to end.

### Fixed

- Command and tool inputs now share one strict parser. Control tokens are consumed only from the left edge, `--note`/`--` preserve literal notes, file paths are not mistaken for model IDs, and invalid modes or budgets fail explicitly.
- Verified state is stored as immutable project/session/branch-head snapshots; sibling branches no longer overwrite continuity, loop overrides re-index the updated graph, and synthesis cache keys include every output-affecting run budget.
- Deleted-file evidence now survives chunk synthesis, fallback assembly, verification, and repair. Modified/deleted paths count only in their canonical sections; unrelated parallel tool calls and substantive assistant constraints are no longer pruned.
- Every provider transport has an aborting hard deadline, stale filesystem locks are reclaimed asynchronously, backup listing reads bounded headers, and session-log recovery scans large active logs incrementally without a 50 MiB correctness cutoff.
- Result and approval UI expose generation fallbacks, source-versus-repaired coverage, remaining-gap counts, and the actual summary preview. Project fingerprints count distinct sessions instead of compaction runs.
- Verification now grounds high-risk completion claims only against successful tool results or deterministic resolved-error/file evidence, removes unsupported assistant-only claims, and builds the quality floor only from deterministic extraction, continuity, and explicit steering.
- Session-log recovery preserves exact entry/message identity; synthesis cache keys include recovered content and every provider route; full cache values are cloned without sharing nested mutable state.
- Boundary indexes are integer-canonicalized, exploration arguments reject empty broad matches, extraction evidence is bounded with visible overflow counts, and delayed tool results remain paired under the chunk ceiling.
- Missing provider usage is conservatively estimated for budgets and telemetry. Budget-driven synthesis fallbacks are recorded explicitly rather than appearing as provider-free success.
- Scrubbed backups are prepared without I/O and written only after correlated native apply. Partial persistence is reported separately, stale state/temp artifacts are removed, and stage transitions now enforce runtime order and required fields.
- Manual verified-summary review is enabled by default and excluded from the pipeline deadline; the preview wraps long evidence lines and dashboards hide unavailable quality scores.
- Cross-process JSONL retention now holds the append/trim lock for the complete transaction, overflow planning accounts for host-only fixed context, and long command failures preserve a bounded error window from the middle of pruned tool output.
- Single-batch synthesis fallbacks are visible and never cached as clean output; verification refreshes the run-wide LLM-call total; transient tool-probe failures no longer poison capability caches; profile overrides enforce integer and cross-field bounds.
- Verified-summary review is one scrollable Apply/Cancel screen, unavailable preflight choices explain why Enter is blocked, exact backup payloads materialize only after native apply, and restore forks from the recorded branch leaf or opens an isolated session for legacy backups.
- Unresolved host sessions stop before pipeline work, branch ancestry snapshots are bounded while retaining compaction state heads, Git-root caching is bounded and expiring, and context-graph directories are normalized to owner-only permissions.
- Window planning now translates provider output caps through the calibrated local estimator and budgets bounded deterministic repair/state additions, preventing late target rejection after a high-saving run.
- Secret scrubbing recognizes provider-specific Google/Stripe/GitLab/npm credentials, AWS secret assignments, credential-bearing object keys, and passwords in connection URIs.
- Incremental extraction caches retain failed-operation signatures, so only the same later operation can resolve a cached error; recent resolved errors remain visible in the continuation summary.
- Automatic compaction shows live phase progress and is bounded to 60 seconds and four LLM calls before native recovery. Context-graph queue saturation now rejects and reports the newest update instead of silently evicting accepted state.
- CI actions are pinned to immutable commits, the redundant adversarial rerun was removed from CI, and restore tests delete their temporary HOME directories.
- Every tracked provider request is clamped to the model's advertised output limit before budget reservation and dispatch. The release check now includes p95 hot-path regression limits and a host-correlated end-to-end auto-compaction/apply lifecycle test.

## [8.0.8] - 2026-08-09

### Fixed

- Modified-file verification now accepts exact normalized paths from canonical `Files Modified` entries before collision-safe suffix matching. Root files that share a basename with nested files, plus top-level generic or short filenames, can be deterministically repaired without weakening the zero-gap verification gate.

## [8.0.7] - 2026-08-08

### Fixed

- Window planning now reserves 25% of the LLM summary allowance for deterministic verification, delta, open-loop, and continuity sections added after synthesis. The reported `29,355t` versus `28,008t` near-target failure now plans a smaller retained tail and lands below the original hard target; the exact post-summary target gate and 10% minimum-saving floor remain fail-closed.
- Auto risk refinement changes analysis depth without mutating the already-planned profile/output allowance, preventing a late Fast/Balanced/Thorough profile switch from invalidating the target contract. Manual preflight now scans and tokenizes the active branch once for all three mode previews.
- Continuity now uses the latest substantive user request, parses host-compacted `Goal` sections, ignores acknowledgement-only turns, and treats free-form goal changes as non-destructive breadcrumbs. Prior errors, loops, next actions, and critical context remain active until positive resolution evidence or an explicit override; LLM goal paraphrases cannot silently resolve them.
- Known transient provider/invocation diagnostics no longer become durable blockers, while project test failures that mention HTTP 429 remain real errors. Initial and merged open-loop state is capped with active, high-priority work ahead of resolved history.
- File status follows newer successful access/mutation/delete evidence. Existing paths are removed from legacy `deletedFiles` state before persistence, eliminating the three false deletions observed in the v8.0.6 production run.
- Context-graph facts now use branch-head occurrences and lineage-scoped resolution, preventing equivalent sibling-branch facts from overwriting or closing each other. Schema v1 preserves manual memories while resetting older derived compaction nodes once.
- Release audit accepts both legacy-array and npm 12 object-shaped `npm pack --json` output, and the unsupported source-only Git install instruction was removed.
- Result and approval UX now labels `100/100` as post-repair verification coverage, shows the raw source score, and explicitly identifies deterministic safety-fallback runs instead of presenting repaired coverage as raw synthesis quality.
- Verification now rejects polarity changes symmetrically, and bounded absence never resolves continuity facts.
- Backups contain the complete selected pre-prune conversation after scrubbing; private artifact directories/files enforce `0700`/`0600`.
- Project memory fails closed when cwd is exactly HOME or the filesystem root, displays the complete scrubbed value for host confirmation, and caps active manual facts at 500 per project.
- Continuity and context-graph resolution use full visible branch ancestry; focus participates in synthesis cache identity, and project fingerprints use bounded locked updates.
- Canary reports total/applied runs and requires non-dry applied telemetry; deterministic green checks never imply `PROMOTE`.
- Auto timeout remains a cancellation deadline that waits for safe pipeline unwind, and yield failures use the canonical `yield` telemetry kind.

## [8.0.6] - 2026-08-07

### Changed

- Replaced the dense flat `/smart-compact` preflight with a bordered decision card: context pressure, prominent `[M] Change` summary-model route, and side-by-side after-size/saving estimates for exactly Fast, Balanced, and Thorough. The selected plan keeps only outcome, retention, and hard safety guarantees visible; `D` reveals estimator, target, boundary, and route internals.
- Consolidated execution into three monotonic policies: Fast is the quickest/most compact 10K-tail policy, Balanced is the 20K-tail default, and Thorough is the 30K-tail high-fidelity policy with Explore and optional LLM repair. Legacy `aggressive` inputs map to Fast with a deprecation warning rather than appearing as a fourth mode.
- Manual runs now show a two-line semantic live brief: the colored Extract → Explore → Synthesize → Verify → Apply chain plus meaningful actions such as topic mapping, batch compression, continuity assembly, deterministic repair, and correlated Apply. Before Apply it explicitly states that the conversation is unchanged.
- Replaced routine phase toasts and per-batch provider/watchdog warnings with the live brief and content-free aggregated fallback status. Expected single-pass, Explore, batch, and assembly fallbacks no longer print raw provider messages or request IDs; auto-trigger verification failures emit one concise safe-fallback notice instead of evidence-bearing stderr lines. Full diagnostics remain opt-in through `DEBUG=smart-compact`.
- Fixed deterministic verification of Markdown-prefixed multiline errors (`> npm…`, list/heading prefixes): verification now canonicalizes the source snippet with the same safe one-line transform used by fallback rendering. The captured 259,782-token session replay now plans ~26,267 tokens after, repairs the remaining fabricated-file finding, and reaches 100/100 with 0 gaps even when every synthesis batch uses deterministic fallback.

## [8.0.5] - 2026-08-07

### Fixed

- Verify/continuity rejection no longer emits evidence-bearing findings and then repeats the exception with a full JavaScript stack in the manual UI. Verification and yield failures now render one bounded, content-free line with score/count/kinds or target estimates; full stacks are emitted only when `DEBUG=smart-compact` is explicitly enabled.
- Unknown provider/native-apply errors collapse multiline text and cap the visible message, preventing the `EESV Verify: Checking` phase from being followed by pages of diagnostic output. Conversation-unchanged guidance remains explicit.

## [8.0.4] - 2026-08-07

### Added

- Manual `/smart-compact` now opens one keyboard-first preflight screen driven by the same calibrated planner used for execution. It shows estimated before/after window pressure, projected net savings, live-tail and summary budgets, soft boundaries that will be summarized, hard safeguards, and an explainable mode recommendation. `D` progressively reveals estimator and boundary details; `M` changes the summary route and recalculates the plan.
- Semantic progress feedback reports Extract, optional Explore, Synthesize, Verify, and Apply without per-batch toast noise. Final feedback compares the plan with the applied estimate and appears only after Pi confirms the matching `session_compact` run ID.
- Privacy-safe metrics/details now distinguish projected and applied estimates, yield, retention target, summary budget, relaxed soft-boundary kinds, and hard-boundary adjustment. Post-summary yield rejection has its own content-free failure kind.

### Changed

- Context reduction is now the binding success contract. Recent user turns, pi-toolkit checkpoints, and topical grouping are soft fidelity preferences retained only when they fit the mode budget; complete tool-call/result pairs and zero-gap verification remain hard.
- Every plan must project at least 10% net savings before any LLM call. After synthesis and continuity repair, the measured summary must still meet the planned target and 10% floor or the run fails closed before staging/apply.
- `requireApproval: false` no longer shows a redundant second result modal after the user approves the preflight. `requireApproval: true` retains the final verified-summary Apply/Cancel review.

### Fixed

- A long pair of user turns can no longer override an explicit manual tail target and turn a high-yield plan into a misleading low-yield success. The captured 174,797-token production replay now plans 144,588 tokens for compaction and about 30,209 for the live tail instead of retaining 167,352 tokens and saving only 5,764.
- The configured summary route, not the active context model, is the default hidden-behind-Advanced model in manual preflight. Preview and execution share the same config snapshot, adaptive profile, calibration, and active branch.
- Mode descriptions, narrow-terminal wrapping, active-versus-summary labels, and success timing now match actual behavior; `Applied` is never reported from an unconfirmed native callback.

## [8.0.3] - 2026-08-07

### Fixed

- Explicit manual `/smart-compact` now uses the absolute adaptive safety tail instead of a context-window percentage target. A 219K-token session on a 1M-token model therefore compacts in `thorough`, `balanced`, or `fast` mode instead of silently doing nothing unless `aggressive` happens to cross the estimator-dependent boundary.
- Overflow recovery no longer delegates an already-oversized context to native's one-shot summarizer. When reported usage exceeds the active model window (for example 372K tokens after switching to a 272K model), EESV maps measured usage across active messages, summarizes through soft recent-turn/checkpoint protections, and still preserves complete tool-call/result pairs.
- Low-yield, below-threshold, repeated, too-small, unsafe-boundary, and concurrent manual attempts now warn rather than disappearing silently; protected recent user turns, tool-call/result integrity, and fail-closed verification remain mandatory.
- Phase 4 deterministic repair now converges through bounded passes and passes only patchable findings. Any zero-gap deterministic fallback replaces unverifiable model output; rejection occurs only when that fallback also cannot verify.
- Fallback, repair, continuity-ledger, open-loop, delta, and failed-chunk rendering flatten extracted multiline evidence before inserting it into Markdown, preventing diagnostic text from creating forged sections.
- Semantic contradiction detection now requires concept overlap and ignores shared numeric identifiers, preventing unrelated constraints with anchors such as `release`, `build`, or `2026` from contradicting each other.
- Long explicit decisions retain their full bounded semantic evidence during repair, and successful shell output that merely contains source-code error words is no longer cataloged as an unresolved command failure.
- `thorough` mode may use its configured LLM repair for any remaining finding, including a high-score single gap; the repair prompt can remove fabrications and correct polarity instead of only appending text.
- Verification failures now emit a dedicated privacy-safe telemetry kind with score/count/gap kinds, rather than being collapsed into `internal` without diagnostics.
- Context graph storage now uses `bun:sqlite` only under Bun and a `node:sqlite` `DatabaseSync` adapter under Pi's Node runtime. The packed-artifact audit executes a real save/recall transaction under Node so this runtime mismatch cannot recur.

## [8.0.2] - 2026-08-07

### Fixed

- Done/error contradiction detection now associates an unresolved error with a completed file only when the error's first line directly identifies that file. Later grep/context output mentioning the filename no longer creates a false contradiction.
- Legacy source-search output persisted as unresolved errors/open loops by older RCs is filtered on load and before persistence.

## [8.0.1] - 2026-08-07

### Fixed

- Legacy rc.2 continuity state now drops diagnostic `npm error`/`npm notice` text that had been persisted as a user prohibition, both when loaded and before future persistence.
- Remote registry URLs such as `https://registry.npmjs.org/` are no longer interpreted as local file references.
- File paths present inside trusted error/constraint/decision/goal continuity evidence are grounded during verification, so deterministically preserved legacy errors cannot create fabricated-file gaps.

## [8.0.0] - 2026-08-07

### Added

- Stable v8 release of the EESV compaction pipeline, scoped continuity and context graph, host-approved project memory, explicit provider routing, telemetry cohorts, damage correlation, and local release dashboards.

### Changed

- Promotes the fully validated `8.0.0-rc.4` tree without runtime changes. The maintainer explicitly accepted promotion while the advisory telemetry report remained `HOLD` for missing rc.4 cohort evidence; post-release defects follow the normal rollback/patch process.

## [8.0.0-rc.4] - 2026-08-07

### Fixed

- Verification now fails closed: a summary with any unresolved verification gap or a score below the verified threshold cannot be staged or applied. Manual runs leave the conversation unchanged; automatic runs fall through to Pi's native compactor.
- Multiline recap constraints are mined per bullet/line and diagnostic `npm error`/`rg`/`grep` output is excluded, preventing command failures from becoming contradictory release constraints.
- Unresolved-error coverage now compares normalized whitespace, so wrapped terminal evidence is recognized instead of repeatedly patched and re-reported.

## [8.0.0-rc.3] - 2026-08-07

### Fixed

- Token savings now compare the normalized prefix actually replaced with its replacement summary instead of subtracting a differently scaled raw tail from Pi's measured context. Real tool-heavy sessions no longer report false `0%` savings, and one run's estimator stays stable while shared calibration learns for later runs.
- Verification grounds file references already present in compacted prose/tool evidence, deduplicates repeated fabricated-file findings, and ignores successful or expected-exit `rg`/`grep` output instead of persisting it as an unresolved error.

## [8.0.0-rc.2] - 2026-08-06

### Fixed

- Durable state, fingerprint, context graph, and success telemetry now commit only after a run-id-correlated native `session_compact`; cancellation, failure, shutdown, and stale generations leave no false success state.
- Semantic verification detects negated/conditional goal, decision, and constraint inversions, inconsistent blocker placeholders, unresolved-error omissions, and fabricated files; deterministic quality-floor replacement is coverage-aware.
- Canary promotion now requires ≥85 absolute quality, ≥95% success, and ≥70% run-correlated damage-observation coverage in stable and canary cohorts; Data Confidence and Quality Health remain separate.
- Provider accounting includes uncached input plus cache reads/writes and reserves concurrent/failed-stream output; cross-process 0600 leases enforce the global run limit.
- Smart Memory requires real interactive host confirmation, treats recall as untrusted evidence, preserves/deduplicates project-scoped manual facts, and bounds structural graph nodes.
- Zero-call planning rejects token-dense/tool-heavy windows; synthesis caches include every behavior-affecting route/profile/thinking limit; unused route auth resolves lazily; retention protects the two newest user turns.
- Provider evaluation uses only explicitly stage-local pre-repair synthesis quality instead of copying one final verifier score into every route.
- Native continuity survives reload/process gaps in a bounded, locked project/session/branch-scoped handoff; apply-confirmed context-graph indexing is deferred and coalesced off the host compaction hook.
- Backup retention/restoration ignores foreign files in custom directories, filesystem locks fail closed, and atomic-write documentation no longer claims unimplemented fsync durability.
- Production runs share only bounded provider capability/token-calibration knowledge; transient probe failures cannot poison the capability cache. Removed the unused automatic LLM retry wrapper.

## [8.0.0-rc.1] - 2026-08-06

### Added

- **Adaptive modes** — `/smart-compact` and the tool now support `auto`, `balanced`, `aggressive`, `fast`, and `thorough` execution policies with finite call and prompt-token ceilings plus observed output-token stop thresholds. Legacy `light` remains a `thorough` alias.
- **Continuity Ledger** — previous verified summaries and bounded structured state now carry goals, decisions, constraints, unresolved errors, and open loops forward until explicit resolution.
- **Aggregate prompt budget** — every LLM request reserves estimated input centrally and reconciles against provider usage; `--max-input-tokens` / `max_input_tokens` can override the mode ceiling.
- **Codex hybrid output limiter** — custom Codex endpoints receive `max_output_tokens`; ChatGPT subscription Codex uses a configurable per-call stream watchdog and visible-output ceiling because its endpoint rejects all server-side output-cap fields.
- **Smart Recall context graph** — consumed verified state is indexed into a project-isolated, 2,000-node SQLite FTS5 graph with file-reference edges, weighted same-session/branch retrieval, active fact resolution, and bounded `smart_recall` results.
- **Explicit project memory** — `smart_save_memory` stores deduplicated, user-confirmed durable facts after configured secret/PII scrubbing; `contextGraphEnabled` disables indexing and both memory tools.
- **Stage-aware provider routing** — Explore, Synthesis, and Verify can use independent explicitly configured models; all default to the selected model and mode changes never reroute providers.
- **Provider evaluation harness** — schema-v2 per-stage telemetry feeds an advisory context-pressure × tool-density matrix, plus an explicit paid-API scenario probe; neither path edits routing automatically.
- **Privacy-safe canary telemetry** — aggregate-only exports omit conversation/session/project data, failures use a stable content-free taxonomy, and explicit stable/canary tags drive Hold/Rollback/Promote gates for quality, failures, latency, tokens, fallback, and damage.
- **Dashboard trust UX** — TUI/text/HTML surfaces now show an auditable Data Confidence score (≥85 target), quality bands and repair gain, stage/provider/model evidence with quality coverage, stable-vs-canary deltas, rollback triggers, and failure taxonomy.
- **Session-aware run control** — same-session runs serialize, different sessions share a bounded global concurrency of two, pending state is TTL/LRU bounded, and synthesis caches key by session/branch/model/mode.
- **Native continuity bridge** — after Pi native compaction, scoped continuity is delivered exactly once at the next agent start instead of being lost or repeatedly injected.

### Fixed

- **Runaway token consumption** — compaction windows now use Pi's active, compaction-aware entries instead of re-summarizing append-only session history. Retained tokens are re-counted after anchor/tool-call boundary expansion; non-viable automatic windows fall back to native compaction before any LLM call.
- **Repeated staged runs** — a same-session pending summary is reused rather than regenerated.
- **Unbounded LLM amplification** — safe defaults now use at most 8 calls, 3 exploration rounds, minimal per-phase reasoning, no automatic whole-request retries, explicit exploration output caps, and prompt caching for the growing exploration loop.
- **Calibration skew** — request calibration includes system/tools and cached prompt tokens instead of calibrating message text against incomplete usage.
- **Oversized synthesis chunks** — `maxChunkTokens` is now enforced by splitting large semantic segments; batch output budgets match the requested 2–4 sentence summaries instead of allocating 1,500 tokens per chunk.
- **Cross-generation context loss** — absent prior facts are no longer interpreted as deleted; cumulative state is conservatively merged and bounded.
- **Cross-session/branch contamination** — continuity state now carries project/session/branch ancestry scope with Branch > Session > Project precedence; legacy project-wide state is not injected into unrelated work.
- **Post-compaction false positives** — one normal file re-read or topic mention no longer counts as damage; repeated re-reads and explicit correction language remain actionable signals.

### Changed

- High-confidence Fast/Aggressive runs can use zero-call deterministic synthesis; the verifier replaces lower-scoring model output with a deterministic quality floor, and Auto planning escalates from continuity/prior-damage risk.
- Recent-tail retention scales with model context, preserves the two newest user turns when enough history exists, and validates mode-specific post-compaction headroom.
- Refreshed the development lockfile to Pi `0.84.0`, TypeBox `1.3.11`, and `@types/node` `26.1.2` while preserving Pi host packages as wildcard-only peer dependencies.

## [7.22.0] - 2026-07-15

### Added

- Independent `summaryThinkingLevel` and `segmentationThinkingLevel` settings control per-phase reasoning, including `max`, while preserving provider defaults when unset.

## [7.21.0] - 2026-07-15

### Fixed

- Canonical summary parsing now recognizes canonical H3 headings, merges duplicate sections, and preserves H3-only summaries during state injection.
- File verification uses collision-aware path needles; one monorepo basename can no longer satisfy multiple modified files.
- Every deterministic verification gap is repaired regardless of scalar score; typed gaps and repair provenance replace string-prefix policy.
- Recent-tail and batch planning count structured tool-call arguments with run-scoped provider/model calibration.
- Access pruning deduplicates only identical tool name + argument signatures; read/search/list evidence no longer collapses by path alone.
- MCP snake-case edit aliases are classified as mutations without treating ambiguous `path + text` payloads universally as writes.
- Incremental extraction reconciles cached unresolved errors against successful retries in the new suffix.
- LLM call counts now come from the run-scoped metrics sink, including probes, retries, failures and patches.

### Added

- High-confidence secret scrubbing at provider, extraction-cache, backup, state and pending-summary boundaries; optional PII scrubbing.
- Optional fail-closed manual Apply/Cancel approval gate with verification provenance.
- Exact max-call and max-latency budgets with deterministic degradation, plus `--focus` budget weighting.
- Online `session_compact` → `message_end` damage monitoring and opt-in adaptive preservation policy.
- `/smart-compact loops` manager for resolve/reopen, priority and pin/unpin overrides with stable summary identity across runs.
- Deterministic adversarial EESV release gate (`bun run gate`) covering parser, verification, tools, cache, budgets, scrubbing and damage.

### Changed

- Public README redesigned for npm, GitHub and Pi package surfaces with install-first quick start, progressive EESV documentation, complete configuration, safety/privacy guidance and current recovery/observability flows.
- Extraction and exploration share one deduplicated fact context; runtime call accounting now comes from the metrics sink instead of inferred round counts.
- CI and the release checklist now run the adversarial EESV gate.

## [7.20.0] - 2026-07-14

### Fixed

- **Mixed parallel tool calls could lose unrelated edits** — redundant-read and failed-chain pruning deleted an entire assistant message when only one nested tool call was redundant. Pruning now removes individual direct or `multi_tool_use.parallel` blocks while preserving sibling calls, text, and tool-result pairing.
- **`smart_compact` ignored host cancellation** — the tool now links Pi's `AbortSignal` to the pipeline controller, handles already-aborted calls before authentication, removes listeners in `finally`, and prevents stale pending summaries.
- **Cross-compaction delta omissions** — removed decisions and resolved errors now count as meaningful changes and render correctly through one shared delta predicate.

### Added

- **Pi version compatibility runner** — `bun run compat:pi [version]` validates an exact or latest Pi release in an isolated temporary workspace without changing the checkout. Daily CI exercises the latest host packages; a package-boundary regression test prevents accidental bundling or version pinning.
- **Repeatable hot-path benchmark** — `bun run bench` reports median/p95 performance for incremental extraction and pruning.

### Changed

- **Pi core dependency boundary** — `@earendil-works/pi-*` and `typebox` are host-provided wildcard peers only; duplicated versioned development dependencies were removed. The lockfile remains the reproducible local baseline.
- **Bounded runtime logs** — metrics and damage JSONL logs retain complete trailing records under a 5 MiB cap using the same lock as concurrent appenders.
- **Metrics UI separation** — text/HTML reporting moved from `utils/cache.ts` to `ui/metrics-report.ts`, reusing shared dashboard formatters; legacy service lifecycle comments now match production's run-scoped DI.
- **Deferred filesystem maintenance** — extraction-cache cleanup now runs on a later event-loop turn rather than in the microtask queue.

### Performance

- **Incremental extraction** — cache hits no longer build an unused full-history tool-call index. The 5,000-message benchmark reduced the measured median from about 0.133 ms to 0.035 ms on the development machine (~74%).

## [7.19.0] - 2026-07-10

### Fixed

- **Durable state never persisted on auto/tool paths (C1)** — `persistDurableState` only ran from `applyCompaction`'s `onComplete`, which auto-trigger and tool runs never reach (early return on `skipCompact || autoTriggered`). Project fingerprint, compaction state, and the whole cross-compaction delta/damage-baseline chain silently never ran on the most common path. `PendingCompaction` now carries `projectId` + `extraction`, and the new `persistConsumedState` persists exactly once at the `session_before_compact` consume point — the single apply moment shared by all three run types.
- **UTF-8 corruption in session-log streaming (C2)** — `streamJsonlLines` decoded each 64KB chunk with a bare `toString("utf-8")`; a multi-byte character split across the chunk boundary became U+FFFD and silently failed that line's `JSON.parse`, dropping the message to its truncated branch copy. Now uses `StringDecoder`.
- **Lock stale-reclaim race (M3)** — two waiters both observing a stale `.lock` could end up co-holding it (`rmdir` of a freshly reclaimed lock). Reclaim now goes through an atomic rename-steal; exactly one thief wins, and a stolen-but-live lock is restored.
- **Typo'd model arg silently ignored (M5)** — `/smart-compact provider/bad-model` fell back to the current model without warning. Unresolvable model args with a known provider prefix now fail loudly; note tokens like `src/auth.ts` are unaffected.
- **`BLOCKED_RE` over-matching** — bare `depend` flagged routine "dependency" mentions as high-priority blocked loops; narrowed to `\bdepends? on\b`, added the same min-length/command guard as the follow-up scan, and fixed the `bağlı` diacritic form.
- **Timeline dropped the newest user requests** — the >30-event trim kept the *first* N requests and clumped errors at the end; now keeps the most recent N and re-sorts chronologically.
- **Success metric recorded before apply (m8)** — manual runs logged `success` before `ctx.compact()` could still fail, inflating dashboard reliability. Manual outcomes now come from the native compact's own callbacks (`onComplete` → success, `onError` → error); auto/tool runs still record at staging.
- **Tool `dry_run` reported failure** — the empty pending slot after a dry-run produced "no summary was generated"; now reports the dry run as the success it is.
- **`createServices` captured the LLM client eagerly** — a `setLlmClient` installed after the bag was created was ignored, breaking the seam's call-time-resolution contract; the bag now holds a lazy delegate.

### Changed

- **Metrics surface migrated to explicit DI** — removed the module-level compatibility shims (`resetMetrics`, `getMetrics`, `resetExtractionCacheStats`) and the hidden `getDefaultServices()` fallbacks on `recordMetric`/`getMetricsSummary`/`appendMetricsLog`/`getExtractionCacheStats`/`cacheOpts`. All consumers pass the run-scoped services bag; the single sanctioned fallback lives at the top of `trackedComplete`.
- **Backup prune deferral is a real macrotask** — `queueMicrotask` ran before control returned to the event loop, so the readdir+stat scan still blocked the triggering turn; now `setTimeout(0)`.
- **Perf** — dropped the write-only `prunedToolCallIndex` from `RunContext`; capped `estimateTokens`' Turkish-character scan to the same 8KB sample as the JSON-density check; removed a per-ref Set re-materialization in `verifySummary`.

## [7.18.2] - 2026-07-09

### Fixed

- **Extension load failure after 7.18.1** — 7.18.1 imported `complete` from the `@earendil-works/pi-ai/compat` subpath statically, which is not aliased by some host builds and crashed the extension at load time (`Cannot find module .../dist/index.js/compat`). `complete` is now resolved with a dynamic `import("@earendil-works/pi-ai/compat")` on first use, which is aliased by the host loader and resolves directly in raw node — works in both host and test contexts, and can never break extension loading.

## [7.18.1] - 2026-07-09

### Fixed

- **TUI model selection override** — when `summaryModel` was set in config, picking a different model in the compact picker still ran the configured default; explicit selections (TUI picker / CLI model arg) now win over `config.summaryModel`. Auto-trigger and tool paths still fall back to the configured default.

### Changed

- **Dependencies** — bumped `@earendil-works/*` 0.79.6 → 0.80.3, `typebox` 1.2.16 → 1.3.6, `@types/node` 26.0.1 → 26.1.1, `typescript` 6.0.3 → 7.0.2.
- **`complete` import** — pi-ai 0.80 removed the standalone `complete()`/`stream()` from the package root; now imported from `@earendil-works/pi-ai/compat` (the host's `ModelRegistry` is itself compat-backed, so this is the extension-correct path until the host's ModelManager migration lands).

## [7.18.0] - 2026-06-26

### Fixed

- **`mergeExtractions` mainGoal corruption** — incremental extraction replaced the original goal with a delta-suffix message; now prefers `base.mainGoal`.
- **`mergeExtractions` boundary gap** — `lastUserMessages`/`lastErrors` now span the cache boundary instead of dropping base's tail.
- **`catalogErrors` id-less retry** — retry resolution falls back to tool-name match when the retry call lacks an id.
- **Pruning hides errors** — short error-containing tool outputs preserved from 800-char truncation (shared `LIKELY_ERROR_RE`).
- **`computeDelta` collision** — prefix-slice keys collided different items sharing an opening; now full-normalized text.
- **`smartKeepBoundary` dead regex** — `path="..."` never matched agent output; replaced with toolCall-arg file extraction.
- **`buildCompactionState` basename** — raw basename → `buildPathNeedles` (generic-basename gate, consistent with `extractOpenLoops`).
- **`extractNextActions`/`Critical`** — case-sensitive regex → canonical `findSection`.
- **`CONSTRAINT_PATTERNS`** — `\b` → lookarounds so Turkish-leading chars (`önemli`, `şart`) match.
- **`verifySummary` fuzzy** — salient-token keyword extraction; error snippet whitespace-normalized.
- **`estimateTokens` JSON** — density fallback for non-brace-first JSON (capped at 8KB).

### Added

- **`domain/keywords.ts`** — `extractCheckKeywords` (shared by verify + damage).
- **Centralized constants** — `TRUNC` (truncation budgets), `ID_PREFIX`, `TUNING` (EMA/clamp/confidence), shared durations, `EXTRACTION_CACHE_PREFIX`, `LIKELY_ERROR_RE`.

### Changed

- **Zero inline magic values** — ~70 truncation literals, ID prefixes, confidence scores, TTL duplications (7d×3, 1h×2), and tuning factors centralized into named constants.
- **`makeCompactSessionId`** — single source (services.ts); cache.ts fallback deduped.
- **`damage.ts` re-question** — shared `extractCheckKeywords` (threshold relaxed for high-precision salient tokens).

## [7.17.0] - 2026-06-26

### Added

- **Name-agnostic tool classification** (`src/domain/tool-semantics.ts`) — a pure `classifyTool(args)` that classifies a tool call by its argument shape (`mutates` / `accesses` / `executes` / `other`) plus `extractToolPath(args)`. A tool is a write because its arguments carry a content payload, not because its name contains "write" — so this auto-adapts to tools the code has never seen (`hypa_*`, MCP servers, custom extensions) with no name list to maintain.

### Changed

- **Extraction is now name-agnostic.** `trackFileOps`, `catalogErrors`, `segmentTopicsHeuristic` (`utils/extraction.ts`), `get_file_changes` (`phases/explore.ts`), and re-read detection (`utils/damage.ts`) all classify via `classifyTool` instead of substring name matching. Removes the `WRITE/DELETE/READ_TOOL_HINTS` lists, `hasToolHint`, and the hardcoded `=== "bash"` gate. Shell-like tools (`hypa_shell`, …) and path-bearing readers (`hypa_grep`/`find`/`ls`) are now detected correctly by argument shape.
- **Model resolution deduplicated** (`index.ts`) — the `provider/id` split + `modelRegistry.find` pattern (duplicated three times) is now a single `findModelById` helper; `resolveModelArg` removed.
- **`SHIFT_RE` Turkish coverage** — the topic-shift cue regex was ASCII-only and silently missed natural Turkish spellings (`şimdi`, `geçelim`, `bakalım`, `yapalım`, `başka`); both spellings now match, consistent with `FOLLOWUP_RE`'s dual-spelling convention.
- **`CONSTRAINT_PATTERNS` readability** — the Turkish regexes use raw UTF-8 characters instead of `\u00f6`/`\u015f` escapes (the source is UTF-8; the escapes added no value and hurt readability).

### Fixed

- **`trackFileOps` duplicated branch** — the `isTruncated` and `!NO_OP_RE` arms had identical bodies; collapsed into one condition (`isTruncated(resultText) || !NO_OP_RE.test(resultText)`).
- **Dead locals in `segmentTopicsHeuristic`** — `type` and `primaryFile` were assigned every iteration but never read (the topic push uses `currentType`/`currentPrimaryFile`); removed. Path lookup now uses `extractToolPath`, matching the other consumers.

### Tests

- New `test/tool-semantics.test.ts` covering all four tool classes, the path-only delete/read ambiguity, and `extractToolPath` across key variants. Extraction fixtures updated to realistic content payloads; a regression case proves an unknown tool name (`totally_unknown_mcp_tool`) is still classified correctly. Suite: 501 tests across 43 files.

## [7.16.0] - 2026-06-18

### Added

- **Pinned never-compact context** (`smartCompact.pinPaths`) — file paths that must always survive compaction regardless of what the LLM summary includes. Surfaced in the summary's Files Read via a deterministic, LLM-free `ensurePinnedPaths` step in `buildState`.
- **Damage auto-remediation** — `detectDamage` now collects the files the agent re-reads after a compaction (`reReadFiles`), persists them as remediation hints, and the *next* compaction re-preserves them (merged with `pinPaths`) so lost context stops being lost twice. Closes the detect → remediate loop.
- **`/smart-compact restore`** — list, view, and restore backups. `listBackups`/`readBackupContent` make the previously write-only backups browsable; `showRestorePicker` + `showRestoreAction` + `showBackupViewer` provide a TUI; and a true restore forks from the current leaf and re-injects the pre-compaction content as context via `sendMessage` (graceful fallback to view on any failure).
- `asBranchMessage` / `asSerializableMessages` boundary adapters in `src/infra/ai-messages.ts`, documenting why each cross-package upcast is sound.

### Fixed

- **session-log timestamp** — `normalizeLogMessage` stamped `Date.now()` (the recovery wall-clock) gated on a nonsensical content-shape condition, and dropped `toolName`. Now parses the log entry's real timestamp and preserves `toolName`.
- **`synthesize` empty-batch guard** — `batches[0]` could be dereferenced when the chunk list was empty; now guarded with a deterministic fallback.
- **`backupDir` config validation** — the one config key without type validation now rejects non-string values.
- **result-screen timer** — the `setTimeout` used in the result-screen `Promise.race` is now cleared in a `finally` instead of lingering up to 5s.
- **negative exploration boundary clamp** — `normalizeBoundaries` now lower-clamps `afterIndex` to 0 (LLMs occasionally emit negative values) and guards `confidence` against non-numeric values.
- **`computeToolCharPercentage` dead branch** — removed the unreachable `block.content` path (text blocks carry `.text`).
- **`ctx.ui.notify` invalid type** — restore used `"success"`, which `ctx.ui.notify` does not accept; corrected to `"info"`.
- **state.ts basename recompute** — the per-error file-attribution basename is now precomputed once instead of recomputed for every (error × file) pair.

### Changed

- **Message cast normalization** — the explore feedback loop now builds native `Message[]` (assistant turns are the real `AssistantMessage` from `trackedComplete`, no longer downcast to `LlmMessage`); `recover`/`persist`/`extract` route through the documented `asBranchMessage`/`asSerializableMessages` adapters. Removes the lossy `as unknown as Message[]` casts and the silent dropping of `usage`/`api`/`provider`/`model`/`stopReason`.
- **Tools cast normalization** — `EXPLORATION_TOOLS` is now declared as native `Tool[]` using typebox schemas, removing both `as unknown as Parameters<...>["tools"]` casts. Behavior-preserving: every pi-ai provider only serializes the schema, so real typebox schemas are wire-identical to the previous plain JSON-schema objects.
- `failedChunkSummary` co-located with `assembleFallback` in `phases/synthesize.ts` and exported (was an untested module-private in the step module).
- `buildExplorationReportFromParsed` parameter narrowed `any` → `unknown` with proper field validation.

### Build

- **pi runtime peers resolved 0.79.4 → 0.79.6** and **typebox 1.2.11 → 1.2.16** in the lockfile. `peerDependencies`/`devDependencies` keep their `*` wildcard ranges per the forward-compatibility policy from 7.15.0.

### Tests

- **+79 tests (414 → 493):** type-guards validators (`isValidSmartCompactDetails`/`sanitizeSmartCompactDetails`), synthesize fallback contracts (`assembleFallback`/`failedChunkSummary`), `ai-messages` adapters, pinned-paths injection, remediation-hints round-trip, backup restore (list/read/build-restore-message), and exploration boundary normalization (negative clamp, confidence guard, non-string mainGoal).

### Docs

- README, ARCHITECTURE, CONTRIBUTING, SECURITY, SUPPORT, RELEASE, and CODE_OF_CONDUCT redesigned; new `docs/assets/banner.svg` hero. CONTRIBUTING drift fixed (`core.ts`/`DEVPLAN.md`/`ROADMAP.md` references removed; repo map updated to the layered architecture).

## [7.15.1] - 2026-06-15

### Fixed

- **Delta section placement** — `injectDeltaSection` contained a dead ternary (`hasOpenLoops ? "next-steps" : "next-steps"`) that made the `hasOpenLoops` computation unreachable, so the "Changes Since Last Compaction" section always anchored before `Next Steps` regardless of whether `Open Loops` was present. The domain layer (`summary-parse.ts`) now supports a structured `SectionPlacement` hint with both `before` and `after` semantics; the delta injector anchors *after* `Open Loops` when present, otherwise *before* `Next Steps`. The new object form is additive — the legacy positional `before` argument remains backward-compatible.
- **Shadowed catch binding in exploration parser** — `parseExplorationReport` used `e` for both `lastIndexOf("}")` and the per-`catch` error, which compiled but was a confusing trap for future edits. Renamed the loop bounds to `startIdx`/`endIdx` and the catch bindings to `err`.
- **Defensive guards in LLM-output parsing** — `buildExplorationReportFromParsed` now validates `typeof parsed === "object"` before touching it, so a model that returns a primitive JSON value (`42`, `"ok"`, `true`, `null`) falls back to heuristic boundaries instead of risking a `TypeError`.
- **Non-negative index guard** — `branchIndexToMsgIndex` (used by anchor-aware keep-boundary resolution) now clamps to `Math.max(0, ...)`, so a future code path that reaches it without a prior message entry can never produce a negative index.

### Changed

- **Typed theme in TUI overlays** — `renderContextBar` and `renderTokenBar` no longer take `theme: any`; they now use the real `Theme` class exported from `@earendil-works/pi-coding-agent`, restoring compile-time type safety over `.fg()` / `.bold()` calls without inventing a parallel local interface.

### Build

- **Pi runtime peers 0.79.4** — `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` resolved from 0.79.0 → 0.79.4. Peer dependency ranges remain wide (`*`).
- **`typebox` 1.2.11** — Patch upgrade from 1.2.3.
- **`@types/node` 25.9.3** — Patch upgrade from 25.9.2.

### Docs

- **Architecture tables synchronized** — `ARCHITECTURE.md`'s layer tables now list every `src` module, including previously missing `pending-slot.ts`, `explore-wrap.ts`, `infra/session-identity.ts`, `utils/file-needles.ts`, `utils/file-ref-detect.ts`, and `utils/lru.ts`. README repository-layout tree and module counts updated to match (15 utility modules; 414 tests across 36 files).

### Tests

- **7 new test cases (407 → 414)** covering `upsertSection` before/after placement and legacy back-compat, plus `buildExplorationReportFromParsed` primitive/null guards.

### Chore

- **Ignore npm lockfile** — `.gitignore` now excludes `package-lock.json`; this project uses `bun` and the stray lockfile created by incidental `npm` commands should not be committed.

## [7.15.0] - 2026-06-08

### Changed

- **Wildcard peer/dev dependencies for Pi packages** — `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox` now use `*` version ranges in both `peerDependencies` and `devDependencies`, ensuring forward compatibility with all future Pi runtime versions without extension-level pinning. Resolved to 0.79.0 (pi-*) and 1.2.3 (typebox) at install time.

### Fixed

- **Cross-session leak guard** — The pending compaction payload now carries the originating pi session id and is refused if the consuming session does not match. Two pi sessions sharing the same Node process (a common sub-agent setup) can no longer apply each other's prepared summaries. The fallback identifier for sessions that the host cannot resolve is per-call unique (`unresolved:<uuid>`) so two unresolved sessions never collide.
- **`patchSummary` provider cap** — The verifier's repair LLM call now clamps `maxTokens` to the active provider's true output ceiling instead of a hard-coded 8192, preventing provider-side errors on DeepSeek/MiniMax (cap 4096) and wasted budget elsewhere.
- **File-reference heuristic** — Verification no longer flags version strings (`v7.13.2`, `0.78.0`), runtime versions (`node 22.19.19`), or package identifiers as "potentially fabricated files". The classifier now rejects SemVer-shaped tokens, requires the last path segment to be a non-version when a slash is present, and otherwise requires a known source/config extension.
- **Bugfix-loop file attribution** — Unresolved errors are no longer attached to every file in the tree whose basename happens to appear in the error message. Attribution now uses progressively-longer path-suffix needles and skips generic basenames (`index.ts`, `types.ts`, ...) unless the error mentions the full `dir/<basename>` segment.
- **Auto-trigger notification wording** — The post-pipeline toast no longer claims "Compaction completed" when only the smart summary has been staged (the native compact has not yet run). The wording now reflects whether a payload is pending ("Smart compact prepared in ... — awaiting native /compact") or no payload was produced ("run finished").
- **LRU promotion correctness** — The session-log cache promotion check now gates on `Map.has`, not `value !== undefined`, so future cache value types that legitimately include `undefined` are still promoted to the most-recent slot.

### Added

- **Encapsulated `PendingSlot` API** — The pending compaction payload now lives in a closure-based factory (`src/app/pending-slot.ts`) with a discriminated `ConsumeResult` (`ok` | `empty` | `expired` | `mismatch`). The slot owns its entire lifecycle (set / consume / clear / expire / mismatch) inside a single file, exposes a side-effect-free `peek()` for read-only display paths, accepts an injectable clock for deterministic tests, and is fully host-agnostic.
- **Bounded session-log caches with env override** — Both `logPathCache` and `messageMapCache` are now LRU-bounded (default 8 entries). The cap is tunable via the `SMART_COMPACT_LOG_CACHE_MAX` environment variable; invalid values silently fall back to the default so a `.env` typo never disables the cache. LRU helpers extracted to `src/utils/lru.ts` for isolation and reuse.
- **Single-source-of-truth `VERSION`** — The version literal in `src/constants.ts` is regenerated from `package.json` at `prebuild` time by `scripts/sync-version.ts`. The validator refuses any non-SemVer value, defending the generated source line against an attacker-controlled or merge-corrupted `package.json`. Pure validation/rewrite logic lives in `scripts/sync-version-lib.ts` and is unit-tested without filesystem access.
- **Test-only resets** — `__resetSessionLogCachesForTests` and `_getMaxEntriesForTests` allow deterministic test setup of the session-log module.

### Changed

- **Pipeline narrowed to `ExtensionContext`** — The smart-compact orchestrator no longer requires `ExtensionCommandContext`; the same code path now serves both interactive commands and the `session_before_compact` event handler with zero `as unknown as` casts. The narrower type makes "the pipeline only touches the shared host surface" a compile-time invariant.
- **Module-level singletons removed** — The historical `_compactSessionId` cache singleton was redundant with the per-run `services.compactSessionId` and has been deleted. Production callers always flow through the services container; a private `fallbackSessionId()` is retained only for callers that omit `services` entirely.
- **`extractText` / `flattenToolCallBlock` deduplicated** — The `multi_tool_use.parallel` flatten logic that was previously inlined in three places is now a single module-level helper with a typed `FlatToolCall` interface. `extractText` uses the shared `isTextBlock` type guard rather than inline structural casts.
- **`Cell<T>` type alias** — Shared mutable single-slot ref cells (`isRunning`, `cancellationOut`) are now typed as `Cell<T>` instead of `{ value: T }` inline literals.

### Performance

- **Pruning single-pass walk** — `pruneRedundant` previously walked the message list up to four times (build kept list, build final list, two `estimateTokens(map+join)` calls) for ~40-60ms of overhead on 5k-message sessions. Now folded into a single forward pass. As a side effect the rewrite **fixes a latent token-accuracy bug**: `estimateTokens` only applies the JSON-shape penalty when the input *starts* with `{`/`[`, so the previous global-string concatenation under-counted JSON-heavy tool outputs. Per-message estimation now reflects the true token count.
- **Open-loop attribution** — File-needle generation is hoisted out of the inner error loop, eliminating the prior N(errors) × M(files) re-computation.

### Tests

- **115 new test cases (289 → 404)** across seven new files covering `resolveSessionId` (1000-iteration uniqueness loop), `PendingSlot` lifecycle (15 cases including TTL boundary, set overwrite, cross-session mismatch), `lruGet`/`lruSet` (undefined/null value regressions), `getMaxEntries` env override, file-reference heuristic (SemVer rejection integration), file-needle generator (generic-basename gate, length threshold), and `sync-version` SemVer validation (injection vector).

### Build

- **TypeScript 6.0** — Upgraded from 5.9 with no source changes required; the project's `tsconfig.json` was already aligned with every 6.0 mandatory default.
- **`@earendil-works/pi-*` 0.78.0** — Pi runtime peers upgraded from 0.75.5. Peer dependency ranges remain wide (`*`).
- **`@types/node` 24 LTS** — Upgraded from 22. Node 25 deliberately skipped (not LTS).
- **`typebox` 1.1.39** — Patch upgrade.

## [7.13.2] - 2026-05-26

### Changed

- **Package gallery presentation** — Replaced README badge images with plain text links so Pi package pages do not render badges as extra image cards.
- **Logo asset cleanup** — Replaced the oversized logo with a square transparent icon-only PNG and reduced README display size.
- **Repository hygiene** — Removed stale audit and archived planning markdown files from the tracked repository.
- **CI maintenance** — Updated GitHub Actions checkout from v4 to v6.

## [7.13.1] - 2026-05-26

### Fixed

- **Run-scoped service isolation** — Smart compaction runs now create isolated service containers for LLM calls, metrics, extraction-cache stats, token calibration, and provider prompt-cache session ids, reducing cross-run state pollution in concurrent Pi sessions.
- **Phase timing accuracy** — Prune, extract, explore, and synthesize timings are now measured at their actual phase boundaries instead of adjacent marker calls that could report near-zero durations.
- **Tool/noise accounting** — Tool character percentages now count only text blocks, avoiding accidental inclusion of provider tool-call fields with text-like payloads.
- **File operation extraction coverage** — File-change detection now recognizes common patch/create/append/update/apply-style tool names in addition to write/edit/delete/read variants.

### Tests

- Added regression coverage for run-scoped LLM metrics isolation, text-only tool character accounting, and broader file-operation tool matching.

## [7.13.0] - 2026-05-25

### Added

- **Interactive metrics dashboard TUI** — `/smart-compact dashboard` now opens an in-terminal dashboard with overview, latest-run details, current-session runs, recent runs, and an explicit HTML export action.
- **Dashboard run detail formatting** — Added tested formatter helpers for legacy metrics, empty states, phase timings, compact run descriptions, and bounded percentage display.

### Fixed

- **Provider cache percentage accounting** — Provider prompt-cache hit rates now use an effective prompt-token denominator and are capped at 100%, preventing impossible values such as `572610%` when providers report cached tokens separately from new input tokens.
- **Verification repair for malformed summaries** — Missing canonical sections are now reported as verification gaps and deterministic repair can create sections such as `## Goal`, `## Progress`, `## Critical Context`, and `## Files Modified` before injecting required facts.
- **Dashboard comparison noise** — Legacy metrics entries without profile/provider metadata are omitted from profile/provider comparison groups instead of appearing as misleading `unknown` rows.

### Changed

- **Metrics readability** — Result overlays and notifications distinguish prompt, new, and cached input tokens when provider cache reads are present.
- **Dashboard navigation** — The TUI supports keybinding-aware navigation plus page-up/page-down and home/end scrolling.

## [7.12.5] - 2026-05-23

### Fixed

- **Extraction cache safety** — Incremental extraction now reuses cache only when both the original entry prefix and the pruned-message prefix still match, preventing corrupted merges when pruning changes or when legacy cache entries lack pruning metadata.
- **Chunk synthesis robustness** — Batch summarization now emits stable `CHUNK N` ids, includes tool-call context in segment text, parses returned sections by chunk id instead of raw position, and falls back to section/chunk previews when the model omits a clean summary line.
- **Verification result accuracy** — Metrics and result details now use the post-patch verification result after deterministic/LLM repair instead of the pre-patch score.
- **Auto-trigger overlap guard** — Hard-timeout cleanup no longer resets `isRunning` early while a timed-out compaction is still unwinding, avoiding overlapping background compactions.
- **Nested parallel tool boundaries** — Keep-boundary protection now understands nested `multi_tool_use.parallel` tool call ids so compaction does not split wrapper calls from kept tool results.

### Changed

- **Extraction-cache observability** — Metrics, dashboard/report rows, notifications, and result overlays now distinguish provider prompt-cache hit rate from deterministic extraction-cache hit rate and record extraction-cache miss reasons.
- **Pending summary visibility** — Expired pending smart summaries now raise a user-visible warning when discarded.

## [7.12.4] - 2026-05-20

### Fixed

- **Manual command override** — Explicit user-run `/smart-compact` commands now bypass the adaptive `minContextPercent` tier gate, while auto-trigger and agent tool calls still respect it. This keeps cache-protective behavior for agents but preserves user control.

## [7.12.3] - 2026-05-20

### Changed

- **Safer pi-toolkit threshold** — Raised the default `minContextPercent` from 30 to 60 so high `tool=XX%` ratios from pi-auto-context do not trigger smart compaction while actual context usage is still moderate.
- **Agent guidance** — Updated the `smart_compact` tool description and guidelines to explicitly ignore pi-auto-context `tool=XX%` as a compaction signal and use actual `context=XX%` instead.
- **Package image metadata** — Switched the package gallery image URL to the stable `main` asset path to avoid version-tag drift.

### Fixed

- **Provider capability mapping** — Added explicit pi-toolkit provider entries for `kimi-coding`, `xiaomi-mimo`, and `crofai` so timeout/concurrency/cache metadata does not fall through to generic defaults.
- **Open-loop indexing** — Replaced `msgs.indexOf(msg)` with indexed loops in open-loop extraction to avoid O(n²) scans and incorrect source indexes for repeated message references.
- **Batch summary fallback** — Hardened `summarizeBatch()` so a missing or merged LLM section falls back to the original chunk preview instead of producing an empty segment summary.
- **Pending summary observability** — Log when an expired pending smart summary is discarded.

## [7.12.2] - 2026-05-20

### Fixed

- **Context threshold guard completion** — Completed the `minContextPercent` guard across config, types, tier selection, core pipeline, tool handler, and tests.
- **Precise threshold comparison** — `smart_compact` now compares raw context percentage for the guard and uses rounded percentage only for user-facing text.

## [7.12.1] - 2026-05-19

### Fixed

- **Pi package gallery preview** — Added `pi.image` metadata pointing to the packaged logo asset so pi.dev/package listings can render the package image.

## [7.12.0] - 2026-05-19

### Added

- **Performance monitoring report** — Metrics now include run status, method, provider/model, run type, total duration, verification gaps, and phase timings. `/smart-compact metrics` and the `smart_compact` tool's `report` parameter return a profile/provider comparison report for A/B-style evaluation.
- **Professional local HTML dashboard** — `/smart-compact dashboard` and `smart_compact({ dashboard: true })` write `.cache/smart-compact-report.html` with KPI cards, reliability badges, duration trends, profile/provider comparison tables, phase timing bars, recent-run diagnostics, responsive dark/light styling, and aggregate metrics.
- **Provider strategy fields** — Provider capabilities now include timeout multipliers, single-pass threshold multipliers, and multimodal support mode. Auto-trigger timeout and single-pass selection adapt to the selected provider.
- **Multimodal metadata extraction** — The deterministic extractor now preserves image/file/audio/video attachment metadata without embedding binary/base64 payloads in summaries.

### Fixed

- **Manual tool timeout warning** — `smart_compact` tool calls no longer inherit the native auto-trigger timeout. The timeout guard now only applies when Pi's `session_before_compact` hook is trying to prepare a summary before native compaction.
- **Auto-trigger robustness** — Increased the default `autoTriggerTimeoutMs` from 45s to 120s, cleared the hook timeout timer deterministically, and kept the native fallback warning specific to auto-trigger runs.
- **Single-pass output budget** — Single-pass compaction now caps `maxTokens` to the selected profile's `summaryBudgetTokens` instead of the provider's maximum output size.
- **Runtime version drift** — Synced the exported runtime `VERSION` with `package.json` and added a regression test.
- **Config validation hardening** — Invalid per-profile overrides are now sanitized instead of reaching the compaction pipeline as non-numeric budget values.
- **Metrics failure observability** — Timeout and unexpected error exits now write metrics entries with `status: "timeout"` or `status: "error"` before rethrowing.
- **Dashboard hardening** — The local HTML dashboard escapes metric values and the metrics reader skips corrupt JSONL rows instead of dropping the whole report.

### Performance

- **Session log recovery cache** — Session log path lookup and parsed message maps are cached with mtime/size invalidation to avoid repeatedly scanning `~/.pi/agent/sessions` during recovery.

## [7.11.0] - 2026-05-19

### Changed

- **README compatibility guidance** — Added a prominent note documenting conflict-prone extension behavior around compaction hooks, session/branch history, message and tool metadata, tool output rewriting, compaction boundaries, and session log storage. Also clarified that `pi-smart-compact` is recommended alongside `pi-toolkit` for complementary context hygiene and verified compaction.

## [7.10.0] - 2026-05-19

### Added

- **`multi_tool_use.parallel` support** — `buildToolCallIndex()` now flattens nested `tool_uses` from `multi_tool_use.parallel` into synthetic tool-call entries. Reads real `use.id` when present (matching downstream `toolResult.toolCallId`), falls back to deterministic synthetic id. `trackFileOps`, `catalogErrors`, `segmentTopicsHeuristic`, and retry/resolution detection all support nested calls. 6 new tests.
- **Entry-id cache invalidation** — `CachedExtraction` now stores `firstEntryId` and `lastEntryId`. Cache check in `core.ts` validates `firstEntryId === currentFirstId && lastEntryId === cachedLastMsgId`, so appended-message sessions preserve incremental extraction while pivot/branch changes auto-invalidate. 2 new tests.
- **Auto-trigger hard timeout** — `index.ts` `session_before_compact` hook now wraps `runSmartCompact` in `Promise.race` with `config.autoTriggerTimeoutMs` (default 45s). If provider ignores `AbortSignal`, hook still returns to native compact on time. `core.ts` guards all side-effects (`pendingRef`, fingerprint, state, metrics) if `timedOut`.
- **Config validation** — `validateSmartCompactConfig` now validates `autoTriggerTimeoutMs` range (1000–300000 ms). Invalid values are deleted and fallback to default. 8 new tests.
- **Session log Pi filename format** — `findSessionLogFile` now supports `*_\${sessionId}.jsonl` glob pattern (e.g. `2026-05-19T12-00-00_abc123.jsonl`) in addition to exact match. 3 new tests.
- **Git-root projectId priority** — `deriveProjectId(cwd, extraction, sessionId)` now prefers git root over file paths, surviving discussion-only sessions. `findGitRoot(cwd)` exported and tested. 3 new tests.
- **Verbose pipeline diagnostics** — `vlog()` helper in `core.ts` logs tier, convTokens, extraction mode (incremental/full), explore boundaries, chunk topics, verification score, and pipeline completion stats when `/smart-compact verbose` is used.
- **Rich metrics logging** — `appendMetricsLog` now records `profile`, `tier`, `contextPercent`, `toolPercent`, `tokensBefore`, `tokensSaved`, `pruneSavedTokens`, `chunkCount`, `verificationScore` for regression detection.
- **Prepublish guard** — `package.json` `prepublishOnly`: `bun run typecheck && bun test && bun run build`.

### Fixed

- **Cache incremental check** — `lastEntryId` now compares against `toCompact[cachedExt.lastMessageIndex]?.id` instead of `toCompact[toCompact.length - 1]?.id`, so appended messages don't falsely invalidate the cache.
- **catalogErrors retry flatten** — Retry/resolution scan now uses `flattenToolCallBlock()` to detect retries inside `multi_tool_use.parallel`. Previously only flat tool calls were matched.
- **Segment topic type persistence** — `segmentTopicsHeuristic` now carries the most significant type (`implementation` > `debugging` > `review` > `exploration`) into the final trailing topic instead of defaulting to `exploration`.
- **Tool-call boundary guard** — `guardToolCallBoundary()` prevents splitting `toolCall`/`toolResult` pairs across compaction boundary, eliminating `"tool_call_id is not found"` errors. 9 new tests.
- **Session log ID-based alignment** — `resolveCompactionMessages` walks `toCompact` entries by `id` instead of tail-slice, guaranteeing exact 1:1 alignment regardless of pivot/branch changes.

## [7.9.5] - 2026-05-18

### Added

- **pi-toolkit truncation detection + session log fallback** — New `src/utils/session-log.ts` reads the original untruncated conversation from pi-coding-agent's `.jsonl` session log when pi-toolkit's context hook has mutated branch entries (tool results truncated to `…✂N`). `resolveCompactionMessages()` auto-detects truncation and falls back to disk, preserving extraction accuracy. [pi-toolkit](https://github.com/ersintarhan/pi-toolkit) compatible.
- **Anchor-aware keep boundary** — `smartKeepBoundary()` now accepts branch entries and guarantees the last on-branch pi-toolkit anchor is never compacted out of the keep window. Prevents pivot target loss. 5 test cases in `test/pi-toolkit-truncate.test.ts`.
- **Tiered compaction** — Context pressure and tool-noise percentage now select pipeline depth automatically:
  - `none` (< 45% context, < 60% tool): skip compaction entirely — pi-toolkit handles it.
  - `prune` (45–60% context): deterministic redundancy pruning only, zero LLM calls.
  - `light` (60–80% context): extract + single-pass, skip exploration.
  - `full` (> 80% context): complete EESV pipeline.
- **pi-toolkit status message pruning** — `pruneRedundant()` now detects and removes stale `[pi-auto-context]` status messages, keeping only the latest. Reduces per-turn noise injected by pi-toolkit.
- **Internal LLM cache disable** — One-shot compaction phases (`explore`, `single-pass`, `batch`, `assemble`, `patch`) now automatically set `cacheRetention: "none"`. Cache write cost (1.25×–2×) is never amortized for internal calls. Centralized in `trackedComplete()` via phase-based `INTERNAL_PHASES` set.
- **19 pi-toolkit integration tests** — New `test/pi-toolkit-truncate.test.ts` documents and validates truncation behavior, anchor boundary protection, extraction degradation under truncation, and toolCall-level fallback inference.

### Changed

- **Truncate-aware extraction** — `trackFileOps()` treats truncated write/edit results as "modified" (safe default; no-op cannot be verified). `catalogErrors()` adds `FAIL` and `ERROR:` to bash error regex for earlier-match resilience when content is truncated past keywords.
- **Call-site cleanup** — Removed ~9 inline `cacheOpts()` calls across `explore.ts`, `synthesize.ts`, `verify.ts`. All caching logic now handled centrally by `trackedComplete()`.

### Fixed

- **pi-toolkit truncation data loss** — Before this release, pi-toolkit's context hook (which truncates tool results older than the last anchor) caused pi-smart-compact to extract from corrupted data. Errors, file modifications, and no-op edits were silently mis-detected. Now auto-detected and bypassed via session log.

## [7.9.4] - 2026-05-18

### Changed

- **Fingerprint fixture sanitization** — Removed personal absolute paths from `test/fingerprint.test.ts` and replaced them with neutral helper-generated fixture paths while preserving the absolute-path regression coverage.
- **No runtime behavior changes** — This is a test-only/docs hygiene patch intended to keep the repository and GitHub source free of personal machine paths.

## [7.9.3] - 2026-05-18

### Changed

- **README refocused** — Rewrote `README.md` as a concise, user-facing overview. It now explains the package in terms of agentic compaction, Kamradt-style chunking, and the EESV pipeline without repo-audit noise or drift-prone implementation snapshots.
- **Docs cleanup** — `DEVPLAN.md` is now positioned as an archived implementation record, `ROADMAP.md` serves as the live planning document, and new `CONTRIBUTING.md` / `ARCHITECTURE.md` files document contributor workflow and system design.
- **Version metadata synchronized** — `package.json`, runtime version constants, and generated `dist/` metadata now align on `7.9.3`.
- **TS script invocation stabilized** — `build` and `typecheck` now use `bun x tsc`, matching the working local invocation more reliably.

## [7.9.1] - 2026-05-17

### Fixed

- **`/smart-compact` race condition** — Added `waitForIdle()` to slash command handler. Previously the command could execute concurrently with agent streaming since extension commands bypass the input queue.
- **Tool `skipCompact` safety** — `ctx.compact()` internally calls `this.abort()`, which would kill the running agent loop if called from within a tool. Tool path now correctly keeps `skipCompact: true` and caches summary in `pendingRef` for the next natural compact.
- **Tool context-usage guard** — Tool now checks `getContextUsage()` before running and returns early with token info if context is too small.
- **Tool description enriched** — Better description and parameter hints so the agent knows when and how to call `smart_compact`.

## [7.9.0] - 2026-05-17

### Fixed

- **40 TypeScript strict-mode errors resolved** — `bunx tsc --noEmit` now passes cleanly with zero errors against latest `@earendil-works/pi-ai`, `pi-coding-agent`, `pi-tui` peer types.
- **`notify()` level mismatch** — `"success"` is not a valid level in `ExtensionUIContext.notify()`. All instances mapped to `"info"`.
- **`UserMessage.timestamp` mandatory** — 10 inline message objects across `explore.ts`, `synthesize.ts`, `verify.ts` were missing the required `timestamp: Date.now()` field.
- **`AgentToolResult.details` mandatory** — All tool return objects in `index.ts` now include explicit `details: undefined`.
- **`SelectList.selectedIndex` private accessor** — Replaced with `setSelectedIndex()` in `overlays.ts`.
- **`ThemeColor` union vs arbitrary string** — `theme.fg()` cast to `(c: string, t: string) => string` in overlays for dynamic color lookup.
- **`CacheAwareOptions` not assignable to `ProviderStreamOptions`** — Added explicit cast in `cache.ts`.
- **`blocks: unknown` after `Array.isArray`** — Explicit `unknown[]` typing in `extraction.ts` and `pruning.ts`.
- **`ExtensionContext` vs `ExtensionCommandContext`** — Proper `as unknown as` double-cast in `index.ts` for tool and hook contexts.
- **`apiKey?: string` (optional) used as `string`** — Extracted `apiKey` and `apiHeaders` as separate non-optional variables after guard check in `core.ts`.
- **`pendingRef.value` type narrowed to `never`** — TypeScript control flow after `pendingRef.value = null` prevented re-reading after `runSmartCompact`. Fixed with explicit cast.

### Changed

- **`/smart-compact` command now uses `waitForIdle()`** — Prevents race condition when slash command is entered while agent is streaming. Agent finishes current turn before compaction starts.
- **Tool (`smart_compact`) keeps `skipCompact: true`** — Mid-turn compaction via `ctx.compact()` would abort the running agent loop (`this.abort()` internally). Tool prepares summary in `pendingRef` for the next natural compact to apply.
- **Tool description enriched** — Better description, parameter descriptions, and context-usage guard help the agent decide when to call smart_compact.
- **README.md updated** — version 7.9.0, module count 18, line count ~5,091, typecheck status now passing, added `logger.ts` and `type-guards.ts` to source table.

## [7.8.0] - 2026-05-17

### Fixed

- **TTL bug in loadCompactionState** — `Date.now() - 0` was always true, making state files live forever. Now uses `updatedAt` field with `fs.statSync(fp).mtimeMs` fallback for pre-7.8.0 backward compat.
- **mergeExtractions duplicate modifiedFiles** — same file could appear multiple times after incremental cache merge. Now deduped via `Map<path, entry>`.
- **deriveProjectId weak hash** — DJB2 hash with 32-bit truncation had collision risk across projects. Replaced with `crypto.createHash('sha256')`.
- **smartKeepBoundary JSON.stringify** — was serializing entire message objects including metadata, causing false positive boundary matches. Replaced with extractText-style approach.
- **Removed all `(m: any)` type casts** — 3 instances in core.ts replaced with proper type inference.

### Removed

- **`src/utils/message-blocks.ts`** — 4 functions (`getBlocks`, `isTextBlock`, `isToolCallBlock`, `getToolArgumentString`) never imported anywhere. Entire file deleted.
- **`extractTextSafe` and `getMessageText`** from `types.ts` — unused dead code chain.
- **`ToolCallBlock` and `TextBlock` interfaces** from `types.ts` — superseded by `LlmToolCallBlock` and `LlmTextBlock`.
- **`clearToolSupportCache`** from `explore.ts` — exported but never called. Cache already self-regulates via TTL checks on access.
- **`extractUserNote` local duplicate** from `index.ts` — now imported from `helpers.ts`.
- **Unused imports** across 4 files (`isTextBlock`, `isToolCallBlock`, `extractTextSafe`, `buildToolCallIndex`, `CompressionProfile`, `ProfileConfig`, `LlmMessage`).

### Changed

- **`runSmartCompact` signature** — 10 positional parameters replaced with `SmartCompactOptions` interface. All 4 call sites in `index.ts` updated.
- **Silent catch → `console.error(LOG_PREFIX + ...)`** — all 11 I/O catch blocks now log errors with the shared `LOG_PREFIX` constant.
- **`buildToolCallIndex` called once** — was called 4× per extraction (`trackFileOps`, `catalogErrors`, `extractDecisions`, `segmentTopicsHeuristic`). Now built once in `extractStructured` and passed via optional `_tcIdx` parameter.
- **`JSON.stringify` → `extractText`** in synthesize.ts (`estimateChunkTokens`) and explore.ts (`search_conversation`) — avoids serializing metadata, reduces CPU ~15-25%.
- **`loadConfig` stale cache fix** — catch block now sets `_cfg = fallback` so deleted config files don't serve stale cached values.

### Added

- **`SessionType`** type alias — replaces inline `"implementation" | "review" | "debugging" | "discussion"` union across 5+ files.
- **`SessionMessageEntry`** in `types.ts` — was duplicated inline in `core.ts` and `helpers.ts`.
- **Constants**: `LOG_PREFIX`, `MIN_TOKEN_THRESHOLD`, `MAX_EXPLORATION_ROUNDS`, `CONFIG_KEY`, `CONFIG_KEY_ALT`, 11 section name constants (`SECTION_GOAL` etc.).
- **`ToolCallIndex`** type alias in `extraction.ts` for the reusable tool call index.
- **`updatedAt`** field in `CompactionState` — enables proper TTL expiry with backward-compat.
- **`SmartCompactOptions`** interface in `core.ts` — documented API for the main pipeline runner.

## [7.5.0] - 2026-05-17

### Added

- **Redundancy-aware pre-pruning**: New `pruning.ts` module collapses redundant message sequences before compaction — duplicate file reads (keep last), collapsed error chains, agent acknowledgment message removal, long tool output truncation (>800 chars). Reduces compaction input by 15-30%.
- **Topic-level compression budgeting**: `allocateTopicBudgets()` assigns per-topic token allocations based on priority (critical 2x, high 1.5x), error density, recency weighting, and decision count. Assembly prompt includes budget hints per segment.
- **Project context fingerprint**: New `fingerprint.ts` module stores lightweight per-project metadata (language, framework, key directories, known files) across sessions. Compaction uses this for better file verification and context injection.
- **Post-compaction damage detection**: New `damage.ts` module monitors agent behavior after compaction for regression signals — re-reads of compacted files, user complaints, re-questions about compacted topics. Logs damage reports for future analysis.
- **Compaction preview context**: Project fingerprint and pruning stats are shown in notifications before compaction starts.

### Changed

- Single-pass prompt now includes project context from fingerprint.
- `preProcessSummaries` accepts optional `budgetTokens` parameter for topic-level budget allocation.

## [7.4.0] - 2026-05-17

### Added

- **Decision propagation**: Batch summarization now injects active decisions from previous segments into each batch prompt, preventing cross-batch decision amnesia and reducing semantic drift.
- **Deterministic patch**: New `patchDeterministic()` function injects verification gaps directly into the relevant summary sections (files → Files Modified, errors → Critical Context, etc.) without any LLM call.
- **Lazy verification**: Verification scores ≥ 85 skip patching entirely. Scores 75–84 use deterministic patch only. Scores < 75 fall back to LLM patch only if deterministic patch is insufficient.
- **Session-aware prompts**: `SESSION_TYPE_INSTRUCTIONS` map provides session-type-specific focus instructions (debugging, implementation, review, discussion) injected into single-pass synthesis.
- **Immutable Context framing**: Assembly prompt now presents deterministic data as "IMMUTABLE CONTEXT (do not modify)" with explicit rules against fabrication and contradiction.
- **Metrics memory cap**: `_metrics` array capped at 200 entries (pruning to 100 when exceeded) to prevent memory leaks in long-running processes.

### Changed

- **Renamed**: Extension renamed from `semantic-compact` to `pi-smart-compact`. Command changed from `/compact-semantic` to `/smart-compact`. Tool changed from `semantic_compact` to `smart_compact`. Config key changed from `semanticCompact` to `smartCompact`.

- **Token estimation**: Language-aware (Turkish/CE character penalty) and JSON-aware penalty. Per-provider calibration instead of global shared factor to prevent cross-session bleed.
- **Verification path matching**: Replaced basename-only `string.includes()` with path suffix array matching to reduce false positives (e.g., "index" no longer matches every file containing "index").
- **Boundary merging**: LLM boundaries no longer completely override heuristic boundaries. Low-confidence LLM boundaries (confidence < 0.4) are filtered. Remaining LLM boundaries are merged with heuristic boundaries that fill gaps.
- **Constraint mining**: Added Turkish diacritical character variants (önemli, şart, zorunlu, kesinlikle, asla, sakın) and new Turkish pattern categories (prohibition: yapma/kullanma/asla, preference: tercih/isterim/olsun).
- **Keep-boundary token calc**: Uses content text instead of JSON.stringify(message) to avoid metadata overhead in token estimation.

### Added

- **Adaptive exploration gate**: Simple sessions (≤3 topics, ≤1 unresolved errors, ≤2 decisions, ≤2 directory groups) skip Phase 2 exploration entirely, saving 3-8 LLM calls.
- **Tool support cache**: Provider tool support results cached for 30 minutes with TTL-based eviction. Prevents repeated probe calls for known-unsupported providers.

### Fixed

- Constraint regex bug: `önemli` (with ö) now correctly matches alongside `onemli`.
- `calibrateFromResponse` now requires provider parameter to scope calibration per-provider.

## [7.3.1] - 2025-05-16

### Added

- Full EESV pipeline: Extract → Explore → Synthesize → Verify
- Deterministic extraction of files, errors, decisions, constraints, topics
- LLM tool-calling exploration with 6 exploration tools
- Parallel batch synthesis with provider-aware concurrency
- Automated verification with coverage checks and hallucination detection
- Quality score (0-100) and gap patching
- Incremental compaction cache (1hr TTL, delta extraction)
- Live progress overlay and detailed result screen
- Metrics logging (`~/.pi/agent/.cache/compact-metrics.jsonl`)
- Cache-aware LLM calls with session affinity
- Three compression profiles: light, balanced, aggressive

### Changed

- Refactored from single 2200-line file to modular `src/` architecture
- Improved token estimation with provider-specific ratios and EMA calibration
- Added `LlmMessage` and `StructuredExtraction` types replacing `any`

### Fixed

- Tool loop safety (prevents orphaned tool result errors)
- No-op edit detection
- Graceful fallback when models don't support tool calling
