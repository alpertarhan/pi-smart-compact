# pi-smart-session

Session navigation for [Pi](https://github.com/earendil-works/pi): the `smart_navigation` tool (anchors, views, recall across sessions in the same project, pivots with a carryover) and the session lifecycle handlers behind it, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-session
```

Requires Pi 1.6.1+ and Node.js 22.19+. Run `/reload` after installing.
Session works on its own. If you also use Compact, update it first:
`pi install npm:pi-smart-compact`. Older bundles (10.x and 11.0 before
rc.3) register the same tools twice. No anchor migration is required.

## What changed since my last handoff?

Use `smart_navigation` to read the newest compaction anchor on the active
branch, then compare an **older** compaction anchor by its exact entry ID:

```jsonl
{"action":"view","target":"latest-compaction"}
{"action":"view","target":"<older anchor entry ID>","include_delta":true}
```

Session 0.1.2 and Compact 11.2.0 can count added, updated, closed,
reopened, superseded and missing entries across linked compactions.
A missing entry is not necessarily closed. Without a later comparable
block, or without Compact, `delta` is `"unknown"`, not zero. These counts
describe the record, not a filesystem diff.

## Commands and handoff

- `/smart-session` opens the anchor list in the TUI.
- `smart_navigation(action="view", target="latest")` reads this branch's newest anchor. Use `latest-compaction` or `compaction` for its newest compaction anchor. Exact IDs, names and labels take precedence. These shortcuts never redirect a pivot.
- Targeted views are historical. `newer_events_available` indicates later entries on this branch, not permission to repeat an earlier action.
- `/smart-session handoff [dry-run] [-- note]` prepares a new session. Use `dry-run` to preview the seed without opening it.
- With Compact, `/smart-compact context` and `/smart-compact handoff` open the same actions.

Handoff uses the note, an eligible anchor, pinned paths and Compact's
ledger when available. An anchor superseded by a newer compaction or
context edit remains viewable but does not seed the handoff. With
Memory loaded, **even a preview** can query the selected backend,
including when agent tools are off. Without Memory, no recall runs.

## Claude prompt cache

Session keeps a cache marker on the newest anchor and follows Pi's cache retention:

- **Short retention** (Pi's default): the five-minute cache. With Pi's `"cacheWarming": "idle"`, Pi refreshes large prompts during tool runs and for up to 30 minutes between runs. Each refresh is a one-token request. In Pi 1.12.0 the refreshes between runs stop when an extension handles `turn_end`, as Compact does, and the session holds a compaction summary or a hidden message ([pi#10956](https://github.com/earendil-works/pi/issues/10956)). Long retention does not depend on them.
- **Long retention** (`PI_CACHE_RETENTION=long`): `smartCompact.contextCacheRetention` decides. `auto` uses the five-minute cache until the first pause over five minutes, then the one-hour cache. `long` uses the one-hour cache from the start.

There is no "always five minutes" value for long retention: Pi would still expect a one-hour cache and refresh it too late. Use short retention instead.

## Without Smart Compact

Without `pi-smart-compact` there is no compaction controller: anchors are recorded, but no context cleanup follows them, and the context-pressure badge is not shown. Settings are read from the same Smart Compact settings file; existing anchors and settings are kept. `toolLoading: "off"` hides `smart_navigation` from the agent, not the human commands.
