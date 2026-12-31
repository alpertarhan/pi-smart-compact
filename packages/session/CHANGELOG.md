# Changelog

## [Unreleased]

## [0.1.3] - 2026-12-31

- Stop writing cached history to Anthropic's prompt cache twice when Pi uses long retention. A new anchor used to rewrite everything since the previous one, and the part after it expired after five minutes. Message markers now share one lifetime: five minutes until the branch has its first pause longer than that, then one hour. Set `contextCacheRetention` to `long` to use one hour from the start.
- Suggest anchors for larger stages of work, together with other tool calls. In one user's sessions, 153 of 163 anchors were the only call in their turn, so each one read the whole context again.

## [0.1.2] - 2026-12-23

- Read the newest anchor or compaction on this branch with `view` and `latest` or `latest-compaction`. Exact names and labels take precedence. Pivot still requires an exact target.
- Show whether an anchor has newer entries. With Compact 11.2.0, request change counts between comparable compactions with `include_delta`. Without a comparable later block, the result is `unknown`.
- Keep conditions together in handoffs. Skip stale compaction anchors and exclude revoked goals from the ledger and memory queries.

## [0.1.1] - 2026-12-17

- Keep the requested anchor on the branch when viewing or pivoting to the second anchor in a tool batch, including batches that start with a read.
- Resolve hidden anchors without masking labels. Exclude the current session from previous-session results and limit how much history recall keeps in memory.
- Preserve top-level prompt cache markers when trimming nested ones.

## [0.1.0] - 2026-12-14

### Added

- Standalone package with the `smart_navigation` tool and session navigation handlers, split from `pi-smart-compact`.

### Changed

- Connect to Compact and Memory in either load order. Handoff works without Memory and lists only available ways to recover evidence.
- Use direct calls for anchor and pivot. Standalone navigation follows the saved tool settings.
- Keep anchor selection and handoff controls visible after a terminal resize.
