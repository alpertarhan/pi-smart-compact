# Release checklist

Use this checklist before publishing **Smart Compact** as `pi-smart-compact`.

[Documentation](./README.md) · [Evaluation](./evaluation.md) · [Changelog](../CHANGELOG.md)

The product name, command, tool family and configuration namespace remain
aligned. A documentation or visual refresh does not migrate stored data.

> **Approval boundary:** validation, packing and isolated installation do not
> publish anything. Creating a published GitHub release is the explicit
> approval that starts npm publication through Trusted Publishing. Use a draft
> release for preparation; ordinary commits, tags and pull-request CI do not
> publish packages.

Evidence classes and their limits are defined in
[evaluation](./evaluation.md#offline-and-live-evidence). Keep the unpublished
checkout version and the version currently on npm distinct in every note.
Toolchain prerequisites (Bun pin, Node with npm, ripgrep) are listed at the top
of [evaluation](./evaluation.md); `release:audit` also needs network access for
package installation.

## 1. Prepare the candidate

- [ ] Use a distinct prerelease until the release owner approves it, unless the
      release owner explicitly approves a version-specific stable exception.
      Record any exception and missing evidence in the release notes; it is
      not a passing result. Stamp `package.json` and run
      `bun run sync-version` before packing.
- [ ] Move shipped notes from `[Unreleased]` into the dated version in
      `CHANGELOG.md`; never word a candidate entry as if the final release
      check already passed.
- [ ] Update the guide, configuration, evaluation, architecture and migration
      notes for behavior/config changes. Research reports (`docs/reports/`)
      and review findings (`docs/findings/`) stay local, untracked and unpacked.
      Preserve dated evidence; add local reports or addenda instead of rewriting
      it. Existing copies in Git history are not erased by this policy.
- [ ] On a major version change, update the supported-versions row in
      `SECURITY.md`; `release:audit` requires it to read ``Latest `<major>.x` ``.
- [ ] For Claude subscription routes, validate the fresh candidate with the
      chosen compatible OAuth adapter. Record its name, version or commit,
      and paired archive paths and hashes at final packaging — do not
      reconstruct them from memory. Switching adapters needs fresh evidence;
      Smart Compact does not require a specific adapter package. Earlier proofs
      used `pi-claude-oauth-adapter` based on published `0.2.2` plus the
      [final-payload patch, upstream PR #10](https://github.com/minzique/pi-claude-oauth-adapter/pull/10)
      and [cache-stable docs, upstream PR #11](https://github.com/minzique/pi-claude-oauth-adapter/pull/11).
      Keep those build identifiers with their original evidence.
- [ ] Confirm Pi remains a host peer (`">=1.6.1"`) and TypeBox a wildcard peer (`"*"`); neither is bundled.
- [ ] Confirm the on-demand context guide `assets/skills/context-management/SKILL.md` ships in `assets/`.
- [ ] Confirm Mnemopi stays an optional external engine, installed only for `pi-smart-memory`, with TypeBox bundled into its worker (the worker runs as its own Bun process, outside Pi's module aliases) and external in the Pi extension entry, and that `bun` and `@oh-my-pi/pi-mnemopi` remain optional peers pinned to `OPTIONAL_COMPONENTS` (never `optionalDependencies`). Verify a plain install pulls neither in, the failure names the install command for the install root, the installed Node-host worker runs on the user-installed `bun` component under a Pi-style npm root with no Bun on `PATH`, and the fail-closed missing-engine and missing-Bun failures submit no memory request and create no store.
- [ ] Confirm no secrets, local JSONL, SQLite data, backups, or generated
      credentials are tracked or packed.

## 2. Run the deterministic release gate

Run the default checks. The block engine is the only engine, so there is no engine switch to set or unset.

```bash
bun install --frozen-lockfile
bun run release:check
```

`release:check` runs the full local chain: source, scripts, test and bench
typechecking; all tests; the adversarial `gate`; the hot-path `bench`; build;
`release:audit`; and `compat:pi latest`. The audit verifies the packed
manifest/version/peers, supported SECURITY major, package contents
(runtime-only `dist`: exactly `index.js` and `rtk.js` plus declarations;
the Mnemopi worker ships in `pi-smart-memory`), isolated and frozen installs,
extension/tool registration, and (with `audit:all`) the optional Mnemopi worker
through real Node-host tools. It also
runs the installed worker under a Bun-free `PATH` on the user-installed
pinned `bun` component (installed with the command `/smart-compact status` shows into a
Pi-style npm root, then kept across a Pi update) and checks the
install-command, missing-engine and missing-Bun negatives (no store, no
model/network request). `bun run audit:all` adds the session, memory and
co-install audits; CI and the publish workflow run it. Evaluation and report CLIs are source-checkout tools,
not packed: the audit runs all four offline continuation/memory arms of
`scripts/task-eval.ts` under its isolated HOME; scripted transport is not
live quality evidence. The test suite covers storage durability with real
`SessionManager` artifacts aged past 20 days by timestamps — deterministic
aging, not a wall-clock soak — through actual reload and fork.

Run the full chain on the exact candidate. A green result from before any
later change, including UI or documentation edits, does not count. Pull-request
CI includes the adversarial gate, but latest-Pi compatibility runs only on a
schedule or manual dispatch, so a green CI badge does not replace this step.

Then validate the host boundary in an isolated workspace:

```bash
bun run compat:pi 1.6.1
bun run compat:pi latest
bun audit
```

The compatibility runner temporarily pins only its copied workspace; it must
leave source peer ranges and checked-in development pins unchanged.

## 3. Inspect artifacts

```bash
npm pack --dry-run
bun run task-eval --out=/tmp/psc-task-eval-new
```

Check that:

- [ ] packed files are limited to `dist`, `assets/skills/`, README, LICENSE, CHANGELOG, SECURITY, SUPPORT and
      package metadata; `release:audit` requires those files and rejects
      `docs/`, `ARCHITECTURE.md`, sources, tests and local data files;
- [ ] `dist` holds only `index.js`, `rtk.js` and declarations — no
      evaluation/report CLI bundles and no Mnemopi worker;
- [ ] the packed extension registers only `smart_compact`, `smart_context` and
      `smart_tools`. Eager mode shows the first two; lazy mode starts with the loader;
- [ ] no provider route was selected automatically;
- [ ] Data Confidence is honest (legacy evidence may keep it below 85).

The task evaluator defaults to real stock Pi sessions with offline scripted
transport and temporary memory stores. No provider-quality or savings claim
follows from a passing offline report.

## 4. Roll out the RC

The release owner separately approved [11.0.0-rc.2](https://github.com/alpertarhan/pi-smart-compact/issues/313),
11.0.0-rc.3 and 11.0.0-rc.4 for `next` before the independent replay,
live soak and live downgrade checks.

**11.0.0 only:** the release owner approved promoting the rc.4 runtime
to `latest` without completing the independent four-session replay,
the two-machine live observation period, live downgrade and return checks,
or verification of Data Confidence ≥85. These are unverified, not passes.
The [historical replay](./evaluation.md#native-pi-eesv-and-block) and scripted
tests do not replace them. This exception does not apply to future releases.

The [11.1.0 release](https://github.com/alpertarhan/pi-smart-compact/releases/tag/v11.1.0)
also had its own direct stable approval.

**11.2.0 only:** the release owner approved publishing Compact 11.2.0
and Session 0.1.2 directly to stable after the deterministic checks.
The [11.2 candidates](./evaluation.md#continuity-in-1120-rc3) were local
builds. Their paired replays and live development calls do not establish
the independent replay, two-machine observation period, live downgrade
and return, or Data Confidence ≥85. No fresh Claude subscription adapter
check was made. Record these gaps in the release notes; do not carry this
exception forward.

**11.2.1 only:** the release owner approved publishing this patch directly to
stable after the deterministic checks. Six recorded sessions in which 11.2.0
had declined were also replayed with live summary models. The gaps listed for
11.2.0 remain open.

**11.2.2 only:** the release owner approved publishing this patch directly to
stable after the deterministic checks. Recorded compactions were planned again
offline; no live session was run. The gaps listed for 11.2.0 remain open.

After explicit approval to publish an RC, use the npm `next` tag rather than
`latest`. Keep `summaryModel` and `segmentationModel` null unless a separate routing decision
is approved. The release owner decides whether to promote based on the metrics
report (`m` in `/smart-compact status`). The [block-engine
comparison](./evaluation.md#block-engine-comparison) does not replace this
evidence. Runs without a recorded engine outcome alone cannot meet the current
[Data Confidence threshold](./evaluation.md#data-confidence).

Normal evidence required for stable promotion:

- [ ] Pass the frozen replay on four previously unused sessions from at
      least two repositories, with eight compactions per session.
- [ ] Check at least 50 live compactions on two machines over at least three
      days against the agreed thresholds, including live downgrades to
      11.0.0-rc.1 and 10.9.0 and a return to the candidate. Tag the tested commit.
- [ ] Data Confidence is ≥85;
- [ ] no unresolved security, data-loss, cross-session, or cancellation issue.

The preparation-policy block (prepared/used/discarded, discard reasons,
time-to-ready, reuse rate, discarded spend) is measurement only: thresholds,
TTLs, and cooldowns stay manual policy decisions. Route reports keep the
input/cache-read/cache-write/output split, mark estimated usage, and label
subscription (OAuth) routes — never price subscription usage at API rates or
strip cached tokens from quota.

## 5. Publish — explicit approval required

### One-time npm Trusted Publisher setup

In the npm package settings for `pi-smart-compact`, add a **GitHub Actions**
trusted publisher with these exact values:

| Field | Value |
| --- | --- |
| Organization or user | `alpertarhan` |
| Repository | `pi-smart-compact` |
| Workflow filename | `publish.yml` (not `.github/workflows/publish.yml`) |
| Environment | Leave empty; the workflow does not use an environment |
| Publish permission | Allow direct `npm publish`, not only `npm stage publish` |

The current npm default can permit staging only. Direct publication must be
enabled to avoid a manual approval for every package. npm does not verify these
fields when saving; the first successful workflow publication proves the link.
See [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/).

No `NPM_TOKEN` or `NODE_AUTH_TOKEN` secret is needed.
[`publish.yml`](https://github.com/alpertarhan/pi-smart-compact/blob/main/.github/workflows/publish.yml)
uses a GitHub-hosted runner, `id-token: write`, Node 26.15.0, npm 12.2.3 and
the Bun version pinned in `package.json`. npm obtains short-lived OIDC
credentials and automatically attaches provenance for this public repository.
Keep these versions and the workflow filename aligned when changing tooling.

### Packages and tags

One repository publishes three npm packages; compact (`packages/compact`) is private and never published. Each release is one package, selected by its tag, and the workflow publishes from that package's directory:

| Package | Tag | Directory |
| --- | --- | --- |
| `pi-smart-compact` | `v<version>` | repo root |
| `pi-smart-session` | `pi-smart-session-v<version>` | `packages/session` |
| `pi-smart-memory` | `pi-smart-memory-v<version>` | `packages/memory` |

The workflow requires the exact root version in `package.json` on npm before
either standalone release. Publish Compact first and confirm it in the
registry. Release only add-ons with new versions, then verify the packages
together. Use `next` for prereleases and `latest` for approved stable
versions. Never pair the add-ons with a bundled root.

For 11.2.0, publish `v11.2.0` first, then `pi-smart-session-v0.1.2` at
the same commit. Both use npm `latest`. Keep Compact as the latest GitHub
release and leave Memory 0.1.1 untouched.

Configure a trusted publisher (same values as above, same `publish.yml`)
for each standalone package on npm. The workflow builds all packages and
runs `audit:all` (per-package pack audits and every co-install order)
before `npm publish`. Packing Session or Memory fails if its build output
is missing. Run `bun run build:all` before `bun run audit:all` locally.

### Release an approved version

1. Merge the version, generated `VERSION`, changelog and release documentation
   through a PR into `main`, with required CI passing. Complete the checks above.
2. Create a GitHub release at that exact `main` commit with the tag from the table above,
   matching that package's `package.json`. Include upgrade notes and the actual validation
   evidence; document any explicitly approved exception.
3. For a SemVer prerelease, mark the GitHub release **pre-release**. For a stable
   version, leave that flag off. Publish the release, not just its tag.
4. Follow **Actions → Publish to npm**. The workflow rejects tags that do not
   match the package version, mismatched prerelease flags and commits outside
   `main`. Prereleases publish to npm `next`; stable versions publish to `latest`.

The workflow checks minimum-Pi compatibility and dependency advisories, then
calls `npm publish`. The root's existing `prepublishOnly` hook runs the full
`release:check`, including the packed install audit and latest-Pi compatibility,
before uploading. It never uses `--ignore-scripts` to bypass these gates.

If the first run fails authentication, check the exact owner/repository/workflow
fields, the empty environment and direct-publish permission on npm. After fixing
the configuration, rerun the failed Actions job; do not publish manually to
mask a broken OIDC setup. Once a version is published, it is immutable: a new
package change needs a new version, not a republish or a moved release tag.

## 6. After publishing

1. Confirm **Publish to npm** completed successfully. A published GitHub release
   alone does not prove the package reached npm.
2. Check the registry version, dist-tag, integrity and provenance:

   ```bash
   VERSION=$(node -p 'require("./package.json").version')
   npm view "pi-smart-compact@$VERSION" version dist.integrity dist.attestations _npmUser --json
   npm view pi-smart-compact dist-tags --json
   curl --fail --silent --show-error "https://registry.npmjs.org/pi-smart-compact/$VERSION"
   ```

   The registry records a version some minutes after the workflow prints
   `+ pi-smart-compact@<version>` (about 2 minutes for 10.6.1, 7 for 10.6.2).
   A 404 in that window is not a failed publish: wait, then confirm that
   the **raw registry JSON** has `_npmUser.trustedPublisher.id: "github"`
   and its `dist.integrity` matches the workflow log's `npm notice integrity`
   line. `npm view` may format `_npmUser` as a person string and omit its
   nested publisher metadata; use the raw response above for that check.
   Do not rerun the workflow or
   publish locally meanwhile; a published version is immutable.

3. Install the exact version through Pi in a clean profile, then re-run tool
   registration, one manual compaction and the local metrics report; with `pi-smart-memory` also installed, `smart_recall`.
4. Keep monitoring active through the agreed observation window;
   successful publication is not production-quality evidence.
