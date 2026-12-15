# Changelog

## [Unreleased]

- Keep the requested anchor on the branch when viewing or pivoting to the second anchor in a tool batch, including batches that start with a read.

## [0.1.0] - 2026-12-14

### Added

- Standalone package with the `smart_navigation` tool and session navigation handlers, split from `pi-smart-compact`.

### Changed

- Connect to Compact and Memory in either load order. Handoff works without Memory and lists only available ways to recover evidence.
- Use direct calls for anchor and pivot. Standalone navigation follows the saved tool settings.
- Keep anchor selection and handoff controls visible after a terminal resize.
