# pi-smart-memory

Project memory for [Pi](https://github.com/earendil-works/pi): the `smart_recall` and `smart_save_memory` tools over a Mnemopi (local, default) or Hindsight (remote) backend, without the rest of Smart Compact.

## Install

```
pi install npm:pi-smart-memory
```

Requires Pi 1.6.1+ and Node.js 22.19+. Run `/reload` after installing.
Memory works on its own. If you also use Compact, update it first:
`pi install npm:pi-smart-compact`. Do not pair this package with older
bundles (10.x and 11.0 before rc.3); the tools would register twice.

Memory refuses the home directory and filesystem root, even via symlinks or a Git root. If your home is a dotfiles repository, use a project with its own Git root.

Missing settings select Mnemopi. Unreadable settings, an unknown `memoryBackend` or an invalid destination or key setting for the selected store pause Memory. Fix the setting named in the message and retry. No facts are moved.

## Mnemopi

The local Mnemopi backend needs the optional `@oh-my-pi/pi-mnemopi`
component and Bun. Neither is installed by default. A tool failure message
shows the exact install command. The database is
`<agent dir>/smart-compact-memory/mnemopi/<project>/memory.sqlite`;
`<agent dir>` is `~/.pi/agent` or `$PI_CODING_AGENT_DIR` when set, and
`mnemopiDataDir` overrides the base directory.

## Hindsight

Hindsight needs neither component. Set `memoryBackend` to `"hindsight"`,
configure an existing server URL and name a bank. If you need an API key,
`hindsightApiKeyEnv` takes the environment variable's name, not its value.
A configured destination does not prove reachability. An accepted write
does not prove indexing. See [setup and receipt states](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/hindsight-memory.md).

## With and without the other packages

Handoff recall happens only when this package and `pi-smart-session` are both loaded. Without Smart Compact there is no settings screen: settings are read from the same Smart Compact settings file, so edit it by hand. With it, `/smart-compact extensions` shows whether this package is not loaded, needs setup or is ready. `toolLoading: "off"` hides the tools from the agent, not the package's tracking or human commands.
