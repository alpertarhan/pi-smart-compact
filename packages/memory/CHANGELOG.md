# Changelog

## [Unreleased]

## [0.1.1] - 2026-12-17

- Refuse project memory at the home directory or filesystem root, including symlinks and directories that inherit a home Git repository. Existing facts are not migrated.
- Pause reads, saves and resolution when settings are unreadable or the selected destination or key is invalid. Missing settings still select Mnemopi, and inactive-store settings do not block the selected store.
- Distinguish Hindsight document replacements from retries. Report unconfirmed indexing without hiding recall results.
- Update the optional Mnemopi engine to 19.6.1. Use the install command shown for this version of Memory.

## [0.1.0] - 2026-12-14

### Added

- Standalone package with the `smart_recall` and `smart_save_memory` tools and Hindsight receipt tracking, split from `pi-smart-compact`.

### Changed

- Connect to Compact and Session in either load order. Standalone tool visibility follows saved settings without overriding unrelated tool selections.

### Fixed

- Bundle TypeBox into the Mnemopi worker so it can run outside Pi. Mnemopi handoff recall uses its own deadline.
- Hindsight recall no longer queues behind receipt checks. Late replies can update the ledger until timeout or session shutdown. Only open receipts for the current project and target appear as pending.
- Report optional key configuration and pending saves accurately. A kind filter excludes untyped facts.
