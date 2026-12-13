# Security Policy

This policy covers **Smart Compact**, published as the npm package
`pi-smart-compact`.

## Supported versions

Security fixes target the latest published version of `pi-smart-compact`.

| Version | Supported |
| --- | --- |
| Latest `11.x` | Yes |
| Older | No |

Prerelease and unpublished source checkouts are not separately supported; fixes
land on the next release.

## Reporting a vulnerability

Please do **not** open a public issue for vulnerabilities, leaked secrets, or
private-session data exposure.

Report privately through GitHub Security Advisories:

<https://github.com/alpertarhan/pi-smart-compact/security/advisories/new>

If advisories are unavailable, contact the maintainer listed in `package.json`.

## Data handling

The extension processes Pi session content for context hygiene, recovery,
compaction and optional memory. Depending on the session, this may include
repository paths, command output, tool results and user-provided context.

Operational guidance:

- Do not paste secrets into sessions you plan to compact or save to memory.
- Redact private logs before attaching them to issues.
- Treat compaction summaries, backups and saved tool output as potentially
  sensitive project context.
- The Mnemopi worker runs with only `PATH`, `HOME`, `USERPROFILE`, `TMPDIR`,
  `TEMP`, `TMP` and `SystemRoot`; `MNEMOPI_*` variables and API keys in Pi's
  environment are not forwarded to it. Recalled Mnemopi facts are scrubbed with
  the current privacy settings, in the result and in the stored details.
- Review provider and model configuration before enabling automatic
  compaction; summaries are produced by the configured model provider.
- Memory uses exactly one selected backend. The default backend,
  Mnemopi, stores confirmed facts in a local SQLite database per project
  (`~/.pi/agent/smart-compact-memory/mnemopi/<project>/memory.sqlite` (or `$PI_CODING_AGENT_DIR` when set), or under
  `mnemopiDataDir`); manual saves require confirmation by default
  (`requireApproval: true`). Resolving a fact by ref permanently deletes it. Nothing is
  derived from compactions automatically. Remote memory is opt-in: with the Hindsight
  backend, confirmed facts and recall queries go to the configured server,
  which may store raw text and run its own models; see
  [Hindsight memory backend](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/hindsight-memory.md).

Runtime artifacts are written under `~/.pi/agent/` (or `$PI_CODING_AGENT_DIR` when set); private artifact
directories are enforced as `0700` and files as `0600`. Pre-compaction backups
contain the complete selected pre-prune conversation after configured
secret/PII scrubbing. Opt-in tool-output artifacts are scrubbed before they are
written. Scrubbing is pattern-based and PII scrubbing is opt-in; it reduces
exposure but is not a guarantee. Project-memory writes fail closed when the
working directory is exactly `HOME` or the filesystem root. With
`requireApproval: true`, they require interactive confirmation of the complete
scrubbed content. Disabling that setting permits headless writes without a
confirmation dialog. The optional RTK companion's own recall store is
outside this extension's scrubbing and retention.

File locations and retention are listed in the guide's
[storage and privacy](https://github.com/alpertarhan/pi-smart-compact/blob/main/docs/guide.md#storage-and-privacy) section; design
details are in [`ARCHITECTURE.md`](https://github.com/alpertarhan/pi-smart-compact/blob/main/ARCHITECTURE.md).
