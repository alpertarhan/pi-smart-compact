# pi-smart-session

Session navigation for [Pi](https://github.com/earendil-works/pi): the `smart_navigation` tool (anchors, views, recall across sessions in the same project, pivots with a carryover) and the session lifecycle handlers behind it, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-session
```

Installing the package is the opt-in: no extra enabled setting. It registers only its own feature and connects to `pi-smart-compact` and `pi-smart-memory` over Pi's event bus when they are loaded, in either order (`/reload` after installing). Do not run it next to 10.9 or older, or an earlier 11.0 release candidate that bundled session in the root: the tools register twice. If you use `pi-smart-compact`, install the stable 11.x package first (`pi install npm:pi-smart-compact`). Compact 11.0.0-rc.3 and rc.4 also support the separate packages.

## Commands and handoff

- `/smart-session` opens the anchor list in the TUI.
- `smart_navigation(action="view", target="latest")` reads this branch's newest anchor. Use `latest-compaction` or `compaction` for its newest compaction anchor. Exact IDs, names and labels take precedence. These shortcuts never redirect a pivot.
- `/smart-session handoff [dry-run] [-- note]` prepares a new session. Use `dry-run` to preview the seed without opening it.
- With Compact, `/smart-compact context` and `/smart-compact handoff` open the same actions.

Without Memory, handoff uses the note, anchor, pinned paths and Compact’s ledger when available. No memory query runs. With Memory, a human handoff can request recall even if agent tools are off.

## Without Smart Compact

Without `pi-smart-compact` there is no compaction controller: anchors are recorded, but no context cleanup follows them, and the context-pressure badge is not shown. Settings are read from the same Smart Compact settings file; existing anchors and settings are kept. `toolLoading: "off"` hides `smart_navigation` from the agent, not the human commands.
