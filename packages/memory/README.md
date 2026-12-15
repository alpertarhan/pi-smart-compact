# pi-smart-memory

Project memory for [Pi](https://github.com/earendil-works/pi): the `smart_recall` and `smart_save_memory` tools over a Mnemopi (local, default) or Hindsight (remote) backend, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-memory
```

Installing the package is the opt-in: no extra enabled setting. It registers only its own feature and connects to `pi-smart-compact` and `pi-smart-session` over Pi's event bus when they are loaded, in either order (`/reload` after installing). Do not run it next to 10.9 or older, or an earlier 11.0 release candidate that bundled memory in the root: the tools register twice. If you use `pi-smart-compact`, install the stable 11.x package first (`pi install npm:pi-smart-compact`). Compact 11.0.0-rc.3 and rc.4 also support the separate packages.

Memory refuses the home directory and filesystem root, even via symlinks or a Git root. If your home is a dotfiles repository, use a project with its own Git root.

Missing settings select Mnemopi. Unreadable settings, an unknown `memoryBackend` or an invalid destination or key setting for the selected store pause Memory. Fix the setting named in the message and retry. No facts are moved.

## Mnemopi

The local Mnemopi backend needs the optional `@oh-my-pi/pi-mnemopi` component and Bun. Neither is installed by default; a tool failure message shows the exact install command. The database is `<agent dir>/smart-compact-memory/mnemopi/<project>/memory.sqlite`; `<agent dir>` is `~/.pi/agent` or `$PI_CODING_AGENT_DIR` when set, and `mnemopiDataDir` overrides the base directory. Hindsight needs no component: set an existing server URL and an explicit bank (`hindsightApiKeyEnv` is optional). Configuration present does not prove the server is reachable, and there is no fallback to the other store. Existing memories, refs and settings are kept when you add or remove this package.

## With and without the other packages

Handoff recall happens only when this package and `pi-smart-session` are both loaded. Without Smart Compact there is no settings screen: settings are read from the same Smart Compact settings file, so edit it by hand. With it, `/smart-compact extensions` shows whether this package is not loaded, needs settings or is ready. `toolLoading: "off"` hides the tools from the agent, not the package's tracking or human commands.
