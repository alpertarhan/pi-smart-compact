# Architecture

Maintainer-facing system design for **Smart Compact** (`pi-smart-compact`).
The command is `/smart-compact`, agent tools use `smart_*`, and configuration
lives under `smartCompact`. Branding changes never rename stored paths or
reference formats.

Usage lives in the [user guide](./docs/guide.md), every setting in
[configuration](./docs/configuration.md), and evidence rules in
[evaluation](./docs/evaluation.md). This page explains how the parts fit and
which invariants they must keep. Contributor workflow and the repository map
are in [`CONTRIBUTING.md`](https://github.com/alpertarhan/pi-smart-compact/blob/main/CONTRIBUTING.md).

**Contents:** [product layers](#product-layers) ·
[integration surfaces](#integration-surfaces) ·
[1. context hygiene](#1-context-hygiene) ·
[2. recoverable continuity](#2-recoverable-continuity) ·
[3. block compaction](#3-block-compaction) ·
[4. cross-session memory](#4-optional-cross-session-memory) ·
[state and persistence](#state-caching-and-persistence) ·
[concurrency and safety](#concurrency-and-safety-model) ·
[provider awareness](#provider-awareness) ·
[layer responsibilities](#layer-responsibilities) ·
[host dependency boundary](#host-dependency-boundary) ·
[extending the system](#extending-the-system)

## Product layers

> **Job:** keep the agent's working set useful and quiet, and keep the session
> continuous across research, cleanup, compaction, reload and, optionally,
> later sessions. Compaction and memory are mechanisms, not the product
> boundary.

Prefer cheaper, recoverable operations before lossy compaction when they fit
the task. This is a design preference, not an enforced execution chain: the
features can be selected independently, and memory does not require compaction.

```mermaid
flowchart LR
    H[1. Context hygiene] --> R[2. Recoverable continuity]
    R --> C[3. Block compaction]
    C -. optional .-> M[4. Cross-session memory]
```

| Layer | Question it answers | Main modules | Core invariant |
| --- | --- | --- | --- |
| [1. Context hygiene](#1-context-hygiene) | How do we keep noise out of the working set? | `rtk.ts`, `packages/compact/src/app/tool-artifacts.ts`, `packages/compact/src/app/context-operations.ts` | Preserve protected content and retain retrieval paths for eligible offloaded output |
| [2. Recoverable continuity](#2-recoverable-continuity) | How does removed or old evidence stay reachable on the same branch? | `packages/compact/src/app/register-smart-context-tool.ts`, `packages/compact/src/app/context-evidence.ts`, `packages/compact/src/app/artifact-storage.ts` | Access follows active-branch provenance; the host session log stays authoritative |
| [3. Block compaction](#3-block-compaction) | How do we replace history when pressure demands it? | `packages/compact/src/app/run-smart-compact.ts`, `app/steps/*`, `engine/*` | The block engine checks the final size before staging or applying. |
| [4. Cross-session memory](#4-optional-cross-session-memory) | What should a later session know? | `packages/memory/src/app/memory-backend.ts`, Hindsight and Mnemopi modules | One selected backend; explicit saves follow `requireApproval` |

Quality means retained constraints, trustworthy failure evidence and low
retrieval churn, not merely fewer tokens. There are no recurring
model-visible status prompts, no automatic error deletion, and no destructive
file rollback.

## Design ideas

- **Agentic compaction.** The system may inspect the session through bounded
  tools instead of summarizing a flat transcript.
- **Coverage across the whole conversation.** Important facts can sit anywhere
  in a long history, so an early constraint deserves the same chance to
  survive as the latest error. Deterministic extraction runs over the entire
  compacted prefix, and the block engine reads every batch of it or marks the
  batch as skipped. This is a design intuition, not a sampling algorithm or a
  benchmark result.
- **Block engine (`block/1`, the only engine):** extract facts first, then
  update one structured record of goal, rules, decisions and issues, then
  render it. Old project fingerprint files are untouched but no longer used,
  and there is no switch for another engine.

The engine does not score coverage. Its changes are checked against their
sources, but a compacted summary is not a lossless copy of the history it
replaces; see [measurements](./docs/evaluation.md#block-engine-comparison).

## Integration surfaces

The published package root holds only two entries. [`src/index.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/src/index.ts)
is the compaction entry (`packages/compact`); `src/rtk.ts` is the public `./rtk` export.
Session (`packages/session`) and memory (`packages/memory`) are separate packages, `pi-smart-session` and
`pi-smart-memory`, with their own extension entries; `packages/shared` holds code all three use.

**Package ownership and connection.** Each package registers only its own tools, commands and handlers; none
registers another's. The root registers `smart_compact`, `smart_context` and `smart_tools`.
Tool visibility depends on `toolLoading` and Pi's selection. The root does no session or memory work
on its own: no anchors, recall, receipt tracking or backend checks. Packages
loaded in the same Pi session find each other over Pi's event bus (`pi.events`) and connect only the capabilities
they selected, in either load order, at startup and after `/reload`. Install folders are never scanned and a visible
tool name is not evidence of a loaded package. Loading a package is the opt-in; there is no additional enabled setting.
Handoff without Memory is built locally from the note, anchor, ledger and `pinPaths`. `/smart-compact extensions`
reports each package as not loaded, needing settings, or ready, and never installs or tests a connection.
`bun run release:audit:co-install` loads the extensions in every order and checks that each registers the same
set as when installed alone. A 10.9 or older root, or an earlier release candidate that bundled these features,
must not run next to them.

| Surface | Lifecycle |
| --- | --- |
| `/smart-compact` | Manual command: opens Home in the TUI, prints help otherwise; `run` compacts; see the [command reference](docs/guide.md#command-reference). Bypasses the adaptive pressure gate, not the yield check. |
| `session_before_compact` | Auto hook. Returns or stages a pending summary, or runs under pressure; the durable commit waits for the matching `session_compact`. |
| `session_compact_failed` | Clears extension-owned staged state and records one error or cancellation outcome. |
| `turn_end` | Proposes local context edits before speculative preparation. Pi commits drafts after all handlers run. |
| `agent_settled` | Checks background preparation and requests native `ctx.compact()` at the idle pressure gate; does not commit itself. |
| `session_shutdown` | Cancels speculative work and awaits late preparation plus discard-metric writes; never applies an unconfirmed candidate. |
| `context` | Confirms committed context edits and refreshes the anchor footer; does not mutate session history. |
| `tool_result` | Opt-in early spill of large safe read-only text: verify persistence, then replace content with a preview and reference; errors leave the original result intact. |
| `before_provider_request` | `packages/session/src/app/anchor-cache.ts`: on Anthropic Messages routes, moves one `cache_control` marker to the newest anchor on the branch so the prefix before it stays cacheable while later turns change; inactive when `contextNavigationEnabled` is off. |
| `session_before_tree` / `session_tree` | Own pivots supply the branch summary (carryover) for the exact prepared target; a foreign navigation cancels a queued pivot. Boundaries re-decide lazy tool exposure and refresh the anchor footer. |
| `smart_tools` tool | Registered in every `toolLoading` mode; visible by default only with `toolLoading: "lazy"`, in `eager` only when the user shows it with `/tools`, and hidden in `off`. Agent-callable loader (`packages/compact/src/app/lazy-tools.ts`): `load`/`unload` one tool group (`navigation`, `history`, `memory`, `compaction`), `status`, or `guide` (reads `assets/skills/context-management/SKILL.md` on demand; never injected). |
| `smart_navigation` tool (`pi-smart-session`) | `view`/`recall` anchors, `anchor` this point, or `pivot` to an anchor with required carryover; a pivot terminates the turn and is applied by the host only after the batch settles and revalidation passes. |
| `smart_compact` tool | Agent-callable. Prepares a pending summary; never compacts mid-turn. |
| `smart_context` tool | Session-local checkpoint/rewind, safe trimming, and bounded original-output retrieval via native boundary drafts. |
| `smart_recall` tool (`pi-smart-memory`) | Searches the selected memory backend for this project only. |
| `smart_save_memory` tool (`pi-smart-memory`) | Saves a host-confirmed scrubbed fact through the selected backend, or resolves the exact store named by a target-bound ref. |

`packages/compact/src/app/compaction-delivery.ts` coordinates participating notification extensions
through the optional synchronous `smart-compact:defer-delivery` event. It holds
session-bound FIFO callbacks across manual preparation and native compaction,
then waits for actual host idle or a subsequent run boundary before delivery.
Cancellation waits for the next natural run or successful retry; an automatic
request watchdog can arm idle-checked recovery of its own delivery scope. Failed
callbacks are retained without blocking healthy senders. A UI-only counter and
notices expose waiting state and volatile lifetime. Shutdown discards callbacks
rather than replaying them into another session. Background preparation and tool
staging remain non-blocking. This is not a Pi-wide interception layer: senders must opt
in, and queued callbacks are not durable. See [message delivery](./docs/message-delivery.md).

The table lists the owning surfaces. Other host events support them:
session switch/fork/tree and `model_select` cancel speculative
preparation and queued edits; `session_start` initializes replay, cache,
tool exposure, policy and navigation state;
`before_agent_start` injects the one-shot native continuity bridge;
`message_end` feeds the host prompt-cache ledger;
`cache_warming_decision` records Pi's cache-warming refreshes for the cold-cache check
(see [recoverable trimming](#recoverable-trimming)); the RTK companion uses
`tool_call`.

Tool exposure is owned by `packages/compact/src/app/lazy-tools.ts`. The default `eager` mode keeps
permitted declarations stable from session start. Optional `lazy` exposes
`smart_tools` first; loaded groups reset at `session_start` and `session_tree`,
not `session_compact` (native kept thinking may still bind system/tools).
`off` removes all owned tools while the human UI keeps working. Group
permissions (`agentToolAccess`, memory backend, `contextNavigationEnabled`)
apply in every mode. The exposure removes only its own tools, restores only
what it removed itself, and treats a `/tools` change by the user as final:
hidden tools are never re-shown by a loader request. Before tree navigation
it observes outstanding user choices. After successful navigation it treats
Pi's replay of the destination tool list as session history, not a new user
selection. Artifact offload runs only while `smart_context` is reachable
(active or loadable), so the agent can read back the archived output.

At `session_start`, `packages/shared/src/app/direct-actions.ts` changes the
exposure of `smart_context` and `smart_navigation` to `model-only` in Pi's
codemode `only` mode without activating either tool. Otherwise they remain
script-callable. The `tool_call` hook rejects nested anchor, pivot, checkpoint,
rewind and trim requests before execution: Pi retains only the outer result's
details, call ID and turn termination behavior.

`packages/compact/src/app/smart-compact-policy.ts` keeps agent-tool visibility separate from
automatic compaction. The tool remains registered for immediate re-enable, but
Pi's active-tool set controls whether its schema and guidance reach the agent.
Agent access is tri-state: `inherit` leaves host `/tools` and allowlists in
control, while explicit `enabled`/`disabled` mutate only `smart_compact` and
then report the effective host state. Policy snapshots are custom branch
entries restored on `session_start` and `session_tree`; the manual command is
never gated.

### Presets and readiness

A bare `/smart-compact` starts on Status in the Home menu. Only an explicit action starts a run.
Status loads local state, issues and recent runs first. Metrics defers model capacity planning until requested;
Storage scans session files only on demand. The headless report includes both.

`packages/compact/src/ui/profiles.ts` derives presets from exact persisted flags. Behavior presets
are **Manual only**, **Manual + agent**, **Cleanup only** and **Fully
automatic**; the built-in defaults, which match none of them, are labeled
**Pressure-first (default)**. Fully
automatic selects the `settled` strategy. Presets atomically patch existing
keys; existing settings are never migrated, and branch overrides stay separate.

`packages/compact/src/app/effective-state.ts` gives `status`, the run preflight and the metrics report one local-evidence view. It resolves routes,
reports credential presence without calling `getApiKey`, checks memory backend
prerequisites and reads pure runtime state. It never refreshes OAuth, probes a
provider or server, creates a store or acquires a lease. Pi's effective
auto-compaction setting is not available through the public extension API, so
for `native-hook` that prerequisite is reported as unknown. Memory readiness is
informational: an unready optional backend warns but never blocks compaction.
`packages/compact/src/app/model-feasibility.ts` may disable model rows from a local estimate of the
planned stage requests; it never refreshes credentials.

The result overlay sizes their own viewports from terminal rows,
because Pi renders overlays with `render(width)` and no height. Actions
stay outside scrolling content. Result approval is explicit (`A` only);
technical details are opt-in, while failure and fallback warnings stay
visible.

## 1. Context hygiene

Hygiene keeps the working set small before summarization is needed. It never
calls a model.

### Command hygiene (optional RTK companion)

`src/rtk.ts` is a separate entry point, absent from `pi.extensions`. Setting
`RTK_DISABLED=1` turns the rewrite off; with RTK missing or older than 0.50 it reports once that
rewriting is inactive and commands run unchanged. It
delegates rewrite rules to the external RTK binary and never executes the
original command itself. Eligibility is only bare `git status`, `cargo test`
and `bun test`, tested against RTK 0.50: `bun test` joined after a paired
native/filtered runner check showed exit-code and failure/load-error parity
plus full recall of the filtered output, with one execution; `git diff`, `tsc`
and vitest 5 measured lossy or growing, and `npm test`/`node --test` have no
rule. Arguments, unknown syntax/flags and compound commands pass through.
Missing binary, unknown version, cancellation, session invalidation and CLI
failure all retain the input. The host bash tool keeps execution and result
ownership. No retries or output rewrite hooks are added. Permission hooks must
run after this input mutation. RTK's recall store and retention are not Smart
Compact artifacts and are not covered by its scrubbing.

### Early tool-output artifacts

`artifactOffloadEnabled` defaults to false. `packages/compact/src/app/tool-artifacts.ts` handles
`tool_result` before the next model request, using the shared conservative
read-only allowlist. Nested calls must deliver full results to their caller:
Pi does not retain their recovery details. Errors, images, commands, mutations, unknown tools,
instruction/skill reads, file/symbol read deliveries (`read`, `read_symbol`,
`read_enclosing`, `get_code_snippet`) and the extension's own recovery tool stay inline. File reads
are excluded until read guards can honor actual delivered coverage rather than
the original call's implied full range. Earlier hooks' content is the capture
boundary; no arbitrary full-output path is read. Native details and status are
preserved.

After scrubbing, text of at least a window-scaled floor (2% of the model's window in tokens at four
characters each, clamped to 8,192-65,536 characters; 16,384 when the window is unknown) and at most 2 MiB is content-addressed
in a session-origin directory under `smart-compact-artifacts/`, separate from
disposable caches. Async atomic-write and cross-process lock helpers protect
writes and quota checks. The final file is read back with bounded I/O, size and
SHA-256 verification before a preview is returned. Directory symlinks and file
symlinks/hardlinks are rejected. Storage, cancellation and quota failures are
fail-open for the original result and are never advertised as recoverable
output.

A small `details.smartCompactArtifact` record carries scope/content/preview
hashes, size, tool and source description. Only active-branch provenance
authorizes lookup; a content/preview mismatch or unowned context edit revokes
recovery. Forks may retain their parent reference; they do not duplicate
files. Files are not expired or evicted while refs may exist: 256 files/32 MiB
per origin is a stop-spilling quota, not LRU. Global usage across sessions is
not capped. Explicit cleanup must account for dependent forks; missing evidence
is an error, not a live-file reread. Interrupted writes can leave unreferenced
files charged against that origin's cap. Branch authorization is indexed by
entry ID, not content hash, so byte deduplication cannot overwrite source
provenance. The catalog collapses only repeated (tool, source label, payload
hash) rows; distinct labels share the hash read alias and keep direct entry-ID
retrieval. Foreign edits revoke the affected occurrence, not independent
references. No new on-disk format or migration is involved.

### Recoverable trimming

`packages/compact/src/app/context-operations.ts` plans edits against native
`buildSessionProjection()`. `packages/compact/src/app/register-smart-context-tool.ts` queues one
mutation and returns drafts from `turn_end`, only after a successful
originating tool result, on the same branch, with no competing drafts or
pending user input. The native host owns persistence; there are no mid-tool
session mutations, tree-navigation hacks, or summarizer calls.

For `codemode`, the group check uses the result's `nestedCalls`, not the
script source. Each recorded call must belong to the script, have complete
arguments, succeed and qualify for archival and the requested operation.
Trim admits any nested shell command, as it does for a direct call, because
only the old output goes. Rewind still requires proven read-only commands. Pi stores no child outputs, so the only retrieval ID is the outer
result's entry ID. An unsafe script keeps the whole group.

`requestManualTrim` on that controller backs both `/smart-compact trim` and the
`trim` verb. Queueing performs no model call and forces
no turn, so the next provider request is still sent untrimmed and the queued
edit applies at the next natural completed-turn boundary. A pending return to
an anchor or newer boundary change cancels it with a visible message.

Trimming protects four recent assistant turns and the active checkpoint prefix,
replacing up to 32 old entries of at least 2,048 characters (512 for outputs
a later call edited or re-read in full) with a bounded
reference marker: read-only, shell and `process` `output`/`list` results, old
`ad-process:notification` messages (the marker keeps process name, id, status
and summary), and `agent_mesh` deliveries a later successful `agent_mesh`
`reply` answered by `reply_to` (the marker keeps message id, sender and first
line). Unanswered deliveries, `agent_mesh` tool results and other `process`
actions stay whole. Already-edited entries are not rewritten. Planning is
also tail-aware: eligible outputs are scored along a
prefix-drop frontier (the rewritten cache suffix runs from the first edited
entry to the branch end; `openai-codex` trims are priced as whole-prompt
misses, after 6 of 11 observed ones lost the whole cache), and the largest batch whose first edit still passes
the configured break-even limit wins; without price data the full set is
returned exactly as before. Automatic trimming runs with `contextHygieneEnabled` independently of compaction, or with
the effective `background` strategy, and requires `smart_context` reachable
by the model (`canAutoTrim` checks it like artifact offload does).
`plan` gives an on-demand non-mutating preview. Automatic batches require at
least 16,384 net saved characters and eight assistant turns since the last
owned trim/rewind/compaction; branch history supplies that cooldown across
reloads and forks. At a completed, uncontested turn boundary a ready batch
commits with cause `pressure` only at the compaction gate while no automatic
compaction is due (`autoTrigger` off or `native-hook`; with `settled` or
`background` the compaction requested when the turn settles replaces the
context, so automatic and agent trims are skipped there), or `break-even`
when catalog prices say it pays back within `AUTO_TRIM_BREAK_EVEN_REQUESTS` = 24
requests. Pressure-only timing also requires the early cleanup gate:
in that band, unknown prices or poor payback leave history unchanged. When
the prompt cache has already expired at the boundary, the rewrite is free and
the batch commits with cause `cold`. The shared
`cacheLifetimeMs` uses Pi's longest advertised `promptCache` tier, extended by
observed 1h writes; unknown metadata never permits a cold trim. Model changes
and context epochs do not inherit the old route's clock. A Pi cache-warming
refresh counts as a response for that expiry (`cache_warming_decision`). Unknown prices allow only `pressure` and `cold`. The formula and
drop conditions are in [configuration](./docs/configuration.md);
`packages/compact/src/app/host-cache-ledger.ts` uses the same horizon for estimated rebuild timing;
its labels are temporal observations, not proof of causality. Costs are
catalog-price estimates, not measured cache billing. Manual and agent trims
commit at the next boundary with cause `manual` or `agent`; explicit trim
bypasses batching, not safety. `manual` also covers an early anchor the user
confirmed in Pi's dialog. Standing approval (`requireApproval: false`) waives
only that dialog: the anchor is saved and its cleanup keeps the agent's
pressure and readiness gates. Below the compaction gate an agent trim or anchor
cleanup must also pay back within the break-even limit (unknown prices keep
today's behavior).

A compaction also shortens old output in the part it keeps, under
`contextHygieneEnabled` and with `smart_context` reachable. `planTrimmedWindow`
prices up to 32 of those outputs as their markers, so earlier turns fit in the
same target. The compaction entry lists them in `details.keptTrim`. The
`context_with_system` handler sends the markers in the first request after the
compaction, and `turn_end` stores the same bytes as context edits, so the prompt
cache is written once. Until that first turn ends, Pi's own size estimate still
counts the full output.

Instruction and skill sources stay inline through trim, rewind, artifact
spill and pre-compaction pruning; recovery tool output is not recursively
re-archived. Pre-compaction dedup requires identical text content plus
arguments and no intervening changed observation or unsafe operation.
Unproven status-looking user text is never a deletion signal. Hygiene yields to
an active compaction and staged candidates. Its handler precedes background
observation, and projected edits in the accumulated drafts prevent speculative
work from capturing a stale pre-edit branch. Explicit edits cancel background
work and invalidate the shared pending slot. Context fingerprints and
compaction guards prevent removed evidence from being resurrected.

## 2. Recoverable continuity

Continuity means the session can find what it needs again on the same branch,
across reloads and forks, without copying the transcript to a second store.

### Checkpoint, rewind and archived output

Small `custom` records (`smart-compact-context`, version 1) hold one active
checkpoint and lists of archived output IDs. Status is rebuilt from active
ancestry on demand, including after reload; these records do not enter model
context. A checkpoint captures session/origin IDs and a projected-prefix
fingerprint. New user messages, an intervening compaction or branch summary, or
a changed prefix invalidate it. The agent-written handoff is a bounded
`custom_message`, not an authoritative user instruction or a
verified result. Checkpoint/rewind are explicit research round trips and
are pressure-independent (including unknown usage); automatic cleanup and
agent trim/anchor remain pressure-gated. A second active checkpoint is rejected
at request and commit time. For a pure read-only detour the delivered context
is the unchanged checkpoint prefix plus one report, without another model call.
Only a committed rewind ends the compaction cooldown. After the staged leaf,
the branch must contain the expected edits, report and rewind control record
in order, with no conflicting edit to the protected prefix or the report.
A zero-edit return still needs the report and control record.

A valid checkpoint on the snapshot, including the retained tail, adds a
one-generation interruption notice to Critical Context when space allows.
The renderer fits the scrubbed topic and up to three matched read-only result
references within the reader budget. It copies no result bodies into that note and does not
promote research metadata to the block or the user's goal. The next preview
and reduction omit the old notice from both the projected summary and
previous prose. An independently written summary is not rewritten.
If the checkpoint changes while a summary waits to be applied, drop only
the notice. Reprice before the apply checks: a shorter summary can cost
more tokens at a higher punctuation density. Charge only increases.

The wrap-up measurement tracks one checkpoint started during this run.
It samples eligible tool boundaries at 84% of the actual model window.
A subsequent turn and context on the same leaf count as a continuation,
not proof of model delivery. Only a confirmed rewind or an applied
compaction closes a measured case. The in-memory totals appear only in
the interactive status view; scheduling and prompt construction do not
read them.

A conservative read-only tool allowlist plus shared nested-call normalization
protects side effects. Rewind removes only whole successful, complete,
text-only read exchanges (including supported graph, diagnostic and web tools)
and successful assistant prose after the checkpoint. Owned pressure hints
(written by earlier versions; none are produced now) inside that suffix are
omitted by native custom-entry type, never text matching;
pre-checkpoint hints and unrelated extension messages stay. Namespace lookalikes and
mutating graph operations are not admitted. First-delivery graph source snippets
stay whole for read-before-edit guards, just like native file/symbol reads.
Mixed batches, errors, commands, writes, unknown tools and image results stay
raw. Context edits omit messages in the projection, not in session history. The
mutation cap is 512; no partial rewind is applied when it is exceeded. Files
and processes are untouched.

Reference retrieval is restricted to this extension's branch-local archive
records and original textual tool results or archived custom messages; foreign context edits revoke access
until an owned archive record explicitly re-authorizes it. Assistant reasoning
and arbitrary entries are never exposed. Full text is scrubbed before a bounded
page is sliced, avoiding cross-page credential reconstruction.

### Evidence search

`packages/compact/src/app/context-evidence.ts` unifies native-history refs
and artifact files behind `smart_context`. Source descriptions and bounded
literal search make old evidence discoverable without knowing its ID.
Native-history labels use the shared `extractToolPath` alias rules. Search
checks at most 32 sources/4 Mi characters and returns at most ten
first-per-source matches plus a continuation cursor; no source bodies are
injected just to list them. Read supports character or line selection and a
4096-character response cap. All representations are re-scrubbed in full
before searching or paging. Context, recovery and compaction see only the
stored preview; full files are retrieved only on explicit agent calls.

### Storage inventory

`packages/compact/src/app/artifact-storage.ts` backs the Storage (`s`) view of `/smart-compact status` with a strictly
read-only inventory of the spill store. It streams every `*.jsonl` under the
native sessions root with bounded memory and classifies each origin directory
against two lineage anchors that only Pi maintains: session headers
(`sha256(id)` = owner scope) and `details.smartCompactArtifact.owner`
references that forks copy. Outcomes are `live`, `unreferenced-in-scan`, or
`unknown` when the scan is incomplete. `unreferenced-in-scan` is deliberately
not safe-to-delete: sessions outside the scanned root are undiscoverable, and a
running session can add references after the scan. That is why no `--clean` or
artifact GC exists; `packages/compact/src/ui/storage-report.ts` renders totals, status, bytes and
retention without deletion verbs. Durability tests age real `SessionManager`
artifacts past 20 days by timestamp (deterministic, not a wall-clock soak),
reload and fork through the public consumer, fail closed on missing or tampered
bytes, and hold the per-origin caps without losing earlier evidence.

### Session navigation and apply-time validation

`packages/session/src/app/register-navigation.ts` owns anchors, cross-session recall, pivots, the
anchor footer and the Anthropic anchor cache marker (`packages/session/src/app/anchor-cache.ts`).
`packages/shared/src/app/navigation-data.ts` reads both owned anchors (`custom_message` entries of
type `smart-context-anchor`, plus `smart_navigation` tool results) and legacy
`context` tool anchors; recall scans other sessions' JSONL read-only.

With Session loaded and `contextNavigationEnabled` on, Compact attempts
to post a synthetic anchor after each applied Smart Compact summary.
`packages/compact/src/app/summary-anchor.ts` names it from the goal,
falling back to a readable line or the entry time. Repeated names get
a numeric suffix. The hidden message holds a one-line pointer rather
than repeating the summary in the prompt. Its details keep a bounded
copy for recall and navigation. Lists show the newest two synthetic
anchors; older ones remain addressable by ID.

A later context edit or compaction makes an older synthetic anchor
historical. The handoff and compaction planner skip it when selecting
current evidence. Navigation can still open it.

A targeted `view` reports whether the active branch has entries after the anchor,
excluding the request itself. Only `include_delta` invokes Compact's optional
navigation hook. Compact matches a synthetic anchor to the applied summary
across its UI receipts, then walks consecutive `block/1` generations linked
by `details.blockBaseEntryId`. It counts transitions before their one-generation
tombstones expire. Missing IDs are not supersessions. A missing link, native
boundary or absent Compact returns `unknown`; Session never imports the engine.

Autonomous agent anchors require the shared early pressure gate by default.
An early user-requested anchor uses native `ctx.ui.confirm`: only a literal
host `true` grants a call-local timing exception. The name/summary are scrubbed
before approval, then session epoch, leaf, pending input, permissions and running
work are rechecked. Headless, denied, cancelled or stale approval fails closed.

No tool argument or persistent setting carries this grant. The trusted callback
forwards `userConfirmed` to the existing queue, leaving `manual` false for a tool
call so batch, permission, preparation, origin and signature checks still run.
The single trim is recorded with cause `manual`; future requests inherit nothing.

An anchor requests one safe consolidation through `smart_context`'s existing queue;
only its new region can be trimmed before first replay. Previous anchor and
checkpoint prefixes stay protected. Append-only anchors do not invalidate a
prepared summary; ready/running compaction takes priority over agent cleanup.
Human commands bypass pressure gates, not safety checks. Selective trim/rewind
fail closed if they would change history before retained signed Anthropic
thinking. Byte-identical thinking alone does not preserve its prefix binding.

A human anchor is a `sendMessage` custom message followed by a native label on
that entry; a human pivot navigates to the label so Pi's `custom_message`
handling cannot drop the anchor text. An agent pivot is queued by the tool,
revalidated at `turn_end` (uncontested successful batch, same session, same
leaf, permission unchanged), dispatched at `agent_settled` through a nonce-bound
`/smart-compact` apply command, and supplied to `session_before_tree` as the
branch summary. New input, a session switch, a foreign tree navigation or a
permission change cancels it with a visible notice. While a pivot is queued or
applying, `session_before_compact` returns `{ cancel: true }`, automatic
preparation stops, and both new and queued `smart_context` mutations are
refused; evidence reads keep working. Files, processes and Git state are never
rolled back.

Reader identity and limits are captured before preparation starts.
`revalidatePending` checks that snapshot, the active projected prefix, current
usage/growth, native reserve, response headroom, target and yield for
foreground and background candidates. New compact instructions invalidate old
staged work. Navigation and model events clear speculative, pending and
staged-commit candidates; a generation guard rejects late native-hook work if
invalidation happened during its provider call. Pi remains the apply owner.

### Continuity state across compactions

The newest readable `details.block` on this branch holds the goal, open
issues, constraints and decisions. A newer legacy entry can contribute its
state on upgrade. The project/session/branch snapshot holds loop overrides,
not a second ledger. After native compaction the one-shot continuity handoff
uses current privacy settings both when written and when read back.
Compact projects the same block into a 4,000-character capsule for this
handoff and Session. It fits constraints and decision/response pairs whole
or counts omissions. Compaction anchors and Session handoffs mark truncation
rather than keeping the first half of a decision.
See [state, caching and persistence](#state-caching-and-persistence).

## 3. Block compaction

### Automatic strategies

`autoTrigger` gates every automatic path; with it off, neither `settled` nor
`background` runs, and threshold or overflow requests use Pi's own compactor.
An explicit `/compact` can still consume a tool-staged summary. A successful
native compaction discards that summary; a cancelled one leaves it available.
Hygiene can still run.

- **`native-hook`** is passive. It participates only when Pi starts
  a compaction; its percentage setting is a minimum replacement gate, not a
  scheduler, and Pi auto-compaction must itself be enabled for host-driven
  runs.
- **`settled`** (default, 80% apply gate) applies finite token/percentage, queue, in-flight and
  per-session cooldown guards at idle `agent_settled`, then asks Pi for a
  normal host compaction. Every finished attempt, including callback errors,
  synchronous throws and watchdog expiry, starts the cooldown; late callbacks
  cannot reset it or change a newer request's state. Pi re-enters `session_before_compact`, which reuses an
  already tool-staged summary or runs the selected engine once under the host's signal
  and timeout. `session_compact` stays the only durable commit authority;
  `session_compact_failed` discards the candidate. This keeps proactive
  triggering out of the pending/commit state machine and preserves
  branch-provenance checks. Watchdog expiry is not a host cancellation: a busy
  host is reported as pending without manual-retry advice, and late completion
  remains valid.
- **`background`** (opt-in, `packages/compact/src/app/background-preparation.ts`) snapshots branch,
  model, session, system prompt and usage before asynchronous work. Effective
  tool definitions are fingerprinted and checked again before use. `prepareContextPercent` sets an
  independent early gate with the existing minimum token floor; null preserves
  `applyTokens - clamp(floor(applyTokens * 0.125), 8192, 32000)`. An explicit
  prepare percentage must be below the effective `minContextPercent` apply gate.
  Only pipeline admission is lowered; targets, yield and apply-time safety are
  unchanged. A private pending slot isolates cancellation from foreground
  staging. One task, a ten-minute attempt cooldown and configured `pendingTtlMs`
  (default five minutes) bound speculation. Model/system/tool/config changes, branch navigation, new compaction or
  context edits, switch/shutdown and native compaction invalidate unfinished
  work, and late completion cannot publish after cancellation. Before reuse, a
  content fingerprint proves the captured prefix is unchanged; appended tail
  growth must still satisfy the target, minimum yield and response
  reserve.
- Checkpoint admission checks for existing work both at tool execution
  and at the completed batch. A queued return or checkpoint draft defers
  new speculative starts, not expiry or validation. An active research
  interval ends on rewind, invalidation, idle or 32 completed batches. The
  interval is a scheduling hint, not a lock or a deadline for rewind.

`contextPressure` supplies execution, status and TUI with the same policy window
and early/apply gates (288k/320k for a 400k window at default 80%). Roomy history
stays unchanged unless the prompt cache has already expired. Metadata checkpoints and first-delivery offload
are independent of old-prefix pruning. Cleanup commits before preparation can
snapshot it, and later compaction observes Pi's updated projected usage.

Preparation never waits inside `turn_end`. Proactive application waits for
idle `agent_settled`; an ongoing tool loop relies on Pi's native maintenance
boundary. No boundary draft bypasses the `session_compact` commit protocol. The
native hook falls back normally if speculative work is unavailable. Completed
discarded preparation emits one cost-only record with reason and ready/wait
timing, never an applied outcome. Shutdown cancels and drains tracked work and
writes so late completion cannot lose its accounting on graceful exit.

A short-lived pending compaction is staged in the
[`PendingSlot`](#pending-compaction-slot) and handed to Pi when compaction is
applied.

### Pipeline at a glance

The diagram and eight stages below describe the only engine, `block/1`.

```mermaid
flowchart LR
    A[Active Pi context] --> B[Keep recent tail]
    B --> C[Extract deterministic facts]
    C --> D[Block engine: scan, reduce, render]
    D --> Y{Target + ≥10% yield?}
    Y -- No --> X[Reject; conversation unchanged]
    Y -- Yes --> J[Pending compaction returned to Pi]
```

The orchestrator ([`packages/compact/src/app/run-smart-compact.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/app/run-smart-compact.ts))
threads a typed context through eight stages:

| # | Stage | Module | Transition |
| ---: | --- | --- | --- |
| 1 | prepare | `packages/compact/src/app/steps/prepare.ts` | config + provider caps + budgets; auth remains lazy |
| 2 | window | `packages/compact/src/app/steps/window.ts` | pick the prefix using a calibrated final-summary allowance |
| 3 | recover | `packages/compact/src/app/steps/recover.ts` | drop context-pressure hints and tag custom-message provenance |
| 4 | tier | `packages/compact/src/app/steps/tier.ts` | admission gate + none / light / full pressure label; mode owns strategy |
| 5 | extract | `packages/compact/src/app/steps/extract.ts` | prune, scrub, collect tool evidence and load overrides |
| 6 | engine | `packages/compact/src/engine/run.ts` | block update, render and yield proof |
| 7 | persist | `packages/compact/src/app/steps/persist.ts` | commit side effects after Pi confirms apply |
| 8 | metrics | `packages/compact/src/app/steps/metrics.ts` | success / failure record |

<a id="experimental-block-engine"></a>

### Block engine

Window selection, recovery, pruning and extraction feed the block engine
(V2), which updates a structured record of the goal, constraints, decisions
and issues. There is no other engine and no switch for one.

The persisted `ContinuityBlock` belongs to `packages/shared/src/types.ts`.
The scanner's literal index and the reducer's proposals are transient:
`engine/types.ts` describes them and `engine/block.ts` checks them before
they can change the stored block.

Model selection and execution both use `planWindow` in `engine/plan.ts`.
It drops evidence outside the branch, applies issue overrides and decides
whether two batches can go directly to the reducer. Status checks the
configured trigger (including its automatic call cap), not a manual command
with overrides. It checks each planned request against the model window;
it does not predict spend. Execution reserves space for the reducer and
can skip maps that exceed the remaining token budget.

1. **Read the branch.** `engine/plan.ts` looks backwards for the newest
   readable `details.block` tagged `engine: "block/1"`. State written by
   earlier releases is read as extra facts, not rewritten. Pi summary wrappers
   misclassified as model decisions are filtered on import and when reading
   an existing block. A legacy decision and its response are imported
   together or counted as omitted. The block lives in Pi's compaction
   entry; a separate schema-3 snapshot carries issue overrides,
   not the full record. Status, session handoff and the native continuity
   bridge read the block from there.
2. **Collect evidence.** `engine/scan-window.ts` distinguishes live user text
   from previous summaries and peer requests. Within an assistant preview,
   a `[repeat]` marker can stand for an exact sentence defined earlier in
   that preview. This does not change the stored messages or literal offsets.
   Codemode previews skip output counters. The first and last payload
   lines share a success preview; a warning or error has separate room.
   The reducer keeps the latest results by message index when its fact
   table is full. The scan keeps an operation signature for each matched
   result so a retry can still be checked after the table fills.
   A later success for the same command can close an unpinned issue before
   the model runs. The reducer sees a bounded list of these closures because
   an earlier batch can still describe the work as pending.
3. **Update the record.** A single batch goes straight to the reducer, the
   model call that proposes changes. Two batches can share one call if the
   routes match and the request fits (`singlePassMaxTokens`, which a lowered
   `batchMaxTokens` overrides). Otherwise map calls produce short notes.
   The map provider's concurrency limit bounds in-flight calls within one
   run, not the number of batches. The reducer reads notes in batch order;
   a skipped or failed batch gets a marker, not an invented summary.
   `engine/reduce.ts` records which literal IDs and complete user entries
   it actually sends. A direct transcript can supply a complete turn even
   when the table uses a short reference. Clipping precedes redaction;
   a shorter masked quote does not restore an omitted condition. A map
   span is a locator, not an instruction. With mapped batches the last
   user turn can supply a complete literal. The reducer prompt points back
   to complete user turns by ID, excluding missing sources, bare assent and
   simple file edits. A long list gets a single reminder instead. This
   helps the model look for lasting requirements without copying the turns
   or promoting them to rules. The projected request and the
   actual request price the same full turns. If map output exceeds that
   reservation, the reducer drops optional span references first, then
   whole notes with a marker, never part of a condition.

   `engine/change-resolution.ts` checks proposals against that snapshot
   before `engine/block.ts` applies them. The model distinguishes standing
   requirements from one-off work, and can select an independent sentence
   for a new rule or goal. User decisions and replacements require the
   whole turn. To replace, withdraw or reinstate a user entry, the model
   must cite one later user turn, name the change and quote a distinctive
   subject shared by that turn and the visible entry. When the old choice has a scope, a new one
   must match it, not an exclusion or a redaction marker. A condition
   attached to a replacement of a bare choice stays with the new turn.
   A withdrawal or
   reinstatement must name its target in the same clause as the action.
   In “Withdraw the CSV rule; keep SQLite,” the second clause must match
   a different visible rule. A guessed ID, a split replacement or
   conflicting evidence cannot remove a rule. Rejected fragments cannot
   become instructions just by moving to the goal or progress lists.
   Quotes in history grant no authority.

   A later exact repeat takes precedence over an earlier reversal. The branch
   scan compares the words after Pi's latest edit but before redaction.
   Only IDs and positions are recorded. A masked scope needs a matching
   original turn on this branch; two identical placeholders prove nothing.
   On read, `wholeTurnId` must still match the source on this branch.
   A less restrictive reader keeps an existing mask. A missing source
   removes attribution. If Pi omitted the message or its text contradicts
   the decision, `sourceMismatch` withholds the choice from the reducer,
   summary and capsule until a new whole turn verifies it.
   Neither case lets the model override a user choice. An edited rule
   needs a whole matching turn to restore it. A superseded quote cannot
   supply the carried goal, recent history or Session's recall query.
   The original anchor remains available for historical navigation, but a
   later edit or compaction removes it from new handoffs.
   Verified user decisions share the 2,000-character limit on scrubbed
   rules; model and legacy decisions keep their 300-character limit.
   An explicit change can bring up to 2,000 characters of relevant prior
   decisions into the reducer request, including older and recently closed
   entries. Whitespace-sensitive text uses a JSON string. Matching words
   allocate space, not authority: the old choice and the new instruction
   must both be visible in full. A replacement must identify the old
   object, not just mention it in another edit. The goal cannot repeat
   a shortened decision when the last condition would be lost.
   Only later evidence can close a peer request. A peer reply does not
   prove a fix. A failure can replace one issue with another, but closing
   the issue requires task-specific evidence. Without a stored signature,
   `engine/task-evidence.ts` checks a limited set of named actions against
   the cited call, not an arbitrary success or words from its output.
   A file citation selects a native read, edit or write by action and
   exact path. A successful `codemode` result additionally requires a
   complete batch with ordered child IDs and one matching action. The
   script text is never proof. Redaction in a payload need not hide
   which file changed; redacted identity or scope cannot identify it.
   Counts come from the edit arguments. A contradictory receipt or a
   later failed or ambiguous attempt vetoes the match. File tracking
   remains independent because side effects can outlive a failed script.
   A command signature proves a retry, not a test count. The same lazy
   index checks the latest single-target Bash test result against the
   complete counted claim. A suite or ambiguous filter invalidates earlier
   counts for that runner. A quoted failure remains eligible for resolution
   by a matching retry. Both automatic closure and reducer proposals use
   these checks.
   A failed command cannot establish completion or retire pending work.
   A later unresolved failure of the same operation outweighs an earlier
   success, even if the reducer cites only the pass. Tool names alone
   cannot establish that two scripts did the same work. A later user
   confirmation or a successful retry can resolve the failure. A user
   confirmation must tie a positive result to the task in a complete
   cited turn. A later failure of the same operation overrides it even
   when the reducer omits that failure. A scoped
   retry cannot retire a full-suite plan. The model interprets intent;
   checks for matching subjects, contradictions and scope can reject
   a proposal, not prove its meaning. Shell signatures retain quoted arguments
   and explicit working directories without resolving them against the
   reader's cwd. A redacted command or directory cannot prove a retry.
   Missing calls do not match. Scripts and searches use a fingerprint of
   the arguments, not just a tool name, exception class or directory.
   Unsupported outcomes render as Reported, never Done, including in
   recent history. A match to an open issue by task text or local ticket
   number suppresses the duplicate report. Open Loops can show
   a verification hint if space remains. A match cannot close an issue.
   The engine derives this signal; the reducer cannot assert it.
   A failure resolved by a later retry cannot open an issue on its own. After applying
   changes, only an open issue can supply the blocker. After three
   generations from creation, the reducer and reader see a recheck
   marker instead of treating the report as current. Rewording it
   cannot reset its age. Age alone never closes an issue. The newest cited
   results lead the progress section. An exact task name drops out of pending
   work on closure, not replacement, unless newer evidence or an open issue
   keeps it live. Edit and update share a pending key for the exact path;
   read and write stay distinct. A count proves the plain action, not
   vice versa. A plan alone cannot undo a user dismissal.
   Recognized message and fact citations in model issue and progress
   text use session entry IDs, not the next window's local numbering.
   These labels never add evidence or change a quoted user instruction.
   If an assistant report is the only source for a proposed next step and
   also describes completed work, a later result matching the proposed
   action **and** a newer plan can move it to `details.block.notes`. Its status is
   unknown, not done. Open issues and multiple assignments in the same
   report stay active.
   `domain/continuity.ts` filters recognized one-off grants and temporary
   status from active decisions and goals, including the legacy projection.
   Historical quotes carry no authority. A status claim can produce a
   one-generation recheck note. Only recognized Git status output supplies
   a clean or dirty observation; exit success alone says neither.
   An identical decision keeps its ID and adds the new evidence. The reducer
   can also group equivalent model notes for display. Older entries keep
   their short previews. A group requires complete, unchanged model rules
   or decisions of one kind with matching file and commit references.
   User and peer quotes, pinned entries, issues and choices with rejected
   alternatives stay separate.
   The original entries remain in `details.block`.
4. **Render and commit.** `engine/render.ts` prices the handoff for the
   model that will read it. It keeps pinned issues first, makes room for
   the newest issue and decision that fit, then adds whole user rules.
   User decisions are shown whole or counted as omitted. A decision
   without proof of its user source waits for live rules and open issues.
   At the 30-decision storage limit, pins take precedence, then sourced
   user choices, then model notes. Among otherwise equal entries the oldest
   goes first. A rejected alternative affects display, not eviction.
   The ledger preview also favors sourced choices.
   An oversized decision does not hide shorter choices. Sourced user
   decisions and entries with rejected alternatives precede other model
   notes, newest first within each group. Issues, decisions and older rules
   take turns; a carried issue gives one extra turn to decisions. The
   renderer protects space for a whole user choice before adding more
   rationales. A peer request can precede older model notes, but waits
   for current issues and an affordable user choice. Identical
   rules can share a line. Related rewordings use only the space left after
   open work; rules with different exceptions stay eligible in the first
   pass. Spare room can expand model decision previews in that order without
   displacing user rules or open issues. The renderer counts omissions
   without deleting the stored entries. Open work can borrow from the
   initial 16% path allowance, leaving a 4% path allowance plus reserved
   pins when available. Before spending spare space on history, the
   renderer retries omitted issues in order. A shorter issue can fit past
   a longer one. The scan stops at 20 skipped IDs, the limit of the
   omission notice. The reader prices the whole result, including a retry
   with the first skipped issue, before accepting any extra lines.
   Only then can the modified file list expand, and only if the complete list
   fits. File lists describe the current window. A staged result cannot be
   reused after its base block changes.

The renderer returns counts with its final fit, not a second interpretation
of the Markdown. They travel outside the staged metrics snapshot until a
matching host apply. Old rows and uncommitted candidates contribute no
visibility counts. The engine assigns no coverage score, and its prose can disagree with stored
state; see [measurements and fallback behavior](./docs/evaluation.md#block-engine-comparison).

### The typed stage machine

[`packages/compact/src/app/run-context.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/app/run-context.ts) models the pipeline
context as a state machine of branded intersection types. Each step accepts the
previous stage type and returns the next, so reordering or skipping a step is a
compile-time error:

```text
RcBase
  → PreparedRc      (after prepare)
  → WindowedRc      (after window)
  → RecoveredRc     (after recover)
  → TieredRc        (after tier)
  → ExtractedRc     (after extract)
  → ReducedRc       (after engine)
```

Each stage adds a `_prepared` / `_windowed` / … discriminator that carries the
type-level proof and is checked by `advance()` at runtime. A step mutates its
input and casts it to the next stage (no per-step copy of ~30 fields). The
final alias `RunContext = ReducedRc` lets `applyCompaction` read `rc.details`
with no non-null assertions: the type system proves the engine has run.

### Entry, modes and routing

`packages/compact/src/index.ts` owns host lifecycle wiring (`src/index.ts` only composes the packages). `packages/compact/src/app/register-smart-compact-command.ts`,
`register-smart-compact-tool.ts`, `smart-compact-input.ts` and `model-routing.ts`
validate input, resolve models and route work into `runSmartCompact()`. Before
expensive work, context size is checked against the thresholds in
`packages/shared/src/constants.ts`. Auto and tool runs are skipped while context is small;
manual `/smart-compact` uses an absolute adaptive safety tail rather than a
percentage of large model windows.

`packages/compact/src/app/preflight.ts` builds the decision card from the same config snapshot,
calibrated estimator, adaptive profile, active branch and pure window planner
as execution. It compares exactly Fast, Balanced and Thorough; `M` changes the
summary route and replans all three, and `D` reveals estimator/boundary
details. A plan must meet the tail target and at least 10% projected net
savings before any model call; once Pi has started a compaction
(`hostRequested`), only the savings floor applies. A pending summary for the
same session is reused instead of running the pipeline again. `auto` is a selector, not a fourth
policy (`packages/compact/src/app/mode-policy.ts`): it chooses Fast below 70% or at 85% context and above, and Balanced in between. Legacy `aggressive` maps to Fast. An
automatic run is capped at four model calls and 300 seconds. Detailed
status checks the manual budget separately: if only the smaller automatic
budget makes a batch too large, it warns instead of blocking manual use.
An uncertain usage estimate after a model switch cannot start background
preparation or a model request that the final application check would reject.

Model routes are never inferred from mode. The summary route (the reducer and any single-pass call) defaults to the selected Pi model; `summaryModel` overrides it. The map route (batch notes) defaults to the summary route; `segmentationModel` overrides it. `packages/compact/src/app/stage-auth.ts` checks the summary route first. It checks the map route only for multiple
batches or a retry and reuses the answer for equivalent routes.
The session runtime resolves the actual auth per request, and call metrics
keep the actual route. How routing evidence is gathered is described in
[evaluation](./docs/evaluation.md#provider-routing-evidence).

### Keep window and preprocessing

`packages/compact/src/app/steps/window.ts` reads the selected ancestry via `getBranch()` and passes
it to native `buildSessionProjection()`, never converting raw entries
individually. `contextMessageEntries()` converts that projection with
`convertToLlm()`, keeping source IDs and host-visible custom, branch and
compaction summaries while honoring `context_edit` replacements and omissions.
Intentional edits are marked against raw-log recovery. The active view drives a
content-free `CompactionWindowPlan` from the selected mode budget:

- **hard `toolCall` / `toolResult` guard**: never orphan a result from its call;
- **soft recent-user/checkpoint/topical preferences**: keep raw only when the
  suffix still fits the planned budget;
- **yield contract**: the projected replacement must meet its target and save
  at least 10% after reserving the summary budget. When Pi has started the
  compaction, the target rises to the projected size: a refusal would only
  move the summary to the main model.

A relaxed soft boundary is recorded rather than silently overriding the
target. Long turns may be summarized through their older prefix; a cut inside a
tool exchange either keeps the complete pair within budget or advances past it.
The planner also advances past complete historical exchanges whose tool names
violate the portable provider contract, so model switches cannot expose an
unsendable raw tail. If no provider-safe hard boundary meets the target, tool
runs and background preparation stop before any LLM call. In a compaction Pi
has started, missing the target alone does not return control to Pi's native
compactor; missing the savings floor does. An already-overflowed context is
the exception: measured usage is mapped across active messages and the engine
batches the prefix instead of sending an oversized one-shot prompt. Manual runs use the profile's absolute
adaptive tail, so model-window size cannot turn an explicit command into a
full-context no-op.

Before a manual run that will apply, the command checks Pi's own keep range
when settings are available. If even the tail after the first visible entry
falls short, Pi cannot accept a summary. Dry runs bypass this check. Pi
still decides the actual cut and whether the apply hook runs.

The backup keeps the full pre-prune span. Only after a matching host commit
does it serialize and scrub that span with `serializeConversationText()`,
without the host summarizer's implicit 2,000-character tool-result cap.
Binary attachment archival is outside this text format.

### Extract

`packages/compact/src/utils/extraction.ts` indexes tool calls and collects file
changes, errors and retries from the pruned, scrubbed messages. The scan
reuses this evidence only for those exact messages. A false `isError` flag
cannot turn an error-bearing command result into success.

`engine/scan-window.ts` preserves message provenance. Pi can present an
extension message as a user turn, so projection and recovery retain
`customType`. Peer requests stay attributed to their sender. Injected text,
including a prior summary, cannot supply human rules; a user-requested backup
restore is treated as the user's own transcript.

`packages/compact/src/domain/keywords.ts` supplies the salient-keyword check used by
damage detection.

### Hardening and control surfaces

- **Canonical summary IR** accepts recognized H1/H2/H3 headings outside fenced
  code, preserves Progress subsections, and merges duplicate canonical kinds
  before state mutation.
- **Fine tool semantics** separate read/search/list/mutate/delete/execute.
  Pruning deduplicates only identical idempotent access signatures.
- **Unified token planning** uses a run-bound estimator with bounded
  process-shared provider/model calibration. Reported prompt usage, including
  cache reads and writes, trains the full request estimate for capacity
  checks and dispatch. Once request sizes vary, packing estimates how much
  usage grows with the transcript rather than multiplying fixed overhead
  by its length. Neither estimate reprices the reader's messages or the
  summary allowance, even on the same route. Message prices come from the
  active model's own responses instead: the planner compares the first and last
  prompt measured since the last compaction and raises the price of the text
  between them by at most 1.5×. Without that correction, underpriced tool output
  counts as fixed context and pushes recent turns out of the tail. Without two
  comparable responses from the same model, the default price applies. The planner counts structured
  tool-call arguments, keeps an adaptive recent tail, targets mode-specific
  post-compaction headroom, reserves bounded post-summary state sections,
  clamps every request to the model's advertised output limit, and reconciles
  every request against aggregate prompt/output caps. Missing provider usage is
  estimated conservatively. Tool exchanges stay atomic; oversized result bodies
  are head/tail bounded only for the model prompt, after full deterministic
  extraction.
- **Per-dispatch capacity revalidation** (`packages/compact/src/domain/model-capacity.ts`) never
  compares the whole conversation to a stage model's window: `trackedComplete`
  estimates each actual serialized request, with output clamped to the model's
  limit and Pi-AI's 4,096-token safety margin, and throws an actionable
  `ModelCapacityError` before the provider is contacted. UI feasibility rows are
  advisory snapshots; sizes that only exist after generation rely on this
  runtime guard.
- **Security boundaries** recursively scrub structured messages before host
  serialization or provider calls, redact secret-bearing primitive values, and
  scrub model-visible text. PII scrubbing is opt-in.
  Backups stay unmaterialized until confirmed apply.
- **Policy controls** include exact call/latency budgets,
  default fail-closed manual approval and persisted
  open-loop overrides. A `--focus` topic always steers the summary. Interactive review time is outside the pipeline
  deadline.
- **Release gates** (`bun run gate`, `bun run bench`) cover adversarial parser,
  engine, tool, cache, budget, scrub and damage fixtures plus bounded p95
  regressions for extraction, pruning, summary parsing and path
  matching.

### Model requests from the extension

- Requests made by the extension itself (engine calls) go through the
  requesting session's public model runtime
  (`ctx.modelRegistry.stream`/`streamSimple`, `packages/compact/src/infra/llm-client.ts`), never
  pi-ai's standalone completers. The runtime applies request-time auth and any
  provider registered by another extension with `pi.registerProvider`.
  Smart Compact does not bundle or require a specific OAuth adapter. Stock Pi
  skips `before_provider_request` for these nested requests, so a compatible
  adapter must normalize the final payload inside its own provider while
  preserving caller `onPayload` and `fetch` hooks. Earlier proofs used a patched
  `pi-claude-oauth-adapter` because its published `0.2.2` build relied on the
  skipped hook ([upstream PR #10](https://github.com/minzique/pi-claude-oauth-adapter/pull/10));
  those results do not validate other adapters.
  Caller `apiKey`/`headers` are stripped so an explicit key never bypasses
  stored OAuth; `packages/compact/src/app/stage-auth.ts` is an availability preflight only.

## 4. Optional cross-session memory

This layer is the optional `pi-smart-memory` package. Without it the other packages make no memory request, and handoff stays local.

Memory is exactly one selected backend at a time (`packages/memory/src/app/memory-backend.ts`):
`mnemopi` (default) or `hindsight`. The selected backend is the only store read
or written; no local copy exists and inactive stores are preserved untouched. Hindsight means the user's existing
configured server; nothing installs or starts one. Continuity state, backups and artifact
spill are session mechanisms outside this choice. When `requireApproval` is on,
manual saves require host confirmation of the complete scrubbed content. No
backend receives facts automatically from compactions. A ref with the old `local:`
prefix is refused.

- **Hindsight** (`packages/memory/src/app/hindsight-memory.ts`, `packages/memory/src/infra/hindsight-client.ts`,
  `packages/memory/src/infra/hindsight-receipts.ts`): four fixed routes (retain, status, recall,
  delete one document), no generic request, origin/bank/project-scoped receipts
  that never evict unconfirmed operations. `packages/memory/src/app/hindsight-tracking.ts` performs
  bounded background status reads for accepted/unknown receipts and resumes them
  for the same configured project at session start. Completion messages do not
  wake the agent, respect the compaction delivery gate, and are excluded from
  fact extraction. Tracking never resubmits a retain. Data flow, consent and
  receipt states are in [Hindsight memory backend](./docs/hindsight-memory.md).
- **Mnemopi** is an optional Bun-only dependency, never imported by the Node
  host. `packages/memory/src/app/mnemopi-memory.ts` starts a bounded worker and waits for a
  readiness line after its imports before sending any content over stdin.
  `resolveBunExecutable()` resolves the worker runtime read-only: the
  optional `bun` component installed beside the extension first (manifest bin
  plus a real-file check that rejects the postinstall placeholder), then the
  platform `@oven/*` package, then Bun on PATH (worker accepts 1.3.14+, engine declares 1.4.4+). No shell,
  download or self-install is involved, so missing components fail before a memory
  request; interrupted submitted writes remain uncertain. TypeBox validates both
  IPC directions and persisted engine metadata. Project-isolated files,
  author/kind filters and checked provenance prevent cross-project recall. The
  cross-process lock covers identity lookup and mutation through child exit;
  Mnemopi manages its own SQLite transactions. Stable per-fact engine sessions
  make duplicate saves and metadata-id resolution work without a sidecar index.
  No shared default bank, embeddings, LLM extraction, consolidation, runtime
  model download or silent backend fallback is enabled. The database is
  `<agent dir>/smart-compact-memory/mnemopi/<project>/memory.sqlite` (`mnemopiDataDir` overrides the base
  directory; `<agent dir>` is `~/.pi/agent` or `$PI_CODING_AGENT_DIR`). The worker gets only `PATH`, `HOME`,
  `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP` and `SystemRoot` from the environment and is killed after 10 seconds.
  Resolving a fact by ref deletes it permanently.

`packages/memory/src/infra/memory-ref.ts` supplies opaque backend/id refs with mandatory 96-bit
target digests. Mnemopi refs bind their store path; Hindsight also
binds server, bank, project and document. Resolution compares current target
configuration rather than reading a destination from untrusted input. These are
routing checks, not authorization tokens or remote-content attestations; the
configured host approval policy remains enforced. Mnemopi resolve inspects the stored
fact; Hindsight does not claim its confirmation is a document read. Unknown
retain outcomes, including lost operation status, block remote deletion until
terminal evidence; bounded recall refresh never evicts uncertainty.

## State, caching and persistence

After rendering, `packages/compact/src/domain/yield-gate.ts` measures the
replacement in reader tokens. Missing the original target or the 10% net
saving floor stops a run before staging or apply. `session_before_compact` only stages a
passing candidate (`packages/compact/src/app/compaction-commit-store.ts` holds it between the two
events). After the host emits the matching `session_compact`,
`packages/compact/src/app/steps/persist.ts` commits reusable state, the prepared conversation backup
and success telemetry. Aborted or unconfirmed candidates write none of them.
The UI reports `Applied` only after that correlated commit and warns separately
if any durable side effect was partial. Cost-only discarded-preparation records
cannot commit reusable state, backups or applied evidence.

`packages/compact/src/ui/error-format.ts` turns engine/yield failures into one bounded,
content-free diagnostic and next action. Per-call categories survive in route
metrics even when fallback succeeds; raw errors never enter telemetry. Full
stacks require restarting Pi with `DEBUG=smart-compact`. Manual execution shows
a two-line widget: a colored phase chain plus a phase-specific brief that
says the conversation is unchanged until Apply. Routine info toasts are hidden
unless `verbose`; handled provider, watchdog, batch and reducer
failures switch to deterministic fallback without printing raw messages.
Auto-trigger rejection logs are debug-only, leaving one content-free notice.
At commit, a summary whose `summarySource` is `fallback` gets its own notice
with the first generation fallback and the summary route: info once per session
and route, a warning on every consecutive repeat (counted from the session's
metrics records).
`packages/shared/src/utils/issues.ts` deduplicates user-facing problems once per session.
`reportIssue` emits each problem on the host event bus (`pi.events`) as `smart-compact.issue`; the compact
composition owns dedupe, history and display, and the first owner to see an issue claims it. A package
that runs without an owner on the bus handles its issues through the same module locally.

| Concern | Where | Notes |
| --- | --- | --- |
| Structured handoff | `packages/compact/src/engine/plan.ts` | reads the latest valid block on the active branch; imports legacy state on upgrade |
| Loop overrides | `packages/compact/src/utils/state.ts` | scoped by project, session and branch head; the newest matching ancestor wins |
| Native continuity handoff | `packages/compact/src/app/native-continuity-bridge.ts` | one-shot, bounded, keyed by project + session + branch head |
| Legacy cache cleanup | `packages/compact/src/utils/cache.ts` | prunes old extraction files after seven days; no new files are written |
| Damage detection | `packages/compact/src/utils/damage.ts` | best-effort post-compaction regression signals |

**Retention limits:** pending in-memory compaction `pendingTtlMs` (default 5 min) · token calibration 128 routes ·
loop override and legacy state snapshots 7 d / 64 snapshots ·
remediation hints 7 d · metrics and damage JSONL logs
5 MiB each. Paths sit under the Pi agent directory, `~/.pi/agent` or `$PI_CODING_AGENT_DIR` when set. File locations are
listed in the guide's [storage and privacy](./docs/guide.md#storage-and-privacy)
section.

## Concurrency and safety model

The extension runs alongside other Pi sessions and other extensions.

One session open in two Pi processes at once is not supported; the last process to save its state wins.

### Pending-compaction slot

[`packages/compact/src/app/pending-slot.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/app/pending-slot.ts) is an encapsulated,
host-agnostic state cell (one producer, one consumer, single-threaded event
loop). `consume()` returns a discriminated result:

| `ConsumeResult.kind` | Meaning |
| --- | --- |
| `ok` | fresh payload for this session |
| `empty` | nothing staged |
| `expired` | older than the configured `pendingTtlMs` |
| `mismatch` | a different session has a pending summary |
| `reserved` | the caller does not own this candidate; the slot is left intact |

Pi can wait for idle between `ctx.compact()` and `session_before_compact`.
The hook has no request ID, so `AsyncLocalStorage` carries the session and
run IDs down the manual call's async chain, once. If the approved candidate
expired, was invalidated, or was superseded, the hook cancels that request
rather than substituting another summary. No ID is sent to the model.

Session identity comes from
[`packages/shared/src/infra/session-identity.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/shared/src/infra/session-identity.ts): a real ID when
the host exposes one, otherwise a per-call unforgeable `unresolved:<uuid>`, so
two unresolved sessions never collide. Apply also requires the staged branch
head to be the current head or one of its visible ancestors, so navigation to a
sibling branch cannot consume a stale payload. Payloads fingerprint projected
message IDs and content: append-only growth is allowed, same-ID context edits
invalidate.

### Cancellation deadlines

Automatic compaction combines the host event's `AbortSignal` with its own
deadline through a shared [`ExternalCancellation`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/app/run-smart-compact.ts)
handle. Either source calls `abort()`, and every side-effect gate checks the
shared state before writing or applying. The caller waits for a safe pipeline
unwind; no `Promise.race` hard return can leave work running past the hook
lifecycle. Lazy auth preflight also observes this signal, so a non-cooperative
registry cannot pin the cancelled run's lock. The underlying registry operation
may finish later; its outcome is consumed without caching credentials into the
cancelled stage or allowing staging/apply to resume.

### Filesystem and locks

JSON/text cache writes use [`packages/shared/src/infra/fs.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/shared/src/infra/fs.ts): private
artifact directories are 0700 and files 0600; atomic temp-file + rename
prevents half-truncated readers but does not claim fsync/power-loss
durability. Append/trim operations run asynchronously, yield before
synchronous filesystem work, and hold a `mkdir`-based cross-process lock for
the whole transaction. Lock ownership is reclaimed by atomic rename, never by
deleting a possibly renewed lease in place. Mnemopi manages its own SQLite
transactions (section 4).

The session run lock (`packages/shared/src/app/session-run-lock.ts`) uses file leases reclaimed
when the owning PID dies or, on Linux, belongs to another process (a lease
records its owner's start time). Reclaim has a deliberate, documented TOCTOU window:
two processes reclaiming the same stale lease within milliseconds can, in one
interleaving, unlink the other's fresh lease. A double re-read (token + inode
metadata) narrows but cannot atomically close this without an O_EXCL rename
protocol. The lock is best-effort serialization of a normally single-writer
flow, not a mutual-exclusion guarantee, and the pipeline stays fail-closed when
the lock cannot be acquired.

## Provider awareness

[`packages/shared/src/utils/provider-caps.ts`](./packages/shared/src/utils/provider-caps.ts) keeps a per-provider capability
table (Anthropic, OpenAI, Google, DeepSeek, MiniMax, Xiaomi, Mistral, xAI, …)
with a safe default and fuzzy alias matching for unknowns:

| Capability | Drives |
| --- | --- |
| `maxOutputTokens` | caps batch targets; model completions use the model's limit when it is larger |
| `cacheStrategy` | retention for probes only; map and reducer requests disable retention |
| `timeoutMultiplier` | auto-trigger hard-timeout headroom |
| `concurrencyLimit` | maximum simultaneous map calls per run |
| `tokenRatioEstimate` | token estimation; refined by per-(provider, model) EMA calibration |
| `cacheControl` | documented prompt-cache surface: marker level (message / top-level / implicit / none), selectable TTLs, write/read price multipliers. Drives anchor-cache gating (routes documented to ignore message-level markers are left byte-identical); unverified providers keep current behavior |

Every provider call is raced against one aborting hard deadline, so a
transport that ignores cancellation cannot hold the run lock indefinitely.
Custom Codex endpoints receive `max_output_tokens` through Pi AI's payload
hook. The ChatGPT subscription endpoint rejects every wire output-cap field, so
its deadline is derived from the requested output allowance (15–90 s) and
paired with a visible-output ceiling. A per-call deadline may use the engine's
deterministic fallback while the run stays active. Run-wide timeout or host
cancellation propagates instead: it cannot schedule more model calls,
return a successful dry run, or publish a pending summary. The single run
outcome is `timeout` for the deadline or neutral `cancelled` for a host abort.
The run lock and pending slot are released. Native recovery is the requesting
host's decision, never an implicit fallback promised to manual callers.

### Evaluation and telemetry

[`packages/compact/src/domain/provider-evaluation.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/domain/provider-evaluation.ts)
aggregates call telemetry into per-stage provider route rows.
[`packages/compact/src/domain/telemetry.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/domain/telemetry.ts) maps exceptions to a
content-free failure taxonomy, aggregates schema-v2 quality without IDs or
conversation data. `packages/compact/src/ui/dashboard-insights.ts` computes the metrics report's Data
Confidence heuristic. `scripts/task-eval.ts` and `task-eval-case.ts` pair the
same task across no-compaction, hygiene, block-engine and hybrid stock-Pi sessions;
`scripts/replay-eval.ts` replays recorded sessions under alternative trim
policies and reports estimates only.
Commands, exact decision thresholds and evidence limits are documented once, in
[evaluation](./docs/evaluation.md).

## Dependency injection

[`packages/compact/src/infra/services.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/infra/services.ts) is a per-`runSmartCompact`
service bag. Metrics, budgets, scrubbers and prompt namespaces are isolated per
run. Production shares only bounded provider/model token calibration, which contains no conversation or session data; tests use isolated
stores by default.

| Service | Role |
| --- | --- |
| `clock` | injectable wall clock (deterministic tests) |
| `llm` | LLM client seam (production does not replay failed requests) |
| `metrics` | bounded metrics sink |
| `tokenCalibration` | process-shared bounded per-(provider, model) EMA factors |
| `compactSessionId` | per-run prompt-cache namespace for cacheable probes, not compaction requests |

## Layer responsibilities

### Entry layer

| File | Responsibility |
| --- | --- |
| `src/index.ts` | claims and registers Compact only; each optional extension owns its own entry point |
| `packages/compact/src/index.ts` | host lifecycle hooks (`registerCompact`) |
| `src/rtk.ts` | optional RTK companion entry point (not in `pi.extensions`) |

### Orchestration layer (`packages/*/src/app/`)

| File | Responsibility |
| --- | --- |
| `packages/compact/src/app/run-smart-compact.ts` | top-level pipeline orchestrator |
| `packages/compact/src/app/register-smart-compact-command.ts` | manual command adapter: verb menu, run arguments, trim and the status, undo and settings lists |
| `packages/compact/src/app/register-smart-compact-tool.ts` | bounded agent-tool adapter |
| `packages/compact/src/app/smart-compact-input.ts` | command and tool argument parsing |
| `packages/memory/src/app/register-memory-tools.ts` | project-scoped recall/save-memory adapters |
| `packages/compact/src/app/register-smart-context-tool.ts` | session-control tool and native turn-boundary lifecycle |
| `packages/compact/src/app/context-operations.ts` | pure checkpoint validation, pair-safe edit planning, branch-scoped archived-output access |
| `packages/compact/src/app/tool-artifacts.ts` | safe early tool-output spill, private storage quotas/integrity, branch-owned references |
| `packages/compact/src/app/context-evidence.ts` | common bounded listing/search/read for session output and artifacts, active branch first then loaded lineage |
| `packages/session/src/app/session-handoff.ts` | handoff seed from recorded state only; preview and `ctx.newSession` seeding |
| `packages/compact/src/app/host-cache-ledger.ts` | session-local ledger of Pi's own requests: rebuild detection, cause attribution, cache lifetime |
| `packages/compact/src/app/artifact-storage.ts` | read-only storage inventory and lineage classification |
| `packages/compact/src/app/native-continuity-bridge.ts` | one-shot continuity handoff keyed by project, session and branch head |
| `packages/memory/src/app/memory-backend.ts` | exclusive memory-backend policy, read-only readiness, Mnemopi runtime evidence and Bun resolution |
| `packages/memory/src/app/hindsight-memory.ts` | confirmed Hindsight save/resolve/recall flow and honest outcome reporting |
| `packages/memory/src/app/hindsight-tracking.ts` | bounded, scoped background receipt refresh and non-waking completion updates |
| `packages/memory/src/app/mnemopi-memory.ts` / `packages/memory/src/app/mnemopi-worker.ts` / `mnemopi-protocol.ts` | Node-safe optional Bun engine, project-isolated confirmed memory and validated bounded IPC |
| `packages/compact/src/app/effective-state.ts` | shared local-only readiness, effective policy and runtime-state view |
| `packages/compact/src/app/model-feasibility.ts` | lazy local estimate of planned stage requests for model rows |
| `packages/compact/src/app/lazy-tools.ts` | tool exposure: on-demand groups, eager and off modes, user `/tools` precedence, reachability for offload |
| `packages/session/src/app/register-navigation.ts` | anchors, recall, queued/revalidated pivots, footer status and the `smart_navigation` tool |
| `packages/session/src/app/anchor-cache.ts` | Anthropic prompt-cache marker on the newest anchor |
| `packages/compact/src/app/model-routing.ts` | stage model resolution and explicit-model precedence |
| `packages/compact/src/app/stage-auth.ts` | per-stage credential availability preflight; the session runtime resolves auth per request |
| `packages/compact/src/app/smart-compact-policy.ts` | branch-scoped agent visibility and auto-trigger policy; owns active-tool updates |
| `packages/compact/src/app/preflight.ts` | shared deterministic preparation for preview and real run |
| `packages/compact/src/app/run-context.ts` | typed stage chain (`RcBase → … → ReducedRc`) |
| `packages/compact/src/app/mode-policy.ts` | Auto selector and finite Fast/Balanced/Thorough policies; legacy Aggressive maps to Fast |
| `packages/compact/src/app/pending-slot.ts` | encapsulated pending-compaction state cell |
| `packages/compact/src/app/compaction-commit-store.ts` | holds summaries between `session_before_compact` and `session_compact` |
| `packages/compact/src/app/compaction-delivery.ts` | opt-in `smart-compact:defer-delivery` gate: FIFO callbacks held across compaction |
| `packages/compact/src/app/summary-anchor.ts` | name the compaction anchor and count changes across linked blocks |
| `packages/compact/src/app/settled-auto-trigger.ts` | guarded proactive host compact requests; no engine or pending-state ownership |
| `packages/compact/src/app/background-preparation.ts` | early snapshots, invalidation, validated handoff, discard accounting and shutdown drain |
| `packages/compact/src/app/steps/prepare.ts` | resolve config, provider caps, budgets and cancellation |
| `packages/compact/src/app/steps/window.ts` | pick the prefix using calibrated final-summary and post-processing bounds |
| `packages/compact/src/app/steps/recover.ts` | drop context-pressure hints and tag custom-message provenance |
| `packages/compact/src/app/steps/tier.ts` | admission gate + context-pressure label; modes own execution depth |
| `packages/compact/src/app/steps/extract.ts` | pruning, tool evidence and deferred backup |
| `packages/compact/src/app/steps/persist.ts` | persist confirmed compaction effects |
| `packages/compact/src/app/steps/metrics.ts` | record success / failure metrics |

### Domain layer (`packages/compact/src/domain/`)

Pure semantics: no I/O, no async, no globals.

| File | Responsibility |
| --- | --- |
| `packages/compact/src/domain/summary-parse.ts` | parse canonical H1/H2/H3 sections and merge duplicates |
| `packages/compact/src/domain/continuity.ts` | classify one-off approvals, transient observations and decision priority |
| `packages/compact/src/domain/tool-semantics.ts` | classify operations, including nested calls, and identify file paths for cleanup and completion checks |
| `packages/compact/src/domain/compaction-usage.ts` | applied run's provider usage in Pi's `Usage` shape, priced per route |
| `packages/compact/src/domain/keywords.ts` | salient-keyword extraction for damage detection |
| `packages/compact/src/domain/model-capacity.ts` | per-request output clamping and capacity reasons |
| `packages/compact/src/domain/yield-gate.ts` | final yield proof |
| `packages/compact/src/domain/error-classes.ts` | `YieldGateError`, `ModelCapacityError` and failure formatting |
| `packages/compact/src/domain/provider-evaluation.ts` | route telemetry aggregation |
| `packages/compact/src/domain/telemetry.ts` | privacy-safe aggregates and failure taxonomy |

### Infrastructure layer (`packages/*/src/infra/`)

All external-world interaction.

| File | Responsibility |
| --- | --- |
| `packages/compact/src/infra/clock.ts` | injectable wall clock |
| `packages/compact/src/infra/llm-client.ts` | LLM seam over the session's public model runtime, custom-Codex wire cap, ChatGPT Codex stream watchdog |
| `packages/compact/src/infra/services.ts` | per-run services container |
| `packages/compact/src/infra/ai-messages.ts` | validated message upcasts and recursive pre-serialization redaction |
| `packages/memory/src/infra/hindsight-client.ts` | four fixed Hindsight routes; no generic request |
| `packages/memory/src/infra/hindsight-receipts.ts` | origin/bank/project-scoped submission receipts; never evicts unconfirmed ones |
| `packages/shared/src/infra/optional-components.ts` | read-only presence checks and exact install commands for optional peers (Mnemopi, Bun); no shell or network |
| `packages/memory/src/infra/memory-ref.ts` | opaque backend/id refs and target-binding checks |

### Utility layer (`packages/compact/src/utils/`)

| File | Responsibility |
| --- | --- |
| `packages/compact/src/utils/extraction.ts` | tool evidence, retry results and turn classification |
| `packages/compact/src/utils/pruning.ts` | redundancy removal on the message list |
| `packages/compact/src/utils/state.ts` | branch-scoped overrides and legacy snapshots |
| `packages/compact/src/utils/helpers.ts` | compaction boundaries and previous summary context |
| `packages/compact/src/utils/backups.ts` | backup persistence, listing and restore message construction |
| `packages/compact/src/utils/cache.ts` | call and metrics exports, legacy cache cleanup |
| `packages/compact/src/utils/damage.ts` | post-compaction regression signals + remediation hints |
| `packages/compact/src/utils/file-ref-detect.ts` | fabricated file-reference detection (SemVer-rejecting) |

### UI layer (`packages/*/src/ui/`)

| File | Responsibility |
| --- | --- |
| `packages/compact/src/ui/profiles.ts` | presets derived from exact persisted flags; model feasibility snapshot type |
| `packages/compact/src/ui/overlays.ts` | phase progress, result screen and approval review |
| `packages/compact/src/ui/storage-report.ts` | read-only storage inventory rendering; no deletion verbs |
| `packages/session/src/ui/anchor-list.ts` | anchors list: browse, return with carryover and consent, mark a point, search all projects |
| `packages/compact/src/ui/backup-overlays.ts` | undo list and backup viewer |
| `packages/session/src/ui/handoff-overlay.ts` | handoff on Pi's dialogs: optional note, the whole seed in the viewer, Go back or open |
| `packages/compact/src/ui/home.ts` | TUI menu and context usage |
| `packages/compact/src/ui/status-list.ts` | status, editable open issues and on-demand metrics and storage viewers |
| `packages/compact/src/ui/settings-overlay.ts` | grouped settings, named values, dependency rules, branch overrides, presets, read-only retention rows; `Exp ·` prefixes experimental rows |
| `packages/compact/src/ui/settings-complex.ts` | input, model and profile-budget rows with inline validation |
| `packages/compact/src/ui/error-format.ts` | one-line failure text with the scrubbed first provider error line |
| `packages/compact/src/ui/dashboard-insights.ts` | Data Confidence, quality/provider drilldowns |
| `packages/compact/src/ui/metrics-report.ts` | text metrics report |
| `packages/compact/src/ui/message-renderers.ts` | plain transcript rows for memory-status and anchor custom messages |

### Shared source (`packages/shared/src/`)

Unpublished source shared by the packages, organized like the compact package. It has no
package of its own: the build bundles it into the root `dist` through relative imports,
and its declarations are emitted under `dist/packages/shared/src/`. Files here import
only each other and external packages.

| File | Responsibility |
| --- | --- |
| `constants.ts` | version, thresholds, prompts, config keys |
| `types.ts` | shared types and discriminated unions |
| `app/session-lineage.ts` | read-only `parentSession` traversal using each handoff's recorded source branch (depth, size and cycle bounds) |
| `app/navigation-data.ts` / `navigation-types.ts` | anchor and recall data over owned and legacy `context` anchors; read-only session scans |
| `app/context-guide.ts` | on-demand read of the context-management guide |
| `app/session-run-lock.ts` | same-session serialization plus process-global file lease |
| `domain/summary-schema.ts` | canonical section kinds + heading classification |
| `domain/scrub.ts` | pure secret/PII redaction primitives and run-scoped scrubber |
| `infra/fs.ts` | atomic writes, advisory locks, yielding async append/trim |
| `infra/paths.ts` | canonical cache/session/backup paths |
| `infra/git.ts` | cached git-root discovery |
| `infra/co-install.ts` | surface claims between co-installed extensions |
| `app/extensions.ts` | links the currently loaded packages over the host event bus |
| `infra/string-enum.ts` | string-enum schema helper typed with TypeBox |
| `infra/session-identity.ts` | session-ID resolution with opaque `unresolved:` fallback |
| `utils/config.ts` | validated config loading and mtime-keyed cache |
| `utils/fingerprint.ts` | project ID derivation from cwd and git root |
| `utils/tokens.ts` | per-(provider, model) token estimation with EMA calibration |
| `utils/type-guards.ts` | runtime validators for cross-version compatibility |
| `utils/logger.ts` | debug-only trace shim |
| `utils/issues.ts` | user-facing problem reporting: once-per-session dedupe, scrubbed one-line messages, recent-issue history |
| `utils/lru.ts` | small bounded LRU primitive |
| `utils/text.ts` | control-character detection and text bounding helpers |
| `ui/rule.ts` / `ui/scroll.ts` / `ui/text-panel.ts` | horizontal rule, scroll state and scrollable read-only text panel |
| `ui/tool-rows.ts` | pure renderers for tool rows |
| `ui/settings-list.ts` | settings list with per-row `r` reset and dimmed inactive rows |

## Host dependency boundary

Pi core modules are host-supplied peers requiring 1.6.1+; `typebox` is a
wildcard peer. Neither is bundled. Development dependencies pin Pi 1.10.0;
`bun run compat:pi latest` and `bun run compat:pi 1.6.1` check the current
release and the minimum supported API in isolated workspaces. The optional Mnemopi engine stays external to
the bundles.

## Design principles

- Prefer hygiene and recoverable references over summarization.
- Deterministic extraction before any model call.
- Exact file lists and error context; hallucinated file-reference
  detection.
- Carry issues, decisions and constraints across compactions.
- Tool-driven compaction never compacts mid-turn; the host owns apply.
- Keep file references attributable even when the handoff must omit some paths.
- The recent tail stays live outside the compacted region.
- Memory is confined to one selected backend; explicit saves follow `requireApproval`
  (host confirmation by default), and no backend receives facts automatically.

## Extending the system

Prefer this order:

1. avoid the noise or keep it recoverable before summarizing it;
2. extract more deterministic signal;
3. keep engine prompts structured and bounded;
4. check proposed changes against sources before increasing model dependence;
5. update tests and docs in the same change.
