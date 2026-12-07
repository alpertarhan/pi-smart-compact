# pi-smart-session

Session navigation for [Pi](https://github.com/earendil-works/pi): the `smart_navigation` tool (anchors, views, pivots with a carryover) and the session lifecycle handlers behind it, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-session
```

Install the root package `pi-smart-compact` **or** the standalone packages. Installing both is safe (the extension loaded first provides the session surface and the other registers nothing) but not a supported combination.

## Without Smart Compact

This package has no compaction controller: anchors are recorded, but no context cleanup follows them, and the context-pressure badge is not shown. Settings are read from the same Smart Compact settings file.
