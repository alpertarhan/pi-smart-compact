# Support

For usage questions or bug reports about **Smart Compact** (the
`pi-smart-compact` package), open an issue in this repository:

<https://github.com/alpertarhan/pi-smart-compact/issues>

For Pi Coding Agent core behavior that reproduces **without** this extension,
use the upstream Pi repository:

<https://github.com/earendil-works/pi>

Start with the [user guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md) and
[configuration reference](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md).

## Before you file

Helpful things to include:

- `pi-smart-compact` version (shown in the `/smart-compact` command
  description, or in `package.json`), and whether it is a published npm
  release or a source checkout
- Pi Coding Agent version
- for compaction issues, the mode and whether the experimental block engine
  was enabled (`SMART_COMPACT_ENGINE=block`); include the checkout commit if known
- the surface involved: a `/smart-compact` subcommand, an agent tool
  (`smart_tools`, `smart_navigation`, `smart_compact`, `smart_context`,
  `smart_recall` or `smart_save_memory`), or automatic compaction (and which
  `autoTriggerStrategy`)
- the selected memory backend, if memory is involved
- other context-editing or compaction extensions you have loaded; Smart
  Compact warns at session start when it recognizes one
- relevant non-secret `smartCompact` configuration
- redacted error output or logs

## Self-service diagnostics

- `/smart-compact status`: local readiness, effective settings, recent issues
  and a storage summary; nothing is sent to a provider. `m` writes the metrics
  report and the read-only storage inventory into the transcript
- Restart Pi with `DEBUG=smart-compact` to see full stacks for a failure

For security issues, see [`SECURITY.md`](./SECURITY.md); please do **not**
open a public issue for vulnerabilities.
