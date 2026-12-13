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
[3. verified compaction](#3-verified-compaction) ·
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
    R --> C[3. Verified compaction]
    C -. optional .-> M[4. Cross-session memory]
```

| Layer | Question it answers | Main modules | Core invariant |
| --- | --- | --- | --- |
| [1. Context hygiene](#1-context-hygiene) | How do we keep noise out of the working set? | `rtk.ts`, `packages/compact/src/app/tool-artifacts.ts`, `packages/compact/src/app/context-operations.ts` | Preserve protected content and retain retrieval paths for eligible offloaded output |
| [2. Recoverable continuity](#2-recoverable-continuity) | How does removed or old evidence stay reachable on the same branch? | `packages/compact/src/app/register-smart-context-tool.ts`, `packages/compact/src/app/context-evidence.ts`, `packages/compact/src/app/artifact-storage.ts` | Access follows active-branch provenance; the host session log stays authoritative |
| [3. Verified compaction](#3-verified-compaction) | How do we replace history when pressure demands it? | `packages/compact/src/app/run-smart-compact.ts`, `app/steps/*`, `phases/*`, `engine/*` | EESV verifies coverage by default. Both engines check the final size before staging or applying. |
| [4. Cross-session memory](#4-optional-cross-session-memory) | What should a later session know? | `packages/memory/src/app/memory-backend.ts`, Hindsight and Mnemopi modules | One selected backend; explicit saves follow `requireApproval` |

Quality means retained constraints, trustworthy failure evidence and low
retrieval churn, not merely fewer tokens. There are no recurring
model-visible status prompts, no automatic error deletion, and no destructive
file rollback.

## Design ideas

- **Agentic compaction.** The system may inspect the session through bounded
  tools instead of summarizing a flat transcript.
- **Coverage across the whole conversation.** A design intuition borrowed from
  Greg Kamradt's public work on semantic chunking and long-context retrieval:
  important facts can sit anywhere in a long history, so an early constraint
  or a mid-session decision deserves the same chance to survive as the latest
  error. In this codebase that intuition shows up as deterministic extraction
  over the entire compacted prefix, topic-aware segmentation before
  hierarchical synthesis, and verification against the extracted facts
  regardless of where they occurred. It is not a formal sampling algorithm or
  benchmark result, and it is not a claim about how Pi's own compactor
  selects content.
- **EESV (default):** Extract, Explore, Synthesize, Verify. Facts first,
  synthesis second, verification last.

Verification measures coverage of deterministic facts, structure and grounded
claims. It is a strong regression guard, not proof of semantic truth, and a
compacted summary is not a lossless copy of the history it replaces.

## Integration surfaces

The published package root holds only two entries. [`src/index.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/src/index.ts)
is the 26-line composition entry: it calls `registerCompact` from `packages/compact` and passes it the
session and memory register functions, so every surface below registers in one fixed order (compact, session, memory).
`src/rtk.ts` is the public `./rtk` export. The application lives in `packages/compact`, `packages/session`,
`packages/memory` and `packages/shared`.

**Co-install claims.** Each surface (`compact`, `session`, `memory`) is registered by exactly one
extension: every entry claims surfaces via `smart-compact.claim` on `pi.events`
(`packages/shared/src/infra/co-install.ts`), and the first loader wins. The root claims `compact`
before `session` and `memory`. `bun run release:audit:co-install` loads the extensions in every
order and checks each surface is registered once.

| Surface | Lifecycle |
| --- | --- |
| `/smart-compact` | Manual command: prints the five-verb menu (`run`, `status`, `undo`, `settings`, `handoff`); `run` compacts; see the [command reference](docs/guide.md#command-reference). Bypasses the adaptive pressure gate, not yield or verification gates. |
| `session_before_compact` | Auto hook. Returns or stages a pending summary, or runs under pressure; the durable commit waits for the matching `session_compact`. |
| `session_compact_failed` | Clears extension-owned staged state and records one error or cancellation outcome. |
| `turn_end` | Commits queued local context edits first; background mode tries bounded trimming before non-blocking speculative preparation. |
| `agent_settled` | Checks background preparation and requests native `ctx.compact()` at the idle pressure gate; does not commit itself. |
| `session_shutdown` | Cancels speculative work and awaits late preparation plus discard-metric writes; never applies an unconfirmed candidate. |
| `context` | Confirms committed context edits and refreshes the anchor footer; does not mutate session history. |
| `tool_result` | Opt-in early spill of large safe read-only text: verify persistence, then replace content with a preview and reference; errors leave the original result intact. |
| `before_provider_request` | `packages/session/src/app/anchor-cache.ts`: on Anthropic Messages routes, moves one `cache_control` marker to the newest anchor on the branch so the prefix before it stays cacheable while later turns change; inactive when `contextNavigationEnabled` is off. |
| `session_before_tree` / `session_tree` | Own pivots supply the branch summary (carryover) for the exact prepared target; a foreign navigation cancels a queued pivot. Boundaries re-decide lazy tool exposure and refresh the anchor footer. |
| `smart_tools` tool | Agent-callable loader (`packages/compact/src/app/lazy-tools.ts`): `load`/`unload` one tool group (`navigation`, `history`, `memory`, `compaction`), `status`, or `guide` (reads `assets/skills/context-management/SKILL.md` on demand; never injected). |
| `smart_navigation` tool | `view`/`recall` anchors, `anchor` this point, or `pivot` to an anchor with required carryover; a pivot terminates the turn and is applied by the host only after the batch settles and revalidation passes. |
| `smart_compact` tool | Agent-callable. Prepares a pending summary; never compacts mid-turn. |
| `smart_context` tool | Session-local checkpoint/rewind, safe trimming, and bounded original-output retrieval via native boundary drafts. |
| `smart_recall` tool | Searches the selected memory backend for this project only. |
| `smart_save_memory` tool | Saves a host-confirmed scrubbed fact through the selected backend, or resolves the exact store named by a target-bound ref. |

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
hidden tools are never re-shown by a loader request. Artifact offload runs
only while `smart_context` is reachable (active or loadable), so an archived
output can always be read back by the agent that lost it.

`packages/compact/src/app/smart-compact-policy.ts` keeps agent-tool visibility separate from
automatic compaction. The tool remains registered for immediate re-enable, but
Pi's active-tool set controls whether its schema and guidance reach the agent.
Agent access is tri-state: `inherit` leaves host `/tools` and allowlists in
control, while explicit `enabled`/`disabled` mutate only `smart_compact` and
then report the effective host state. Policy snapshots are custom branch
entries restored on `session_start` and `session_tree`; the manual command is
never gated.

### Presets and readiness

A bare `/smart-compact` prints the five-verb menu and starts nothing; `run` compacts with the configured defaults. `status` is one list over state, open issues, recent runs and storage.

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
technical details are opt-in, while verification and fallback warnings stay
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
read-only allowlist. Errors, images, commands, mutations, unknown tools,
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
`custom_message`, not an authoritative user instruction or an EESV
verification result. Checkpoint/rewind are explicit research round trips and
are pressure-independent (including unknown usage); automatic cleanup and
agent trim/anchor remain pressure-gated. A second active checkpoint is rejected
at request and commit time. For a pure read-only detour the delivered context
is the unchanged checkpoint prefix plus one report, without another model call.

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

`packages/compact/src/app/artifact-storage.ts` backs the storage inventory in the `m` report of `/smart-compact status` with a strictly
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

Every applied compaction also posts a synthetic anchor named `compaction: <first line of the summary>`
(`packages/compact/src/app/summary-anchor.ts`, posted after the commit when `contextNavigationEnabled`
is on). It is not shown in the transcript and carries only a one-line pointer, because the summary is already in context; it serves as a recall surface
and pivot target for the post-compaction branch, and only the newest two are listed in views.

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

After a confirmed EESV compaction, `packages/compact/src/utils/state.ts` carries structured state
forward: open loops, a continuity ledger in which prior facts persist until
positive resolution evidence or an explicit override, non-destructive goal
breadcrumbs, and a "Changes Since Last Compaction" delta. Snapshots are scoped
to project, session and branch head; see
[state, caching and persistence](#state-caching-and-persistence).

Same-question decisions keep the latest non-empty answered record, including
its provenance; an unanswered re-ask does not erase the prior answer. Fallback,
verification and state merging share this selection rule. Automatic constraint
retirement uses bounded recognition of explicit releases, not general
natural-language entailment: question, report and denial forms are not grants.

## 3. Verified compaction

### Automatic strategies

`autoTrigger` gates every automatic path; with it off, neither `settled` nor
`background` runs and the native hook does not replace Pi's summaries. Pi's own
compactor is not affected. Hygiene can still run.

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
  growth must still satisfy the verified target, minimum yield and response
  reserve.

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

The diagram and ten stages below describe the default EESV path. The
[experimental block engine](#experimental-block-engine) replaces stages 6–8.

```mermaid
flowchart LR
    A[Active Pi context] --> B[Keep recent tail]
    B --> C[Extract deterministic facts]
    C --> D{Complex enough?}
    D -- No --> E[Single-pass synthesis]
    D -- Yes --> F[Explore + segment]
    F --> G[Chunked synthesis]
    E --> H[Verify + repair]
    G --> H
    H --> I[Open loops + delta + state]
    I --> Y{Target + ≥10% yield?}
    Y -- No --> X[Reject; conversation unchanged]
    Y -- Yes --> J[Pending compaction returned to Pi]
```

The orchestrator ([`packages/compact/src/app/run-smart-compact.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/app/run-smart-compact.ts))
threads a typed context through ten stages:

| # | Stage | Module | Transition |
| ---: | --- | --- | --- |
| 1 | prepare | `packages/compact/src/app/steps/prepare.ts` | config + provider caps + budgets; auth remains lazy |
| 2 | window | `packages/compact/src/app/steps/window.ts` | pick the prefix using a calibrated final-summary allowance |
| 3 | recover | `packages/compact/src/app/steps/recover.ts` | drop context-pressure hints and tag custom-message provenance |
| 4 | tier | `packages/compact/src/app/steps/tier.ts` | admission gate + none / light / full pressure label; mode owns strategy |
| 5 | extract | `packages/compact/src/app/steps/extract.ts` | prune + deterministic extraction + cache |
| 6 | synthesize | `packages/compact/src/app/steps/synthesize.ts` | single-pass or EESV |
| 7 | verify | `packages/compact/src/app/steps/verify.ts` | structural verify + repair; high-risk outcomes require successful tool evidence |
| 8 | state | `packages/compact/src/app/steps/state.ts` + `packages/compact/src/domain/yield-gate.ts` | state/open loops/resolved history/delta + final yield proof |
| 9 | persist | `packages/compact/src/app/steps/persist.ts` | stage pending, apply compaction |
| 10 | metrics | `packages/compact/src/app/steps/metrics.ts` | success / failure record |

### Experimental block engine

The [internal switch](./docs/configuration.md#experimental-block-engine)
selects the block engine (V2). Both paths share window selection, recovery,
pruning and extraction. The block engine updates a structured record of the
goal, constraints, decisions and issues.

1. **Read the branch.** `engine/run.ts` looks backwards for the newest
   readable `details.block` tagged `engine: "block/1"`. A newer legacy state
   can supply additional facts. The block lives in Pi's compaction entry;
   a separate schema-3 snapshot carries issue overrides, not the full record.
   Status, session handoff and the native continuity bridge can read the block
   even with the switch off. A newer legacy state takes precedence there.
2. **Collect evidence.** `engine/scan-window.ts` distinguishes live user text
   from previous summaries and peer requests. Within an assistant preview,
   a `[repeat]` marker can stand for an exact sentence defined earlier in
   that preview. This does not change the stored messages or literal offsets.
   A later success for the same command can close an unpinned issue before
   the model runs. The reducer sees a bounded list of these closures because
   an earlier batch can still describe the work as pending.
3. **Update the record.** A single batch goes straight to the reducer, the
   model call that proposes changes. Two batches can share one call if the
   routes match and the request fits. Otherwise map calls produce short notes;
   a skipped or failed batch gets a marker, not an invented summary.
   `engine/block.ts` checks each proposed change against its sources. Quoting a
   rule in the history does not make it active. A peer reply is not evidence
   that a reported technical problem was fixed.
4. **Render and commit.** `engine/render.ts` prices the handoff for the
   model that will read it. It keeps pinned issues first, makes room for
   the newest issue and decision, then fits whole active rules. Remaining
   issues and decisions take turns. The renderer counts omissions without
   deleting the stored entries. History uses spare space. Only then can the
   modified file list expand, and only if the complete list fits. File lists
   describe the current window. The same yield, review and commit rules
   apply. A staged result cannot be reused after its base block changes.

These modules live under `packages/compact/src/`. The block engine does not
run the EESV verifier. Its prose can disagree with stored state; see
[measurements and fallback behavior](./docs/evaluation.md#block-engine-comparison).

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
  → SynthesizedRc   (after synthesize)
  → VerifiedRc      (after verify)
  → StatedRc        (after state)
```

Each stage adds a `_prepared` / `_windowed` / … discriminator that carries the
type-level proof and is checked by `advance()` at runtime. A step mutates its
input and casts it to the next stage (no per-step copy of ~30 fields). The
final alias `RunContext = StatedRc` lets `applyCompaction` read `rc.details`
with no non-null assertions: the type system proves `buildState` has run.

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
savings before any model call. A pending summary for the same session is reused
instead of running the pipeline again. `auto` is a selector, not a fourth
policy (`packages/compact/src/app/mode-policy.ts`): it chooses one of the three from context pressure
and deterministic extraction risk (Fast at 85% context or more; otherwise a risk score of 12 or more
chooses Thorough, 3 or less Fast, anything between Balanced). Legacy `aggressive` maps to Fast. An
automatic run is capped at four model calls and 300 seconds.

Model routes are stage-specific and never inferred from mode. With no explicit
configuration, Explore, Synthesize and Verify use the selected Pi model;
`segmentationModel`, `summaryModel` and `verificationModel` override them
independently. `packages/compact/src/app/stage-auth.ts` checks credential availability just before
each stage's first network call and reuses the answer for equivalent routes;
the session runtime resolves the actual auth per request, and call metrics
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
  at least 10% after reserving the summary budget.

A relaxed soft boundary is recorded rather than silently overriding the
target. Long turns may be summarized through their older prefix; a cut inside a
tool exchange either keeps the complete pair within budget or advances past it.
The planner also advances past complete historical exchanges whose tool names
violate the portable provider contract, so model switches cannot expose an
unsendable raw tail. If no provider-safe hard boundary meets the target,
automatic and tool runs normally return control to Pi's native compactor before
any LLM call. An already-overflowed context is the exception: measured usage is
mapped across active messages and EESV keeps chunked recovery instead of
sending an oversized one-shot prompt. Manual runs use the profile's absolute
adaptive tail, so model-window size cannot turn an explicit command into a
full-context no-op.

Before summarization the pipeline keeps a deferred reference to the recovered
pre-prune messages, prunes redundant messages, loads prior continuity, checks
the extraction cache and loads the project fingerprint. Synthesis and backup
text use `serializeConversationText()` without the host summarizer's implicit
2,000-character tool-result cap. Structural and text redaction stay enforced;
binary attachment archival is outside this format. The backup is materialized
and written atomically only after the matching native compaction is confirmed.

### Extract

[`packages/compact/src/utils/extraction.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/utils/extraction.ts). Zero LLM calls.
Deterministically pulls modified/read/deleted files, tool and bash-like errors,
retry/resolution signals, explicit and implicit decisions, constraints and
preferences, heuristic topic segments, timeline events, the main goal and open
loops across the whole compacted prefix. This is the ground truth that
synthesis and verification trust. Goal, constraints, implicit decisions,
recent user requests, open loops and constraint releases come only from human
turns: Pi presents `custom_message` entries (peer requests, injected rule sets,
rewind handoffs) as user turns, so their `customType` is carried through
projection and recovery; text without provenance falls back to harness-text
patterns. LLM transcripts and explore views label them
`[Extension message: <type>]` instead of `[User]`, and the shared system prompt
forbids recording them as user goals, constraints, preferences or decisions.
Restored backups (`smart-compact-restore`) are the user's own transcript and
stay user turns. Carried facts (a previous summary's constraints, saved
constraints, implicit decisions and loops) have no provenance; one that equals,
whole, a line or bounded text of a custom message in the window (not one that
can quote the session: smart-compact/smart-context types, agent_mesh), or is
harness text, is dropped unless the user typed it in the window. Constraints
mined from a directly typed human turn carry `origin: "human"`, which survives
scrubbing, extraction caches, state merge and reloads: a known human rule is
never dropped just because a custom message now repeats it. Only raw human
mining mints the origin — summaries, custom/peer quotes and forged text cannot
promote themselves — and an explicit release or supersession still retires the
rule. A prior
summary never becomes an open loop. Owned pressure hints (legacy entries from
earlier versions) are dropped before extraction. Dialog answers follow tool-call IDs rather
than a fixed next-message window. Fresh extraction and cached reconciliation
share retry-result classification and inspect later/sibling retries; a false
`isError` flag cannot turn an error-bearing command result into success.
Self-notice filtering distinguishes a standalone user rule from that phrase
inside an attributed Smart Compact warning.

### Explore

[`packages/compact/src/phases/explore.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/phases/explore.ts). Runs only in `thorough`
mode or when `auto` selects it from deterministic risk. The model inspects the
conversation through a small toolset: message ranges, conversation search,
recent user messages, local context around an index, file-change lookups and
error chains. Tool support is probed once per model route and cached per route for one hour (shared across runs) (only an explicit provider
rejection marks a route unsupported; rate limits and outages do not); without function
calling the system falls back to a direct structured analysis. The tool
conversation is capped at three rounds, each response is capped where the
provider supports output limits (a reasoning model gets the synthesis thinking
headroom on top), and the shared prefix uses short-lived prompt caching. Every
exploration path leaves the calls a feasible full-coverage synthesis needs —
at minimum two (one batch, final assembly), more when the summary model cannot
merge the batches further; once no more calls than that remain it uses
deterministic boundaries.

### Synthesize

[`packages/compact/src/phases/synthesize.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/phases/synthesize.ts). Three paths:

- **Deterministic zero-call** for high-confidence Fast extractions, when `zeroCallEnabled` is on and
  no focus or note steers the run.
- **Single-pass** when the compacted conversation fits under the configured
  threshold.
- **Hierarchical** for larger sessions: merge available boundaries, split
  oversized semantic chunks, batch by token budget, summarize batches,
  assemble. Every batch is summarized, so coverage does not depend on a
  fragment's position in the history.

Session-aware prompting, decision propagation across later batches,
mode-specific thresholds and output limits, provider-aware wave concurrency,
aggregate prompt-token reservation and deterministic fallback assembly when any
budget or LLM call fails. When the remaining calls cannot cover one request per
batch plus assembly, the chunk sequence is re-partitioned across batch
boundaries into the fewest requests a minimum-count contiguous packing (a
bounded DP over feasible edges, since the token estimate is not monotone in
group size) can
admit — a group is admissible only if the actually built request fits the
summary model and its clamped wire output still covers the mode's per-chunk
visible allowance; plans that already fit are unchanged, and infeasible
groupings keep the deterministic fallback. Batch retries and queued
workers recheck remaining calls before dispatch so they cannot spend the final
assembly call.
Single-pass and final assembly reject known nonterminal stop reasons and
unclosed Markdown fences before the synthesis cache can retain the result.
Prompts state their output targets. Single-pass and assembly allow up to twice
the desired summary length as completion headroom. A reasoning summary model
gets 16,384 more completion tokens per synthesis request for thinking, and the
run output budget grows by the same amount per allowed call; stated targets do
not change. Completions stay within the model's advertised output limit (the
provider table when none is advertised). A length-truncated batch may retry once
with minimal reasoning and bounded output headroom even when its first attempt
already used minimal reasoning. Malformed or still-truncated responses continue
to use deterministic fallback; the final assembly call stays reserved.

### Verify

[`packages/compact/src/phases/verify.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/phases/verify.ts) scores the summary against
deterministic extraction, continuity, explicit focus/note steering and source
messages. It checks missing modified/read/deleted files, unresolved errors,
high-confidence constraints, weak goal coverage, missing structure, suspicious
fabricated paths, done/unresolved inconsistencies, explicit decisions, open
loops and unsupported high-risk outcome claims. Claims such as "tests passed"
need matching source prose or a successful related tool result.

Explicit decisions are question–answer units, not independent bags of words:
short/symbolic/numeric answers retain their identity, and one question cannot
borrow another question's answer. Answer polarity is separate from the
question's wording. A conflicting answer is an inconsistency that cannot be
repaired by simply appending the expected answer. These deterministic checks
remain bounded heuristics, not a proof of arbitrary prose equivalence.

Repair order is intentional: (1) deterministic patch first (free, idempotent);
(2) one LLM patch only in `thorough` mode if still insufficient, with the
synthesis thinking headroom for a reasoning model; (3) replace
lower-scoring output with a deterministic quality floor built only from
extraction, continuity and steering; (4) reject unless final verification has
no gaps and meets the verified threshold. Untrusted chunk prose never feeds the
quality floor. The floor's Goal, Constraints, Key Decisions, Blocked and
Critical Context sections are rendered from the verifier's own required
evidence set (`collectVerificationEvidence`: live, high-confidence,
non-retired constraints; explicit decisions collapsed to one active answer;
continuity-merged errors and goal), written whole, so the floor never carries a
line the verifier does not require and can therefore never fail its own gate on
a contradiction that deterministic repair cannot fix. The contradiction scan
treats required error lines and the steering focus as polarity-free: an error
records what happened and a focus names a subject, neither is a rule. Every
stage verifies against the same continuity: the extract step previews the
state merge (`previewMergedContinuity`: previous snapshot merged with the
current extraction, overrides applied, collections bounded) and synthesis, the
floor and the post-synthesis gate use that preview, so the post-state gate —
which verifies against the real merge — demands the same required evidence. A
fact that was required at one gate and merely present at the next is exactly
what the contradiction scan would read as summary-authored text. Final verification runs again after continuity injection. The
final scalar is reported as repaired **verification coverage**, alongside the
pre-repair score and fallback provenance, never as raw synthesis quality.
Failures keep only exhaustive content-free gap kinds and the rejecting gate
(`post-synthesis` or `post-state`) in local telemetry. Summary-derived
continuity fields cannot become evidence for their own initial verification.

Polarity checks are symmetric: adding negation to a positive fact is rejected
just as removing negation from a prohibition is. Short negation tokens such as
`no` survive token filtering. Verbatim source clauses are not compared against
the whole instruction's polarity, while additional contradictory clauses stay
checked. Exact grounded path representations are not outcome claims; prose in
file sections is still verified. Synthesis and post-state verification use the
same summary budget for path encoding. Unresolved-error snippets and
fallback-rendered evidence share `summaryEvidenceLine()`, so Markdown prefixes
and wrapping cannot create false missing-error gaps. Fallback constraints keep
the full extraction bound (`TRUNC.CONSTRAINT_TEXT`, 300 characters) without a
second preview cut or category label, because decorating or shortening a
faithful compound instruction can defeat exact-source matching.
`packages/compact/src/domain/keywords.ts` supplies the salient-keyword check used by
damage detection.

### EESV hardening and control surfaces

- **Canonical summary IR** accepts recognized H1/H2/H3 headings outside fenced
  code, preserves Progress subsections, and merges duplicate canonical kinds
  before state mutation.
- **Typed verification gaps** drive mandatory deterministic repair;
  collision-aware path needles prevent basename cross-satisfaction.
  Provenance and normalized semantic evidence are indexed once per pass, and
  truncated or delimiter-incomplete LLM patches are rejected. Provenance is
  persisted and shown before optional approval.
- **Fine tool semantics** separate read/search/list/mutate/delete/execute.
  Pruning deduplicates only identical idempotent access signatures.
- **Unified token planning** uses a run-bound estimator with bounded
  process-shared provider/model calibration, counts structured tool-call
  arguments, keeps an adaptive recent tail, targets mode-specific
  post-compaction headroom, reserves bounded post-summary state sections,
  clamps every request to the model's advertised output limit, and reconciles
  every request against aggregate prompt/output caps. Missing provider usage is
  estimated conservatively. Tool exchanges stay atomic; oversized result bodies
  are head/tail bounded only for synthesis, after full deterministic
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
  scrub plus hard-cap exploration tool feedback. PII scrubbing is opt-in.
  Backups stay unmaterialized until confirmed apply.
- **Policy controls** include exact call/latency budgets,
  default fail-closed manual approval and persisted
  open-loop overrides. A `--focus` topic always steers the summary. Interactive review time is outside the pipeline
  deadline.
- **Release gates** (`bun run gate`, `bun run bench`) cover adversarial parser,
  verification, tool, cache, budget, scrub and damage fixtures plus bounded p95
  regressions for extraction, pruning, chunking, summary parsing and path
  matching.

### Model requests from the extension

- Requests made by the extension itself (EESV stages) go through the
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
  platform `@oven/*` package, then a supported PATH Bun (>=1.3.14). No shell,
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

After EESV verification, `packages/compact/src/app/steps/state.ts` and `packages/compact/src/utils/state.ts` enrich the
summary, then `packages/compact/src/domain/yield-gate.ts` measures the final replacement. Planning
has already reserved the bounded enrichment band by reducing the retained tail;
missing the original target or the 10% net-saving floor still throws before a
`StatedRc` can reach staging or apply. `session_before_compact` only stages a
passing candidate (`packages/compact/src/app/compaction-commit-store.ts` holds it between the two
events). After the host emits the matching `session_compact`,
`packages/compact/src/app/steps/persist.ts` commits reusable state, the prepared conversation backup
and success telemetry. Aborted or unconfirmed candidates write none of them.
The UI reports `Applied` only after that correlated commit and warns separately
if any durable side effect was partial. Cost-only discarded-preparation records
cannot commit reusable state, backups or applied evidence.

`packages/compact/src/ui/error-format.ts` turns verification/yield failures into one bounded,
content-free diagnostic and next action. Per-call categories survive in route
metrics even when fallback succeeds; raw errors never enter telemetry. Full
stacks require restarting Pi with `DEBUG=smart-compact`. Manual execution shows
a two-line widget: a colored EESV phase chain plus a phase-specific brief that
says the conversation is unchanged until Apply. Routine info toasts are hidden
unless `verbose`; handled provider, watchdog, Explore, batch and assembly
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
| Open-loop injection | `packages/compact/src/utils/state.ts` | inserted before Next Steps via the canonical parser |
| `CompactionState` | `packages/compact/src/utils/state.ts` | immutable project/session/branch-head snapshots; descendants resolve the newest matching ancestor and siblings never overwrite each other |
| Continuity ledger | `packages/compact/src/utils/state.ts` | prior facts carry forward until positive resolution evidence or an explicit override; goal shifts become non-destructive breadcrumbs |
| Cross-compaction delta | `packages/compact/src/utils/state.ts` | "Changes Since Last Compaction" section |
| Native continuity handoff | `packages/compact/src/app/native-continuity-bridge.ts` | one-shot, bounded, keyed by project + session + branch head |
| Incremental extraction cache | `packages/compact/src/utils/cache.ts` + `packages/compact/src/utils/id-fingerprint.ts` | bounded entry-ID fingerprint plus projected/recovered content hash and the writing build's package version; reuse requires both prefix proofs and a matching extractor generation |
| Synthesis cache | `packages/compact/src/infra/synthesis-cache.ts` | key includes normalized focus, route, mode, profile limits, run-level call/input/latency limits and reasoning |
| Project fingerprint | `packages/shared/src/utils/fingerprint.ts` | locked read/merge/write; bounded language/framework/key dirs; `sessionCount` tracks distinct hashed sessions |
| Damage detection | `packages/compact/src/utils/damage.ts` | best-effort post-compaction regression signals |

**Retention limits:** pending in-memory compaction `pendingTtlMs` (default 5 min) · exploration
tool-support cache 1 h / 128 routes · token calibration 128 routes · extraction
cache no TTL (generation, prefix and content-hash guards) · compaction state 7 d / 64 snapshots ·
remediation hints 7 d · metrics and damage JSONL logs
5 MiB each · one exploration tool result 12,000 characters. Paths sit under the Pi agent directory, `~/.pi/agent` or `$PI_CODING_AGENT_DIR` when set. File locations are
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
| `mismatch` | staged by a different session, project, or non-ancestor branch head |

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

[`packages/shared/src/utils/tokens.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/shared/src/utils/tokens.ts) keeps a per-provider capability
table (Anthropic, OpenAI, Google, DeepSeek, MiniMax, Xiaomi, Mistral, xAI, …)
with a safe default and fuzzy alias matching for unknowns:

| Capability | Drives |
| --- | --- |
| `maxOutputTokens` | caps batch targets; synthesis, exploration and patch completions use the model's limit when it is larger |
| `supportsTools` (`true \| false \| "probe"`) | exploration tool-call probing |
| `concurrencyLimit` | bounded batch-synthesis worker-pool width |
| `cacheStrategy` | prompt-cache retention per call |
| `timeoutMultiplier` | auto-trigger hard-timeout headroom |
| `singlePassTokenMultiplier` | single-pass vs chunked threshold |
| `tokenRatioEstimate` | token estimation; refined by per-(provider, model) EMA calibration |
| `cacheControl` | documented prompt-cache surface: marker level (message / top-level / implicit / none), selectable TTLs, write/read price multipliers. Drives anchor-cache gating (routes documented to ignore message-level markers are left byte-identical); unverified providers keep current behavior |

Every provider call is raced against one aborting hard deadline, so a
transport that ignores cancellation cannot hold the run lock indefinitely.
Custom Codex endpoints receive `max_output_tokens` through Pi AI's payload
hook. The ChatGPT subscription endpoint rejects every wire output-cap field, so
its deadline is derived from the requested output allowance (15–90 s) and
paired with a visible-output ceiling. A per-call deadline may use the phase's
deterministic fallback while the run stays active. Run-wide timeout or host
cancellation propagates instead: it cannot schedule more synthesis or repair,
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
same task across no-compaction, hygiene, EESV and hybrid stock-Pi sessions;
`scripts/replay-eval.ts` replays recorded sessions under alternative trim
policies and reports estimates only.
Commands, exact decision thresholds and evidence limits are documented once, in
[evaluation](./docs/evaluation.md).

## Dependency injection

[`packages/compact/src/infra/services.ts`](https://github.com/alpertarhan/pi-smart-compact/blob/main/packages/compact/src/infra/services.ts) is a per-`runSmartCompact`
service bag. Metrics, budgets, scrubbers and prompt namespaces are isolated per
run. Production shares only bounded provider/model capability and calibration
knowledge, which contains no conversation or session data; tests use isolated
stores by default.

| Service | Role |
| --- | --- |
| `clock` | injectable wall clock (deterministic tests) |
| `llm` | LLM client seam (production does not replay failed requests) |
| `toolSupport` | process-shared in production; explicit unsupported capability, 1 h TTL / 128 routes |
| `metrics` | bounded metrics sink |
| `extractionCacheStats` | hit / miss counters |
| `tokenCalibration` | process-shared bounded per-(provider, model) EMA factors |
| `compactSessionId` | per-run prompt-cache namespace |

## Layer responsibilities

### Entry layer

| File | Responsibility |
| --- | --- |
| `src/index.ts` | extension composition root: claims and registers the compact, session and memory packages |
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
| `packages/compact/src/app/run-context.ts` | typed stage chain (`RcBase → … → StatedRc`) |
| `packages/compact/src/app/mode-policy.ts` | Auto selector and finite Fast/Balanced/Thorough policies; legacy Aggressive maps to Fast |
| `packages/compact/src/app/pending-slot.ts` | encapsulated pending-compaction state cell |
| `packages/compact/src/app/compaction-commit-store.ts` | holds summaries between `session_before_compact` and `session_compact` |
| `packages/compact/src/app/compaction-delivery.ts` | opt-in `smart-compact:defer-delivery` gate: FIFO callbacks held across compaction |
| `packages/compact/src/app/summary-anchor.ts` | synthetic `compaction: …` anchor for an applied summary |
| `packages/compact/src/app/settled-auto-trigger.ts` | guarded proactive host compact requests; no EESV or pending-state ownership |
| `packages/compact/src/app/background-preparation.ts` | early snapshots, invalidation, validated handoff, discard accounting and shutdown drain |
| `packages/compact/src/app/steps/prepare.ts` | resolve config, provider caps, budgets and cancellation |
| `packages/compact/src/app/steps/window.ts` | pick the prefix using calibrated synthesis and post-processing bounds |
| `packages/compact/src/app/steps/recover.ts` | drop context-pressure hints and tag custom-message provenance |
| `packages/compact/src/app/steps/tier.ts` | admission gate + context-pressure label; modes own execution depth |
| `packages/compact/src/app/steps/extract.ts` | pruning + deterministic extraction with incremental cache |
| `packages/compact/src/app/steps/synthesize.ts` | single-pass / EESV synthesis |
| `packages/compact/src/app/steps/verify.ts` | structural verification + repair with tool-result trust boundaries |
| `packages/compact/src/app/steps/state.ts` | enrich summary with state, open loops and resolved-error history |
| `packages/compact/src/app/steps/persist.ts` | apply compaction, save fingerprint, persist state |
| `packages/compact/src/app/steps/metrics.ts` | record success / failure metrics |

### Domain layer (`packages/compact/src/domain/`)

Pure semantics: no I/O, no async, no globals.

| File | Responsibility |
| --- | --- |
| `packages/compact/src/domain/summary-parse.ts` | parse/render canonical H1/H2/H3 sections; merge duplicates; placement |
| `packages/compact/src/domain/tool-semantics.ts` | fine tool operation taxonomy with broad compatibility wrapper; file-operation paths for superseded ordering |
| `packages/compact/src/domain/compaction-usage.ts` | applied run's provider usage in Pi's `Usage` shape, priced per route |
| `packages/compact/src/domain/keywords.ts` | salient-keyword extraction for damage detection |
| `packages/compact/src/domain/model-capacity.ts` | per-request output clamping and capacity reasons |
| `packages/compact/src/domain/yield-gate.ts` | final yield proof |
| `packages/compact/src/domain/error-classes.ts` | `YieldGateError`, `VerificationGateError`, `ModelCapacityError` and verification gap formatting |
| `packages/compact/src/domain/provider-evaluation.ts` | route telemetry aggregation |
| `packages/compact/src/domain/telemetry.ts` | privacy-safe aggregates and failure taxonomy |

### Algorithm layer (`packages/compact/src/phases/`)

| File | Responsibility |
| --- | --- |
| `packages/compact/src/phases/explore.ts` | targeted exploration with tool-call probing |
| `packages/compact/src/phases/synthesize.ts` | chunking, single-pass compact, batch summarization, assembly |
| `packages/compact/src/phases/verify.ts` | typed gap detection, collision-safe coverage, deterministic/LLM repair |

### Infrastructure layer (`packages/*/src/infra/`)

All external-world interaction.

| File | Responsibility |
| --- | --- |
| `packages/compact/src/infra/clock.ts` | injectable wall clock |
| `packages/compact/src/infra/llm-client.ts` | LLM seam over the session's public model runtime, custom-Codex wire cap, ChatGPT Codex stream watchdog |
| `packages/compact/src/infra/services.ts` | per-run services container |
| `packages/compact/src/infra/ai-messages.ts` | validated message upcasts and recursive pre-serialization redaction |
| `packages/compact/src/infra/synthesis-cache.ts` | behavior-keyed synthesis cache |
| `packages/memory/src/infra/hindsight-client.ts` | four fixed Hindsight routes; no generic request |
| `packages/memory/src/infra/hindsight-receipts.ts` | origin/bank/project-scoped submission receipts; never evicts unconfirmed ones |
| `packages/shared/src/infra/optional-components.ts` | read-only presence checks and exact install commands for optional peers (Mnemopi, Bun); no shell or network |
| `packages/memory/src/infra/memory-ref.ts` | opaque backend/id refs and target-binding checks |

### Utility layer (`packages/compact/src/utils/`)

| File | Responsibility |
| --- | --- |
| `packages/compact/src/utils/extraction.ts` | deterministic fact extraction (files, errors, decisions) |
| `packages/compact/src/utils/pruning.ts` | redundancy removal on the message list |
| `packages/compact/src/utils/state.ts` | structured state, open loops, delta, pinned-path preservation |
| `packages/compact/src/utils/helpers.ts` | batching, compaction boundaries, extraction rendering helpers |
| `packages/compact/src/utils/backups.ts` | backup persistence, listing and restore message construction |
| `packages/compact/src/utils/cache.ts` | metrics log + extraction prefix cache |
| `packages/compact/src/utils/damage.ts` | post-compaction regression signals + remediation hints |
| `packages/compact/src/utils/id-fingerprint.ts` | compact SHA-256 fingerprint of entry-ID arrays |
| `packages/compact/src/utils/file-needles.ts` | path-suffix needles for error→file attribution |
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
| `packages/compact/src/ui/settings-overlay.ts` | the settings list: one list over every key, named values, dependency rules, branch overrides, presets, read-only retention rows; `Exp ·` prefixes experimental rows |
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
| `app/session-lineage.ts` | read-only in-memory load of `parentSession` ancestors (depth, size and cycle bounds) |
| `app/navigation-data.ts` / `navigation-types.ts` | anchor and recall data over owned and legacy `context` anchors; read-only session scans |
| `app/context-guide.ts` | on-demand read of the context-management guide |
| `app/session-run-lock.ts` | same-session serialization plus process-global file lease |
| `domain/summary-schema.ts` | canonical section kinds + heading classification |
| `domain/scrub.ts` | pure secret/PII redaction primitives and run-scoped scrubber |
| `infra/fs.ts` | atomic writes, advisory locks, yielding async append/trim |
| `infra/paths.ts` | canonical cache/session/backup paths |
| `infra/git.ts` | cached git-root discovery |
| `infra/co-install.ts` | surface claims between co-installed extensions |
| `infra/string-enum.ts` | string-enum schema helper typed with TypeBox |
| `infra/session-identity.ts` | session-ID resolution with opaque `unresolved:` fallback |
| `utils/config.ts` | validated config loading and mtime-keyed cache |
| `utils/fingerprint.ts` | project fingerprinting (language, framework, deps) |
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
wildcard peer. Neither is bundled. Development dependencies pin Pi 1.6.1;
`bun run compat:pi latest` and `bun run compat:pi 1.6.1` check the current
release and the minimum supported API in isolated workspaces. The optional Mnemopi engine stays external to
the bundles.

## Design principles

- Prefer hygiene and recoverable references over summarization.
- Deterministic extraction before any synthesis; deterministic repair before
  additional LLM calls.
- Adaptive exploration instead of always-on tool use.
- Verified file lists and error context; hallucinated file-reference
  detection.
- Stateful open loops and cross-compaction deltas.
- Tool-driven compaction never compacts mid-turn; the host owns apply.
- Summaries keep exact paths and identifiers where possible; saturated file
  lists use budgeted path tails plus collision-checked digests while scoped
  state keeps full paths.
- The recent tail stays live outside the compacted region.
- Memory is confined to one selected backend; explicit saves follow `requireApproval`
  (host confirmation by default), and no backend receives facts automatically.

## Extending the system

Prefer this order:

1. avoid the noise or keep it recoverable before summarizing it;
2. extract more deterministic signal;
3. enrich exploration only when needed;
4. keep synthesis prompts structured and bounded;
5. strengthen verification before increasing model dependence;
6. update tests and docs in the same change.
