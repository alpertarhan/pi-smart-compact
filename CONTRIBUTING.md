# Contributing

Build **Smart Compact**, the `pi-smart-compact` extension for Pi Coding Agent.

[Documentation](./docs/README.md) · [Architecture](./ARCHITECTURE.md) · [Release checklist](./docs/RELEASE.md)

Use one public name: **Smart Compact**. Keep the established package name,
`/smart-compact` command, `smart_*` tools, `smartCompact` settings, stored paths
and reference formats unchanged. Branding is not a data migration.

The project sits between product UX, LLM orchestration and deterministic safety
checks. Good contributions keep all three in balance.

## Project principles

1. **Hygiene and recoverability before summarization.** Prefer keeping noise
   out of context, or keeping it retrievable, over replacing history.
2. **Deterministic facts before LLM inference.** If something can be
   extracted, validated or repaired without an LLM call, prefer that path.
3. **Preserve the agent's working state.** Goals, files, decisions, errors,
   constraints and open loops must survive; verification is a guard, not a
   guarantee that every detail survives.
4. **Memory stays confined and confirmed.** Cross-session memory uses one
   selected backend; explicit saves follow `requireApproval`, and no backend
   receives facts derived from compactions.
5. **Minimize documentation drift.** Update docs in the same change as
   behavior or metadata.
6. **Edit the source of truth.** `dist/` is build output; brand exports come
   from the editable SVG masters in [the identity guide](./docs/identity.md#regenerate-the-exports).

## Local setup

Prerequisites: Bun 1.4.5 (the `packageManager` pin), Node >=22.19 with npm on
`PATH` (the release audit smokes the packed extension under Node), `rg`
(ripgrep) on `PATH` for the offline task evaluation inside the audit, and
network access for package installation.

```bash
bun install --frozen-lockfile
bun audit
bun run typecheck
bun run build:all
bun test
bun run gate
bun run bench
bun run audit:all
```

These are the pull-request CI `verify` steps in
[`.github/workflows/ci.yml`](./.github/workflows/ci.yml), which pins Bun to the
`packageManager` version and installs ripgrep before the audit. `build:all`
builds the root, session and memory packages; `audit:all` runs
`release:audit` plus the `release:audit:session`, `release:audit:memory` and
`release:audit:co-install` checks on them. The adversarial
gate runs on pull requests and pushes. A separate scheduled or manually
dispatched CI job runs `bun run compat:pi` against the latest Pi in an isolated
workspace. The full local `bun run release:check` includes that compatibility
check as well; the locked minimum host is checked with
`bun run compat:pi 1.6.1`.

The development install overrides `undici` to `8.12.3`, `cross-spawn` to
`7.1.2`, `minimatch` to `11.0.10` and `ws` to `8.23.1` because the supported Pi
SDKs pin older or vulnerable versions of them (Pi 1.6.1 pins `cross-spawn`
`7.0.6` and `minimatch` `11.0.3`). Remove each override once the
pinned SDK's own dependency is patched. This fixes the checkout/CI dependency tree, not
an installed user's Pi host; npm does not inherit a dependency's overrides.

To try a checkout in Pi, run `bun run build` and install the checkout path
(`pi install /path/to/pi-smart-compact`; Pi loads `dist/index.js` through
`package.json#pi`). Rebuild after each change; never edit `dist/` directly.

## Repository map

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the full design, organized as
context hygiene, recoverable continuity, verified compaction and optional
cross-session memory.

```text
src/
  index.ts            root composition: claims and registers the three packages
  rtk.ts              optional RTK companion entry point
packages/compact/src/ compaction: commands, hooks, tools, pipeline
  index.ts            host lifecycle wiring (registerCompact)
  app/                orchestration: pipeline, context control, policy
    steps/            ten typed pipeline stages (prepare … metrics)
  domain/             pure semantics, no I/O
  phases/             default engine (explore / synthesize / verify)
  engine/             experimental block engine (scan / reduce / render)
  infra/              external-world adapters (llm, services, synthesis cache)
  ui/                 TUI status, undo and settings lists, overlays
  utils/              focused helpers (extraction, state, cache, …)
packages/session/src/ anchors, navigation and cache marker (pi-smart-session)
packages/memory/src/  smart_recall, smart_save_memory, Mnemopi and Hindsight (pi-smart-memory)
packages/shared/src/  shared by compact, session, memory and src/, bundled into dist
  constants.ts        version, thresholds, prompts, config keys
  types.ts            shared types and discriminated unions
  app/ domain/ infra/ ui/ utils/
                      config, scrubbing, paths, tokens, navigation data, …

assets/               shipped runtime files (packed)
  skills/context-management/SKILL.md
                      agent context guide, read only on request via smart_tools
scripts/              build, audit, compatibility and evaluation CLIs
bench/                hot-path benchmark gate
test/                 cross-package, lifecycle and release tests
packages/*/test/      unit and integration tests per package
docs/                 guide, configuration, evaluation, release, migration
  assets/             brand files (banner, package image); not runtime assets
  reports/            dated reports and pilots (historical; not packed)
  findings/           external review findings (advisory; not packed)
.github/              CI workflow, Dependabot, issue and PR templates
dist/                 build output (generated; not committed)
```

The npm package contains `dist/`, `assets/skills/` (not
`assets/README.md`), plus the root README.md, LICENSE, CHANGELOG.md,
SECURITY.md and SUPPORT.md (`package.json#files`, enforced by
`bun run release:audit`).
Shipped docs link to repository-only files, such as reports, findings or this
guide, with absolute GitHub URLs; other links stay relative.

## Development workflow

### 1. Edit the source of truth

Runtime behavior belongs in `packages/*/src/` (`src/` holds only the composition entry and the RTK companion); never patch `dist/` by hand. For a docs-only
change, edit the page that owns the topic (below). For branding, edit the appropriate master
SVG and regenerate its exports using [the identity guide](./docs/identity.md#regenerate-the-exports).

### 2. Keep version metadata synchronized

A release-worthy change keeps these in step:

- `package.json`
- `packages/shared/src/constants.ts` (`VERSION`, rewritten by `scripts/sync-version.ts` at build time)
- `CHANGELOG.md`

### 3. Keep docs aligned

Update the page that owns the topic:

| Topic | Page |
| --- | --- |
| Landing page, install, quick start | `README.md` |
| Documentation index | `docs/README.md` |
| Naming, visual identity and asset exports | `docs/identity.md` |
| Everyday usage, commands, recovery, storage | `docs/guide.md` |
| Every setting and strategy | `docs/configuration.md` |
| Evaluation commands and evidence limits | `docs/evaluation.md` |
| System design and invariants | `ARCHITECTURE.md` |
| Hindsight backend | `docs/hindsight-memory.md` |
| Compaction-safe notifications | `docs/message-delivery.md` |
| Release process | `docs/RELEASE.md` |
| Contributor workflow | `CONTRIBUTING.md` |
| Vulnerability reporting, data handling | `SECURITY.md` |
| Support routing | `SUPPORT.md` |

Research reports in `docs/reports/` and review findings in `docs/findings/`
are local, ignored artifacts: do not track or package them. Preserve their
measurements, dates and revision limits; add dated reports or addenda rather
than rewriting evidence. Removing tracking does not erase earlier Git history.
The tracked `docs/MIGRATING_TO_V8.md` remains a historical migration guide.

### 4. Run validation before shipping

```bash
bun run release:check      # typecheck, test, gate, bench, build, release:audit, compat:pi latest
bun run compat:pi 1.6.1
bun audit
```

## Testing guidance

Keep nearby tests telling a coherent story:

- extraction logic → `packages/compact/test/extraction.test.ts`
- exploration heuristics / parsing → `packages/compact/test/exploration.test.ts`
- synthesis / end-to-end evaluation → `packages/compact/test/eval.test.ts`
- verification / repair → `packages/compact/test/verify.test.ts`
- block engine → `packages/compact/test/block-*.test.ts`. For shared lifecycle
  changes run `bun test` with `SMART_COMPACT_ENGINE` unset and again with
  `SMART_COMPACT_ENGINE=block`. Check both the stored state and the visible
  summary; see the [comparison](./docs/evaluation.md#block-engine-comparison).
- state / delta / open loops → `packages/compact/test/state.test.ts`
- token logic / provider caps → `packages/compact/test/tokens.test.ts`
- incremental cache merge → `packages/compact/test/cache.test.ts`
- typed stage chain / lifecycle → `packages/compact/test/stage-machine.test.ts`
- pending slot / cross-session guard → `packages/compact/test/pending-slot.test.ts`
- checkpoint, rewind, trimming → `test/context-control.test.ts`
- tool-output artifacts and long-session storage → `packages/compact/test/tool-artifacts.test.ts`, `packages/compact/test/long-session-storage.test.ts`
- standalone packages and co-install → `test/standalone-*.test.ts`, `test/co-install.test.ts`
- memory backends → `packages/memory/test/memory-backend.test.ts` and the Hindsight/Mnemopi tests

Change summary structure, verification rules or state persistence only with
tests that would catch a consumer-visible regression. Evaluation
tooling, and what their results can claim, are described in
[`docs/evaluation.md`](./docs/evaluation.md). Never run live provider or memory
server evaluations without explicit approval of their cost and data exposure.

## Documentation standards

- English, plain text, no emojis.
- Prefer durable wording over volatile repository snapshots; avoid hardcoded
  counts such as line, module or passing-test totals.
- Release numbers must match current metadata. Keep the unpublished checkout
  version and the latest npm release distinct.
- Use current configuration keys (`smartCompact`, not only legacy aliases) and
  exact UI labels from `packages/*/src/ui`.
- Prefer relative links between shipped pages. Use absolute GitHub URLs for
  repository-only content; never leave an installed-package link pointing at
  an excluded file. Keep linked headings stable.
- Do not claim that all details survive losslessly, that the verifier proves
  semantic truth, or that offline results prove live quality or cost.

## Release hygiene

1. Sync `package.json` and `packages/shared/src/constants.ts` (`bun run sync-version`).
2. Update `CHANGELOG.md`.
3. Run `bun run release:check`, the locked compatibility check and `bun audit`.
4. Spot-check docs for drift.

See [`docs/RELEASE.md`](./docs/RELEASE.md) for the full checklist, including
approval requirements.

## Security and privacy

Do not include secrets, private session logs, proprietary source or unredacted
tool output in issues, pull requests, tests or screenshots. Use GitHub Security
Advisories for vulnerabilities; see [`SECURITY.md`](./SECURITY.md).

## Pull request expectations

- a clear problem statement
- the smallest reasonable change set
- tests for behavior changes
- docs updates when user-facing behavior changes
- explicit notes for trade-offs and known limitations

## Notes

- The legacy `semanticCompact` configuration key is still read for backward
  compatibility.
- Deterministic extraction, verification and repair are core features, not
  optional polish.
