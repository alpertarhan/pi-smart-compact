# Changelog

## [Unreleased]

### Changed

- Connect to Compact and Session in either load order. Standalone tool visibility follows saved settings without overriding unrelated tool selections.

### Fixed

- Bundle TypeBox into the Mnemopi worker so it can run outside Pi. Mnemopi handoff recall uses its own deadline.
- Hindsight recall no longer queues behind receipt checks. Late replies can update the ledger until timeout or session shutdown. Only open receipts for the current project and target appear as pending.
- Report optional key configuration and pending saves accurately. A kind filter excludes untyped facts.

## [0.1.0] - 2026-12-07

### Added
- 0.1.0: standalone package with the `smart_recall` and `smart_save_memory` tools and Hindsight receipt tracking, split from `pi-smart-compact`.
