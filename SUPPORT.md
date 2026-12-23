# Support

For usage questions or bug reports about Smart Compact, Session or Memory,
open an issue in this repository:

<https://github.com/alpertarhan/pi-smart-compact/issues>

For Pi Coding Agent core behavior that reproduces **without** this extension,
use the upstream Pi repository:

<https://github.com/earendil-works/pi>

Start with the [user guide](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md) and
[configuration reference](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/configuration.md).

## Before you file

Helpful things to include:

- versions of the affected packages (`pi-smart-compact`, `pi-smart-session`,
  `pi-smart-memory`) and whether they came from npm or a source checkout
- Pi Coding Agent version
- for compaction issues, the mode and the summary and map models; include the checkout commit if known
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

- `/smart-compact extensions`: check which add-ons loaded after `/reload`.
- `/smart-compact status`: inspect local readiness and recent issues. In
  the TUI, `m` opens metrics and `s` scans storage. Neither writes a report
  into the transcript. Without a UI, status prints both reports.
- For a missing decision, include the **Handoff visibility** totals if
  available. They cover multiple runs, not individual decisions. Compare
  **Key Decisions** with the original message and share only a redacted
  example. Do not attach a raw session.
- Restart Pi with `DEBUG=smart-compact` to see full stacks for a failure

For security issues, see [`SECURITY.md`](./SECURITY.md); please do **not**
open a public issue for vulnerabilities.
