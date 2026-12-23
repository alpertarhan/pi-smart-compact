# Evaluation and evidence

How Smart Compact (`pi-smart-compact`) is evaluated,
which commands exist, and what each kind of evidence can and cannot support.

This page is for maintainers and evaluators working from a **development
checkout**. The evaluation and report CLIs run directly from source with Bun;
no build is needed. The Compact npm package contains the extension, the optional RTK entry and
declarations in `dist/`. The Mnemopi worker ships with Memory. Neither package
includes these evaluation tools.

Related pages: [user guide](./guide.md) · [configuration](./configuration.md) ·
[architecture](../ARCHITECTURE.md) · [release checklist](./RELEASE.md) ·
[Hindsight memory backend](./hindsight-memory.md).

**Contents:** [evidence classes](#offline-and-live-evidence) ·
[release gates](#deterministic-release-gates) ·
[provider routing](#provider-routing-evidence) ·
[11.2 candidate comparisons](#continuity-in-1120-rc3) ·
[three-engine replay](#native-pi-eesv-and-block) ·
[block engine comparison](#block-engine-comparison) ·
[paired task evaluation](#paired-continuation-and-memory-evaluation) ·
[telemetry report](#telemetry-report) ·
[replay estimates](#replay-estimates) ·
[live canary and dated reports](#live-canary-and-dated-reports)

Prerequisites for a source checkout: Bun 1.4.5 (the `packageManager` pin),
Node >=22.19 with npm on `PATH` for the Node-host smokes in `release:audit`,
and `rg` (ripgrep) on `PATH` for offline `task-eval` arms, which set
`PI_OFFLINE=1` and refuse to let Pi download tools.

## Offline and live evidence

Every result belongs to exactly one evidence class. Do not promote a claim from
one class to another.

| Class | Examples | Can show | Cannot show |
| --- | --- | --- | --- |
| Deterministic checks | `release:check`, `gate`, `bench`, unit tests | Contracts, invariants, bounded hot paths, packed-install behavior | Model quality, real savings, provider behavior |
| Offline lifecycle runs | `task-eval` (default) | Real Pi `AgentSession`/tool/storage lifecycle with scripted model transport; oracle plumbing | Autonomous model decisions, live token cost or billing |
| Opt-in live probes | Hindsight live canary, synthetic block engine runs | One bounded sample on one date, model and account | Production quality, other models, invoice-level cost |
| Local telemetry | Metrics report in `/smart-compact status` | Aggregates over runs recorded on this machine | Anything about runs not recorded, or statistical confidence |
| Replay estimates | `replay-eval` | Estimated prompt tokens and catalog-priced deltas for recorded sessions under alternative trim policies | Real savings, provider cache behavior, billing |

Rules that apply everywhere:

- A green deterministic or offline result never implies live quality, real
  token savings, or readiness to promote.
- Live runs are never part of `release:check`. Each live run needs a fresh,
  explicit approval of the model, request count and token/cost exposure before
  it starts. No approval carries over from an earlier run or document.
- Input guard counts are local estimates. Output reservations and wire caps
  are distinct from provider-reported usage; missing usage stays unknown.
- Subscription (OAuth) usage is quota, not pay-as-you-go spend, and is never
  priced at API rates.
- The block engine checks the evidence for changes and the cost of the
  rendered handoff, not semantic coverage. Review the stored block and the
  visible summary separately.
- Dated reports are historical snapshots. Their measurements are not re-run
  when the code changes; see [dated reports](#live-canary-and-dated-reports).

## Deterministic release gates

```bash
bun install --frozen-lockfile
bun audit
bun run build:all          # include the optional packages
bun run release:check   # typecheck + tests + gate + bench + build + release:audit + compat:pi latest
bun run audit:all       # all three packed installs and co-install orders
bun run gate            # adversarial block/parser/tool/budget/scrub/damage fixtures
bun run bench           # standalone hot-path p95 regression gate
bun run compat:pi 1.6.1   # locked minimum host, isolated workspace
bun run compat:pi latest   # latest Pi host, isolated workspace
```

`release:audit` packs the tarball, installs it in an isolated frozen
workspace, checks the manifest, peers and packed file list, registers the
extension and its tools under stock Node, and runs all four offline
`task-eval` arms from source under a temporary `HOME`. The separate
`bun run release:audit:memory` checks the packed Mnemopi worker and its
SQLite store using the user-installed `bun` component with no Bun on
`PATH`. Apart from package
installation and a local loopback tripwire, it makes no network or model
request. The exact release procedure is in
[the release checklist](./RELEASE.md).

A previous green run does not carry over: rerun the full `release:check` after
any change to the candidate.

Pull-request CI runs frozen install, `bun audit`, `typecheck`, `build:all`,
`bun test`, `gate`, `bench` and `audit:all` (`release:audit` plus the session,
memory and co-install audits), then checks Pi 1.6.1. The latest-Pi compatibility job runs only on a
schedule or manual dispatch. A green CI badge therefore does not replace a
full local `release:check` on the exact candidate.

## Provider routing evidence

All stages use the selected Pi model by default. Routing is explicit,
independent of modes, and never inferred or changed automatically:

| Stage | Config key | Fallback when unset |
| --- | --- | --- |
| Map (multi-batch only) | `segmentationModel` | resolved summary model |
| Reduce (handoff) | `summaryModel` | explicitly selected model, otherwise the chat model |

Per-stage telemetry records provider, model, reliability, latency and token
usage. Failed dispatched calls keep
content-free categories (authentication, rate limit, timeout, and so on), even
when a deterministic fallback completed the run. Older records without
categories stay unclassified.

Each block handoff records `summarySource`: `llm` for a usable reducer result
(including a retry or partial map fallback), `fallback` for a handoff built
from carried state and notes. `generationFallbacks` records the reasons.
Older records can also say `zero-call` for a planned deterministic summary;
the current engine never chooses that mode.

## Continuity in 11.2.0-rc.3

**22 December 2026 · local candidates, not a release qualification.**
The rc.2 and rc.3 labels below identify development builds, not npm
releases. The [11.2.0 release decision](./RELEASE.md#4-roll-out-the-rc)
lists the outstanding checks. The [11.2.0 timings](../README.md#local-processing-time)
are from a separate run of the local benchmark.

We asked three different questions: what reached the next request, what
the evidence justified, and what a live model chose to keep. A successful
delivery says nothing about the accuracy of the delivered text.

### Eight recorded sessions, ten rounds each

Each build started from the same eight read-only session copies and carried
its own output into the next round. The 80 paired windows matched on
source boundaries, retained cut, mode, summary budget, input message count
and number of calls. There were 48 Fast, 22 Balanced and 10 Thorough
windows per build. Prompt text differed. The inputs are private. The
SHA-256 prefixes of the packed `dist/index.js` files were `f32ac897604c`
(rc.2) and `60672f46496f` (rc.3).

| Across the same 80 windows | 11.2.0-rc.2 | 11.2.0-rc.3 |
| --- | ---: | ---: |
| Full handoff in the next Pi request | 80/80 | 80/80 |
| Final handoff reopened from disk | 8/8 | 8/8 |
| Stored user rules shown in full | 238/238 | 238/238 |
| Decisions shown | 376/517 | 405/517 |
| Decisions with full text and any recorded rationale | 330/517 | 356/517 |
| Open issues shown | 565/793 | 595/793 |
| Model-origin rule lines | 275 | 231 |
| File list lines | 2,724 | 2,715 |
| Estimated summary tokens | 199,398 | 198,768 |
| Scripted calls / prompt bytes | 112 / 5,617,317 | 112 / 5,619,456 |

**Where the space went.** The extra 29 decision lines came from one
session; the 30 additional issue lines came from two. The renderer spent
less space on model notes and files. Both builds dropped two decisions at
the 30-entry storage limit. A line left out of a summary can still exist
in the block; an evicted entry does not. Counts are entry appearances,
not distinct tasks. Four sessions had no active user rules. Full display
of stored rules does not mean every relevant instruction was captured.
Both builds flagged 110 of the 238 rule appearances as lacking source
evidence and 26 decision appearances as lacking whole-turn proof.

**What the replay exercised.** Pi 1.11.0 loaded the packed Compact and
Session 0.1.2 extensions offline. One chain used ten recorded reducer
replies; seven used fixed replies proposing no changes. Each build
summarized 23,514 message occurrences. After each apply we reopened Pi
and checked for the complete summary in the next request, in memory for
rounds 1–9 and from a temporary session file for round 10. The completed
runs used the first reduction attempt and stayed within both budgets.
The summed before/after estimates for rc.3 were 25,049,944 and 12,646,429
reader tokens (49.5% less). Windows overlap. These are neither unique
tokens nor billed usage. Prompt bytes count UTF-8 text, not wire payloads.

**A failed start on both builds.** We lowered the trigger threshold for
the replay and simulated a 272k reader on one chain and 500k on the
other seven. Auto completed seven chains per build. In a session with
many images, Fast projected 158,807 tokens against a 150,000 target on
the first window. Smart Compact made no model call and Pi used its native
fallback. That is not a successful Smart Compact run. We restarted this
chain with Thorough on both builds; its ten matched rounds are included
above. Auto did not increase the budget on its own.

### Completion evidence

In the chain with recorded replies, the reducer proposed 17 completions.
Six file edits had matching tool evidence. The older build verified none;
rc.3 put all six in **Done**. A seventh edit named an incomplete path
and stayed unconfirmed. Eight window-local references in progress and
next steps fell to zero; recognized references now point to session entries.

Separately, we paired 68 recorded file actions with scripted completion
claims and pending steps. Both builds verified 12/12 direct calls.
For actions inside `codemode`, rc.3 verified 28/28 single-action and
27/28 multi-action cases, up from 0/56 combined. In the exception, the
batch was incomplete: a missing argument list could have hidden a second
edit of the same file. The file appeared in the activity list but the
task stayed open. Wrong paths, different actions and unrelated tasks
produced **0 false completions in 204 negative controls** on each build.
These are variations on the same samples, not 204 independent tasks.

### Two live passes on the same four scenarios

We ran three consecutive Balanced compactions in each of four synthetic
English and Turkish sessions. The cases covered a format change, an
approval condition and palette change, withdrawing and reinstating one
of two rules, and a failed test followed by an unrelated success and
then a matching retry. Each pass used the same 903 input messages,
575 of which entered the summarized prefixes. We scored the source
entry and the visible handoff separately after every round.

| Live measure | First pass | Revised pass |
| --- | ---: | ---: |
| Applied summaries / verified transitions | 12/12 · 8/8 | 12/12 · 8/8 |
| Expected rules attached to the right source | 15/20 | 20/20 |
| Expected rules visible in the active handoff | 15/20 | 20/20 |
| Other checks, including stale rules and retry status | 24/26 | 26/26 |
| Rounds passing every check | 7/12 | 12/12 |
| Total elapsed per round, p50 / p95 | 4.676 / 9.052 s | 4.836 / 6.271 s |
| Input tokens (cached subset) | 428,935 (173,984) | 429,250 (278,000) |
| Output tokens (reasoning subset) | 4,045 (2,728) | 4,388 (2,758) |

Two errors persisted across five rounds in the first pass. The model
cited a shared label instead of the old value and treated a whole user
turn as a sentence fragment. We clarified both instructions without
relaxing source checks. The revised pass had no misses. These are
development cases, not a blind sample or an isolated test of the prompt:
the builds also differ in receipt validation and display priority.
Nearest-rank p95 is the slowest of 12 rounds. Cache usage differed.

Both passes used Muse CLI with Ember 1.1, minimal reasoning, tools and
Contributor mode off, one call per round, and no map or parse fallback.
The 24 live calls consumed 858,185 input and 8,433 output tokens.
Scripted controls and offline replay of the captured replies are not
additional live calls. After the last retry-scope fixes we replayed the
12 revised replies offline and checked identical prompts, cuts, stored
blocks and summaries. We did not repeat those calls live on the final build.

### Recorded live usage across development builds

| Selected series | Calls | Input | Cached within input | Output |
| --- | ---: | ---: | ---: | ---: |
| Earlier single-session endurance run, 21 December | 100 | 3,599,554 | 2,325,236 | 79,969 |
| Filtered recorded-session prompts, rc.2 | 10 | 307,156 | 160,556 | 7,795 |
| Two synthetic passes above | 24 | 858,185 | 451,984 | 8,433 |
| Total for these series | 134 | 4,764,895 | 2,937,776 | 96,197 |

This is subscription usage across builds, not an invoice or a count of
independent sessions. The 100-round run checked 99 transitions. Round
49 needed a fallback; recovery at round 50 does not erase that miss.
We excluded setup probes, partial runs, retries of the harness and
offline calls from this table. None of these series replaces the
[stable promotion checks](./RELEASE.md#4-roll-out-the-rc).

### Local processing on the candidate

A standalone `bun run bench` on Bun 1.4.5, 25 synthetic samples per
operation, no model time:

| Operation | Median | p95 |
| --- | ---: | ---: |
| Scan 5,000 messages | 7.204 ms | 7.602 ms |
| Pack 5,000 messages into batches | 1.297 ms | 1.639 ms |
| Render 500 entries and 500 paths | 0.422 ms | 0.452 ms |
| Prune 20 MB of tool history | 41.275 ms | 45.552 ms |

For public regression cases, run `bun run gate`. The tests in
`packages/compact/test/block-{engine,render,synthetic}.test.ts` exercise
proof, priority and budget behavior without requiring the private inputs.

## Native Pi, EESV and Block

**14 December 2026 · offline diagnostic.** The question was how much input
each engine prepares for a compaction. We measured calls and the UTF-8 byte
length of `JSON.stringify(context)` at the model client, summed across every
call for a single compaction point. These are not provider tokens, wire
bytes, output sizes, prices or quality scores.

### Matched boundaries

The first message kept verbatim was identical for all three engines at
**53 points across 13 sessions**. We changed only Pi's `keepRecentTokens`
for this comparison, targeting the boundary already shared by Block and
EESV. This selected all 13 first compactions and favored smaller inputs:
with Pi's default budget, its mean input was 439,114 bytes for those
53 points and 540,502 bytes for the other 50. The next table includes both.

| Engine | Calls | Total bytes | Median bytes per point | p95 bytes per point |
| --- | ---: | ---: | ---: | ---: |
| Native Pi | 102 | 23,017,915 | 395,454 | 740,882 |
| EESV | 155 | 8,704,818 | 151,177 | 365,680 |
| Block | 67 | 4,885,782 | 83,099 | 200,376 |

Block used 78.8% fewer bytes than native Pi and 43.9% fewer than EESV,
computed from totals. It used fewer bytes at 53/53 and 51/53 individual
points respectively. Calls fell by 34.3% and 56.8% respectively. Matching
the boundary does not imply equivalent coverage of the older history.

### All completed points

With native Pi's default tail of 20,000 estimated tokens and the extensions'
usual boundary planners, **103 of 104 points** produced all three summaries.
EESV rejected one scripted summary during verification. We counted that
refusal separately and excluded the entire point from both tables. Another
EESV result used a fallback and remains in this table. Different retained
tails make this a comparison of whole policies, not equal amounts of history.

| Engine | Calls | Total bytes | Median bytes per point | p95 bytes per point |
| --- | ---: | ---: | ---: | ---: |
| Native Pi | 201 | 50,298,150 | 471,377 | 822,705 |
| EESV | 307 | 20,183,549 | 168,311 | 384,184 |
| Block | 158 | 11,434,873 | 97,753 | 233,066 |

### How we measured

- **Builds.** Bun 1.4.5 and Pi 1.6.1 throughout. Native Pi used its own
  `prepareCompaction` and `compact`. EESV (Extract, Explore, Synthesize,
  Verify) used [the earlier main revision](https://github.com/alpertarhan/pi-smart-compact/commit/1337e03defc932f7afafa78c59ea89cf4d975f98).
  Block used [11.0.0-rc.4](https://github.com/alpertarhan/pi-smart-compact/tree/v11.0.0-rc.4).
  Both extensions ran `runSmartCompact` through staging. These are different
  source revisions, not a toggle in one build.
- **Inputs.** The first eight compaction points in each of 13 previously
  studied sessions. Each attempt started from the recorded branch immediately
  before that point, including any earlier recorded summary. No arm fed its
  generated summary into the next point. This differs from the chained
  experiments below. No private transcript or request is published.
- **Controls.** Network disabled. The same simulated 500,000-token context
  window and 128,000-token output limit, recorded usage and recorded Smart
  Compact mode (balanced for native triggers). Fixed responses in each
  engine's expected format replaced remote calls. Native Pi can issue a
  separate request for a split turn; we counted both. EESV received short
  chunk summaries and Block received empty lists of batch facts. Those
  scripted replies can make later requests smaller than with a live model.
  Native Pi does not pass a generated summary into its split-turn request.
- **Matching.** For the second native pass, sum Pi's message estimates from
  Block's first kept entry through the end of the projected branch. Use that
  as Pi's tail budget. Include a point only if the three resulting first-kept
  entry IDs agree. The p95 is the nearest rank across point totals.
- **Limits.** This measures input preparation on historical branches. It
  does not test a live model's judgment or whether the next turn succeeds.
  The sessions are not an independent holdout. The [local timings](../README.md#local-processing-time)
  come from a separate `bun run bench` run on synthetic data, not this replay.

## Block engine comparison

Smart Compact 11 runs only `block/1`. In two live runs of one repetitive scenario,
the [block engine](../ARCHITECTURE.md#block-engine) at
`914ec0b` used fewer calls and tokens than the earlier block revision
`a182bf4`. There was no live EESV control. These local probes
are separate from `task-eval` and do not establish production savings or
release readiness.

The scripted export and live runs identify the local builds tested before
the block commits were rebased onto `main`. Those runs predate the fix for
pin changes made after staging a summary.

### Continuation quality on the earlier candidate

At `27271fa`, four recorded session chains compared the block engine with
the previous engine on the same revision. We scored answers at a chosen
point in each chain and asked the same questions again after the final
compaction. The differences below are block minus previous engine.

| When asked | Change in hit rate (percentage points) | 90% confidence interval |
| --- | ---: | ---: |
| At the chosen point | +5.09 | −3.51 to +13.89 |
| After the final compaction | −0.96 | −8.77 to +6.67 |

Neither result met the required gain of at least 10 percentage points
with a lower bound above zero. Later changes need a fresh comparison on
sessions not used during development. The scripted checks and the request
measurements below cannot establish that improvement.

### Scripted requests — 2026-12-13

Six synthetic export sessions, eight chained compactions each, in
`balanced` mode on Pi 1.6.1. Each step included 160 or 240 repetitive
messages, with full-length, 80-character or 500-character user examples.
Inputs and retained boundaries matched across revisions. Each engine
received scripted responses in its own format and carried its own state.
Request bytes measure the serialized JSON context passed to the model
client, not network traffic or provider tokens. Summary bytes count the
rendered text, not stored state.

| Revision | Calls | Request bytes | Summary bytes |
| --- | ---: | ---: | ---: |
| EESV control, `27271fa` | 120 | 5,152,100 | 51,520 |
| Earlier block, `a182bf4` | 92 | 5,838,180 | 116,766 |
| Updated block, `82af062` and `914ec0b` (each) | 48 | 2,905,262 | 118,926 |

Compared with the **earlier block engine**, calls fell 47.8% and request
bytes fell 50.2%. Summaries grew 1.85% and were more than twice the size of
the EESV control's. Repeated assistant text favors the optimization. These
figures do not measure how much context a real conversation will save.

### Live model — 2026-12-12 to 2026-12-13

Each row totals **two runs of the same two-step export task** on Pi 1.6.1,
using `anthropic/claude-haiku-5-5` via OAuth, minimal thinking and
`balanced` mode. Each run carried its own state into step two. The new
messages and retained boundaries matched across runs. There were no skipped
maps, parse failures, fallbacks or reported cache reads or writes. Tokens
measure quota usage, not invoice amounts. Elapsed time includes local work
through commit.

| Block revision | Calls | Input tokens | Output tokens | Elapsed | Summary bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| `a182bf4` (recorded baseline) | 8 | 150,638 | 15,008 | 60.001 s | 9,182 |
| `a78e003` | 8 | 150,383 | 12,686 | 53.642 s | 8,605 |
| `3fe1fad` (closure evidence) | 8 | 150,784 | 15,283 | 64.398 s | 9,057 |
| `914ec0b` (shorter assistant previews) | 4 | 138,211 | 10,346 | 48.990 s | 8,732 |

At `914ec0b`, input fell 8.25% and output fell 31.06% against `a182bf4`.
Step two fit in one direct call instead of two map calls and a reducer
call. The earlier revisions had already used one direct call for step one.
The assistant repeatedly reported the same result between different row
descriptions. Abbreviating those repetitions helped this particular input
cross a batch boundary. In a separate offline replay with the same prior
state, expanding the abbreviations reproduced all 406 message previews
byte for byte.

**What the summaries got right and wrong.** All eight final records kept
the source-file restriction, approval condition and output destinations,
replaced the old format, closed the totals error and left the missing leap
day at row 402 open. The prose did not always agree with the records:

- At `a78e003`, one **In Progress** section still called for investigating
  the passing totals test. At `3fe1fad`, neither did, but one **Goal**
  still asked for the investigation. The other summary mentioned the fix
  commit only in history, not under **Done**.
- At `914ec0b`, both summaries put the totals fix under **Done** and row
  402 under **Next Steps**. Neither left the investigation pending. This
  revision also included the goal instruction from `82af062`; the runs
  do not isolate its effect from the change in batching.
- One of those two summaries described comparisons as covering rows
  1000 through 2231. The samples were not consecutive. Check the source
  before treating a summarized range as evidence of complete coverage.

### Handoff budgets — offline replay, 2026-12-13

We replayed the first eight compactions of 13 local sessions without network
access. Both revisions skipped the same window. The other **103 windows**
matched on the retained boundary, source markers and stored entries. Each
revision carried its own prior results. Scripted replies proposed no rule
changes, so this measures rendering and request planning, not whether a
model can identify a rule or follow it. The private inputs are not published.

| Block revision | Estimated reader tokens | Modified path matches | Files Read lines | Scripted calls |
| --- | ---: | ---: | ---: | ---: |
| `da611587` | 218,575 | 2,852 / 3,015 | 1,279 | 158 |
| `306655b9` | 221,429 | 3,015 / 3,015 | 1,243 | 158 |

The updated handoff cost 1.31% more by the reader's estimate. It recovered
163 path matches in ten windows, while the reader-priced file allowance
showed 36 fewer read lines overall. A match means a normalized path from a
successful nested write or edit appeared **anywhere** in the handoff,
counted once per window. User and peer text matches were unchanged at
26/281 and 42/1,524. These are substring checks, not instruction coverage.

- **Fast:** 22 of 30 windows took one call. In the other eight, the two
  batches had matching routes but their combined transcripts cost 20,157
  to 63,685 estimated tokens, above the 20,000 single-pass limit. Each
  took two map calls and a reducer call. A larger handoff budget alone
  does not change that limit.
- **Wider budget experiment:** re-rendering the same state at 6,000 instead
  of 3,000 tokens and 10,000 instead of 6,000 (unchanged at 10,000) added
  8,599 estimated tokens (+3.88%) and 465 read lines. It added no user,
  peer or modified path matches. This was not a new mode or a live run.
- **Instruction tests:** separate scripted Turkish and English chains
  carried a rule for eight generations. A peer request could not close
  it in generation three; a user replacement took effect in generation
  six. A mixed Fast fixture kept all 11 rules, including the final exception
  in a 2,000-character rule, along with 30 decisions and 20 open issues.

### Decision continuity under pressure — offline regression

The scripted tests in `packages/compact/test/block-engine.test.ts` pass the
saved block through JSON between ten compactions. An assistant proposal in
round 3 and a notes-only fallback in round 5 leave the user's choice active.
A new user quote replaces it in round 7. A separate chain checks that a
report with only an assistant citation stays under Reported, not Done,
through round 10. Other fixtures pair matching and unrelated retries,
carry a one-off approval across a phase change and check a clean-worktree
claim against a later dirty status.
These tests exercise the engine, not a live model or host apply.

In a separate renderer fixture with 30 model decisions and rejected alternatives,
24 user rules, 12 issues and 120 unpinned modified paths:

| Reader usage | Auto mode | Summary budget | Decisions shown | Paths shown | Estimated tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| 84.99% | Balanced | 6,000 | 30 → 30 | 120 → 120 | 4,297 → 4,308 |
| 85% | Fast | 3,000 | 26 → 30 | 34 → 18 | 2,965 → 2,973 |

Arrows compare 11.1.0 with the initial 11.2 allocation in this fixture. Every run showed all rules
and issues. With no paths, both modes showed all decisions before and after.
Visibility is not retention: all 30 decisions stayed in the block. The limit
of 30 open decisions is unchanged. Modified and read paths remain in the
compaction details; an omitted deleted path has no corresponding list there.

### Reading block results

Use `engine: "block/1"` to identify these records. Only the saved compaction
entry retains `method: "eesv"` so that 10.9.0 and 11.0.0-rc.1 can read the session.
New metrics and tool results report `block/1`. The metrics report's **Engine** section counts
successful updates on the summary model (rung 1), successful retries on a
different map model (rung 2), and fallback without a usable reducer result
(rung 3). Check map fallbacks separately: a successful reducer can still
have missing batch notes. A missing score means **coverage not measured**,
not zero or a perfect result. Compare the actual goal, current rules, open
issues and next action against the source before drawing conclusions.

`userDecisionOpsRejected` counts proposed changes blocked by the user-source
check. It measures rejections, not the correctness of each proposal.

**Damage** is a separate, delayed check. At the next compaction preparation,
Smart Compact samples up to 15 eligible messages after the previous compaction
on that branch, not the tail the new plan will retain. A sample needs at least
three messages. Extension notices and prior summaries do not count as user
complaints. Repeated reads are a signal, not proof that context was lost.
Different pages of a file can be normal follow-up work.

The report joins the latest available score to each applied block run.
Unmeasured runs do not enter the mean or the share scoring 50 or more.
A zero means no scored signal in the sample, not that the handoff was complete.

## Paired continuation and memory evaluation

`task-eval` loads Compact and Memory explicitly for the paired task, without Session.
It runs the same synthetic coding task through four real stock-Pi `AgentSession` arms:

| Arm | Meaning |
| --- | --- |
| `no-compaction` | Baseline; context only grows |
| `recoverable-hygiene` | Recoverable trimming and retrieval, no summary |
| `block` | Block handoffs through the host compaction lifecycle |
| `hybrid` | Hygiene plus block handoffs |

```bash
bun run task-eval --help
bun run task-eval --out=/tmp/psc-task-eval-new           # offline, all arms
bun run task-eval --arms=block,hybrid --repeats=3 --out=/tmp/psc-task-eval-block
bun run task-eval --repeats=10 --out=/tmp/psc-task-eval-continuity
bun run task-eval --repeats=1 --json --out=/tmp/psc-task-eval-smoke
```

Options (from `--help`): `--arms`, `--repeats=1..10` (default five rounds), `--out` (absolute directory; defaults to
`./task-eval-reports/<timestamp>`), `--json`. `--tool-loading=eager|lazy` selects the same exposure mode
for every arm (default eager). Offline lazy frames explicitly load missing groups;
this measures host/discovery mechanics, not autonomous tool choice.

Runs of one to eight rounds probe round two when available and the last
round, once each. Longer runs probe rounds 1, 3, 5 and the last round.
All four arms must deliver every scheduled probe. On the compacting arms
each generation must name the preceding block's entry ID after round one.
At each probe the report separates the reducer input, the block on the
active branch, the rendered handoff and the first request Pi sends next.
It checks the delivered summary against that round's applied text, not just
the presence of the same facts. A rejected alternative or a decision only
in history cannot satisfy the active-choice check. The fixture checks the
active prohibition separately from the absence of `prod.config.json`.
It reads all four continuation files at each probe and compares their
contents with that checkpoint's expected answers. A later correct answer
cannot repair a missing or stale earlier one. The JSON report includes
reader estimates, calls, fallback rung, serialized block size and visibility
counts by round.

For a paired exposure comparison:

```bash
bun run task-eval --arms=hybrid --repeats=2 --tool-loading=eager --out=/tmp/psc-eager
bun run task-eval --arms=hybrid --repeats=2 --tool-loading=lazy --out=/tmp/psc-lazy
```

The default transport is scripted and offline: the arm sets `PI_OFFLINE=1` so
Pi never downloads tools, and it fails before the first round when `rg`
(ripgrep, used by Pi's grep tool) is not on PATH. Independent oracles execute the
changed store/server and test process, check preserved constraints, errors and
side effects, require the newest decision, test unknown and false-premise
answers, and verify archive retrieval plus actual saved-memory recall and use.
Both hygiene arms must read the archived value at each probe. The other
arms can use delivered evidence or re-read the file. After reopening, the
answer must use the decision and rationale recalled under the saved ref.
Every arm runs the same explicitly approved synthetic memory task in temporary
stores. Reports compare requests, tool interactions, compactions, retrieval
and latency. A green offline report proves lifecycle and oracle behavior, not
autonomous model quality, real token savings, or a production promotion.

### Should a navigation anchor extend the raw tail?

No. In [#245](https://github.com/alpertarhan/pi-smart-compact/issues/245) we
compared the block arm with and without a preference to keep the latest
`smart_navigation` anchor and everything after it. Each run inserted one
anchor in the first round and compacted twice. Both variants passed all 14
checks in each of five cases.

| Anchor placement | Estimated raw tail tokens, first / second compaction (both variants) |
| --- | ---: |
| First, or 18 or 19 history prompts before the end | 52,251 / 52,135 |
| Last, or 17 history prompts before the end | 52,466 / 52,118 |

The cuts matched in all ten comparisons. The anchor was already in the tail
twice; the preference would have exceeded the 52,842-token ceiling eight
times. Keep the current planner: navigation should not reserve extra space.
These scripted cases show no benefit, not equivalence for every history.

## Telemetry report

Open `/smart-compact status` and press `m` to view the local metrics report
without writing to the transcript. Without a UI, `status` prints it directly.

The session summary split counts applied Smart Compact summaries across
branches in the same session file. It does not count native summaries or
dry runs. Zero-call plans are separate from LLM attempts. **Recent records
only** means the host cannot establish a complete session total, for example
after a fork, in memory, above 100,000 entries, or when an older summary
has no recorded source. In that case the report uses this session’s records
from the last 200 local metrics rows. A fallback receipt also counts the
current compaction once, even if logging failed.

**Handoff visibility** totals the final render selections for applied
`block/1` runs with counters. A grouped entry counts as represented only
when its representative appears. ID-only pins count as omitted. A withheld
decision shows a warning instead of the choice; a dropped one left the
active block at the retention limit. Source counts flag user rules without
evidence IDs or contradicted by a host edit, and user decisions without
whole-turn evidence. An unmatched
blocker did not resolve to an open issue. These are counts, not a semantic
coverage score. The counters contain no message text, paths or record IDs.

Failures use a stable content-free taxonomy (cancelled, timeout, rate limit,
authentication, budget, output limit, provider, persistence, validation,
yield, internal).

### Data Confidence

This measures telemetry completeness, not statistical confidence or summary
quality. Across at most the last 40 records, the report scores sample size
(25), metrics schema 2 share (25), schema 2 rows with a recorded engine rung
(20), field completeness (20) and freshness (10). A fallback counts as a known
outcome, not as a successful model response. Without any recorded rungs a
sample can reach at most 80/100, below the release target of 85.

### Preparation and cost measurements

Completed background work that is discarded is recorded once with its reason
and cost, never as applied evidence; graceful shutdown waits for that record.
A foreground `smart_compact` result left unused past its TTL is recorded as
`discarded` (`tool-stage:ttl`) when the pending slot next checks its age.
Its calls count toward spend, not background reuse or applied savings.
Reports show used and discarded preparation, time to ready, wait to use or
discard, reuse rate and discarded spend. Stage routes keep input, cache-read,
cache-write and output classes and mark estimated usage. These are measurements
only: savings floors, cooldowns, pressure gates and TTLs are unchanged by them.

### Replay estimates

`bun run replay-eval --sessions=<dir|file[,file…]> [--out=/abs/dir] [--json]
[--break-even=8,16,24,48] [--rebuild-min=16384] [--limit=N] [--since=DAYS]
[--progress]` replays recorded session files in memory (never written; a file
that changes while it is read, such as a live session, is skipped and counted;
`--since` keeps files modified in the last `DAYS` days; `--progress` prints one
line per replayed file to stderr) and judges the automatic-trim timing constants
`AUTO_TRIM_BREAK_EVEN_REQUESTS` and `REBUILD_MIN_TOKENS`. Files over 250 MB are
skipped before reading. The terminal output names them, while the JSON report
counts them without including their paths. Recorded automatic trims are removed
first so every policy starts from the same history. Policies:

- `none`: no automatic trim.
- `pressure`: the old rule; a ready batch commits at a turn boundary only when
  the estimated prompt (plus the next request's policy-independent payload) reaches
  0.8 × the catalog context window. Live, the gate is the configured start
  percentage of `min(window, maxContextTokens)` against Pi's reported usage, which
  includes the system prompt and tool definitions.
- `timed-<N>`: an economic comparison policy with `N` as the break-even limit;
  pressure commits, `N* ≤ N` commits (`break-even`), otherwise the batch is held
  and applied at the first request beyond the model's estimated cache horizon
  (`cold`). The horizon is the tier recorded cache writes report (Anthropic
  `cacheWrite1h` 0 means the 5-minute tier, never shortening a longer-lived
  prefix already written on the route; a pure read keeps the last one),
  else the longest advertised `promptCache` tier. Missing lifetime metadata
  never permits a cold trim. Planning, cooldown and protected prefixes use the extension's own
  `planContextTrim`/`trimEntries`/`trimTokens`.

These are comparison policies, not an exact replay of runtime timing. The
runtime's default pressure-only policy leaves history unchanged below its
early gate, requires favorable cache economics between cleanup and compaction,
and queues no cold-cache trim. Only reaching the compaction gate bypasses
cache economics for an automatic trim.

Cost model per request: the projected context is estimated per message with
Pi's own estimator (an image is a fixed size, thinking counts as text, never
base64 or encrypted signatures). Recorded prompt tokens the untrimmed projection
does not see (system prompt, tool schemas, provider-side tokens) are measured
against the context as recorded (recorded trims applied) and added to every
policy's prompt as a policy-independent leading payload, so `none` carries the
recorded prompt size. The cached prefix is the longest
run of identical projected messages shared with the previous request, plus
that payload when any message is reused. It is 0 after the cache horizon, on
a model switch, on a route that never recorded a cache read, and for
openai-codex once an earlier message changed (whole-prompt miss, as
`trimTokens` prices it by API, `openai-codex-responses`, not provider name). An unknown lifetime never expires the prefix.
`uncached = prompt − cached`; a rebuild is `uncached ≥ max(--rebuild-min,
0.5 × prompt)`, and the baseline's `misses` applies the same rule to recorded
`input + cacheWrite`. Price = `cacheRead × cached + (cacheWrite on routes that
recorded cache writes, else input) × uncached` at catalog rates, with
long-context tiers chosen as Pi's `calculateCost` does, plus the recorded
output cost (identical across policies). The recorded baseline (usage and
`usage.cost.total`) is the only measured figure; subscription requests report
tokens only. `--json` writes `<out>/replay-eval.json` with session ids and
numbers, no message text or paths. Calibration: on a 6,277-request
Anthropic/openai-codex session, `none` estimated $576.21 against $577.18
recorded and 214 rebuilds against 207 observed misses (before: $3,276 and
2,701). Per route the cost stayed within 15%. Policy deltas remain estimates.

## Live canary and dated reports

The live canary is a development tool with a narrow purpose. Offline defaults make
no provider request.

| Command | Default | Purpose |
| --- | --- | --- |
| `PSC_HINDSIGHT_LIVE=1 … bun run test/hindsight-live.canary.ts` | Not run by `bun test` | Live Hindsight contract with a hard call budget; see [Hindsight memory](./hindsight-memory.md#tests) |

Dated reports record what was measured on their date, with the code and host
versions stated inside. Preserve their provenance; add dated addenda rather
than updating measurements retroactively. Current behavior is described in the
[guide](./guide.md), [configuration](./configuration.md) and
[architecture](../ARCHITECTURE.md).

Research reports in `docs/reports/` and review findings in `docs/findings/`
are local, ignored artifacts, not tracked repository or npm content. Pilot
reports can keep machine-readable `.json` companions beside them. Earlier
copies may remain in Git history; this policy does not erase that history.

External review findings are advisory analyses of a specific revision range,
not release gates or evidence of current behavior.
