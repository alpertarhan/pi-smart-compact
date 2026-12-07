# pi-smart-memory

Project memory for [Pi](https://github.com/earendil-works/pi): the `smart_recall` and `smart_save_memory` tools over a Mnemopi (local, default) or Hindsight (remote) backend, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-memory
```

Install the root package `pi-smart-compact` **or** the standalone packages. Installing both is safe (the extension loaded first provides the memory surface and the other registers nothing) but not a supported combination. A pre-guard root (10.9 and older) next to this package registers the tools twice: update the root first.

## Mnemopi

The local Mnemopi backend needs the optional `@oh-my-pi/pi-mnemopi` component and Bun. Neither is installed by default; a tool failure message shows the exact install command. The database is `<agent dir>/smart-compact-memory/mnemopi/<project>/memory.sqlite`; `<agent dir>` is `~/.pi/agent` or `$PI_CODING_AGENT_DIR` when set, and `mnemopiDataDir` overrides the base directory. Hindsight needs no component.

## Without Smart Compact

Session handoff recall is part of Smart Compact and is not available here. Settings are read from the same Smart Compact settings file; this package has no settings screen, so edit that file by hand.
