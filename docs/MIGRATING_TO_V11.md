# Migrating to v11

> Current documentation: [guide](./guide.md) · [configuration](./configuration.md) ·
> [documentation index](./README.md). Full list of changes: [CHANGELOG](../CHANGELOG.md).

## Updating within 11.x

From 11.0 or 11.1, update Compact directly to 11.2.0. If you use Session,
update it to 0.1.2 for the new anchor views. Memory stays at 0.1.1.
No settings or data migration is required. Run `/reload` and check
`/smart-compact extensions`. The [update steps](./guide.md#update-an-existing-installation)
also cover installs pinned to an older version or the `next` tag.

New summaries check the source and scope of a user decision before
replacing it. An older choice without a matching source may appear without
the `User:` label or be withheld. Check the original message before acting.
Older summaries are not rewritten.

## Before you update

For a bundled installation (10.x or earlier, or 11.0 before rc.3):

- Pi 1.6.1 or newer and Node.js 22.19 or newer are required.
- Nothing needs editing in `settings.json`: removed keys are ignored.
- With `pi-smart-memory` loaded, memory tools need Mnemopi or Hindsight whether or not `memoryBackend` is stored.
- `pi-smart-compact` is now compaction only. Session navigation (`smart_navigation`,
  anchors, pivots, handoff) comes from `pi-smart-session` and project memory
  (`smart_recall`, `smart_save_memory`) from `pi-smart-memory`. Both are optional
  and never installed for you; loading one is the opt-in and needs
  no new setting. Tool and command names, stored data and shared settings are unchanged.
- Install stable `pi-smart-compact` 11.x (`pi install npm:pi-smart-compact`)
  before you add either package. Never run them next to 10.9
  or older, or an earlier 11.0 release candidate that bundled these features: the same tools can register twice.
- Run `/reload` after adding a package. If you resumed a bundled session with Compact
  alone, Pi can remember the missing tools as inactive even after the package loads.
  Check `/smart-compact extensions` for loaded packages and `/tools` for the active
  selection. There is no need to recreate the session or save the same memories again.
- Without Session, there are no new anchors and no handoff command. With Session but
  without Memory, handoff uses only the note, anchors, ledger and `pinPaths`. Compact
  makes no memory calls or backend checks. See `/smart-compact extensions` for setup.

## Removed settings

Smart Compact shows a notice once per session for a stored value that differs from the
old default (`/smart-compact status` also lists it); a stored old default is dropped silently. Delete the key to clear
the notice. [Legacy and removed keys](./configuration.md#legacy-and-removed-keys)
lists every key with its old default.

- `profile`: use `mode`. A stored `profile` still picks the mode while `mode` is unset.
- `autoTrimBreakEvenRequests`, `autoTrimMinSavingChars`, `hindsightRecallMaxTokens`,
  `contextAnchorCacheEnabled`, `contextAnchorStatusEnabled`, `contextGuidanceEnabled`,
  `contextPressureOnly`, `focusWeighting`, `codexMaxCallMs`, `pendingFingerprintTtlMs`:
  fixed at their old defaults; the behavior is always on.
- `compactionEngines`, `telemetryChannel`, `contextGraphEnabled`, `hindsightLocalFallback`,
  `providerContextEditing`, `promptCacheRoutingEnabled`, `adaptiveDamageFeedback`,
  `onlineDamageMonitor`, `visualArchiveEnabled`: removed with their features (below).
- `verificationModel` and `zeroCallEnabled`: removed with the old engine; the summary model runs every reduce step. In `profiles`, `minChunkTokens` and `maxChunkTokens` are ignored. Non-default values produce a notice. `segmentationModel` stays and is now the route for batch notes (the map route); `singlePassMaxTokens` stays.
- `SMART_COMPACT_LOG_CACHE_MAX` is ignored.
- `SMART_COMPACT_ENGINE` is ignored: the opt-in engine switch is gone.

## Removed features

| Removed | What to do |
| --- | --- |
| Local context graph and `memoryBackend: "local"` | Memory uses Mnemopi (the default; it needs its optional component and Bun, and `/smart-compact status` shows the install command) or Hindsight. Old facts are not migrated and `~/.pi/agent/.cache/smart-compact/context-graph.sqlite` stays on disk; delete it when you no longer need it. `/smart-compact forget` is gone. |
| Old Extract → Explore → Synthesize → Verify engine, its synthesis cache and coverage score | Nothing; `block/1` is the only engine and assigns no coverage score. Earlier summaries are not rewritten and old state is still read. Old project fingerprint files under `.cache/smart-compact/projects/` are untouched but no longer used; delete them if you like. See the [release checklist](./RELEASE.md#4-roll-out-the-rc) for the checks required before stable. |
| Provider-native compaction engine | Nothing; Smart Compact's own engine is used. Pi's `/compact` and the `native-hook` trigger work as before. |
| Image snapshots, `@resvg/resvg-js` | Nothing; summaries are text only. |
| Anthropic server cleanup, prompt cache routing | Nothing. |
| Damage feedback and monitor | Nothing; lost details are still checked at the next compaction. |
| HTML metrics dashboard, `dashboard` tool parameter | Use `/smart-compact status`; `m` opens metrics and `s` scans storage. |
| pi-toolkit context-hook support | Do not run that hook alongside Smart Compact. |

## Changed behavior

- `smart_navigation` with `action=recall` (agent use) reads only the current
  project. Search all projects from the anchors list (`/smart-compact context`).
- A stored `memoryBackend: "local"` is treated as Mnemopi, with a warning.
- Sessions saved with a version 1 or 2 policy (before 9.6.0) resume with the configured defaults.
- `backupDir` must be absolute or start with `~/`; a relative path is rejected and the default folder is used.

## Rollback

- **To 11.1:** reinstall `npm:pi-smart-compact@11.1.0` with `pi install`
  and, if present, `npm:pi-smart-session@0.1.1`. Leave Memory at 0.1.1.
  Run `/reload`. This changes the extensions, not existing summaries or files.
- **To the 10.9 bundle:** remove Session and Memory first if installed.
  Then run `pi install npm:pi-smart-compact@10.9.0` and `/reload`. Leaving
  either add-on installed would register the same tools twice.
