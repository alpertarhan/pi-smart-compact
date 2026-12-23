# Hindsight memory backend

[Documentation](./README.md) · [Memory workflows](./guide.md#memory-what-is-stored-where) · [Configuration](./configuration.md#memory)

Cross-session memory is the optional fourth layer of Smart Compact, after context hygiene, recoverable continuity and
compaction. The guide's [memory section](./guide.md#memory-what-is-stored-where)
compares the two stores; see
[architecture](../ARCHITECTURE.md#4-optional-cross-session-memory) for how the
backends fit together and [configuration](./configuration.md#memory) for all
settings.

Contents: [Set up](#set-up) · [Configuration](#configuration) ·
[Data that leaves the machine](#data-that-leaves-the-machine) ·
[Consent](#consent) · [Identity, refs, and lifecycle](#identity-refs-and-lifecycle) ·
[Readiness](#readiness) · [Troubleshooting](#troubleshooting) · [Tests](#tests)

This is part of the optional `pi-smart-memory` package; without it no Hindsight request is made.

The extension can send explicitly requested project memories, subject to your
`requireApproval` policy, to
an existing [Hindsight](https://hindsight.vectorize.io) server, and include a
bounded, project-scoped Hindsight recall in `smart_recall`. The default backend
is `mnemopi`, which never contacts any server.

**One exclusive backend.** `memoryBackend` selects the single store used by
`smart_save_memory` / `smart_recall` — Mnemopi or Hindsight.
While Hindsight is selected, no other memory store is read, written, indexed,
or started: there is no local copy of confirmed saves, no Mnemopi
worker, and no fallback to any other store if the server fails or its outcome
is unknown. Switching backends never moves, merges, or deletes existing
memories; data saved earlier in another store stays on disk, inactive and
untouched, until that backend is selected again.

What this feature does **not** do:

- No automatic retain. Transcripts, compaction summaries, tool output and
  recalled text are never uploaded. Only the single scrubbed fact in the
  explicit save request is sent; the confirmation dialog shows it when enabled.
- No `reflect`, mental models, or prompt injection of remote memory. It never
  changes bank missions or server settings.
- No provider-opaque memory upload.
- No bank-wide operations. The client has exactly four fixed routes (retain,
  operation status, recall, delete one document) and no generic request
  method, so it cannot reach routes such as `DELETE /memories`.
- No server installation, setup, or bootstrap. An already-running server's
  URL and an explicit bank are required configuration; an API key is
  optional and is read from a named environment variable. Readiness checks
  are presence-level only.

## Set up

Install `pi-smart-memory` with `pi install npm:pi-smart-memory` and run
`/reload`. Hindsight requires neither Bun nor the Mnemopi component.
The settings and status screens below require Compact. If you run Memory
alone, edit the global settings file and use the tool response to check setup.

1. Have a Hindsight server running and a bank for these memories. Smart
   Compact never creates either.
2. If the server needs a key, export it in the environment Pi starts from,
   for example `export HINDSIGHT_API_TOKEN=…`. Only the variable's **name**
   goes into settings.
3. Configure the store (below), either in `~/.pi/agent/settings.json` (under `$PI_CODING_AGENT_DIR` when set) or in
   `/smart-compact settings` → **Memory**: set *Memory store* to *Hindsight
   server*, then fill the *› Hindsight server* submenu (Server URL, Memory
   bank, API key variable, Request timeout (ms)).
4. With Compact installed, run `/smart-compact status`. `configuration
   complete` means the values are present; it does not prove the server is
   reachable or the key is valid.
5. Ask the agent to save one fact. Approve the dialog if `requireApproval`
   is enabled, then check the reported receipt state (see [receipt states](#identity-refs-and-lifecycle)).

## Configuration

In `~/.pi/agent/settings.json` (only this global file is read):

```json
{
  "smartCompact": {
    "memoryBackend": "hindsight",
    "hindsightBaseUrl": "https://hindsight.example.com",
    "hindsightBankId": "my-agents",
    "hindsightApiKeyEnv": "HINDSIGHT_API_TOKEN",
    "hindsightTimeoutMs": 12000
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `memoryBackend` | `"mnemopi"` | `mnemopi` (local SQLite full-text store) or `hindsight`. The selected backend is the only store contacted. |
| `hindsightBaseUrl` | `null` | HTTPS URL. Plain `http` only for loopback (`localhost`, `127.x`, `::1`). Credentials, query and fragment are rejected. Redirects are refused. |
| `hindsightBankId` | `null` | Required. Never inferred. `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. |
| `hindsightApiKeyEnv` | `null` | Optional. **Name** of the environment variable that holds the API key (`[A-Z_][A-Z0-9_]*`, at most 128 characters), sent as `Authorization: Bearer`. With `null`, requests carry no `Authorization` header. The key itself never goes into settings, receipts, tool output or errors. If the variable is named but unset, Hindsight is treated as not configured: saves and recalls are refused and nothing is written anywhere else. |
| `hindsightTimeoutMs` | `12000` | Per-request timeout, 1000–60000. |

Invalid values are dropped with a warning and the defaults apply. Rejected
values are never echoed, because they may be pasted secrets.

The recall budget sent to the server is fixed at 2048 tokens; there is no setting for it.

With `memoryBackend: "hindsight"`, saves and recalls contact only the server.

## Data that leaves the machine

- **Save:** the scrubbed fact, formatted as `[kind] title`, the content, and
  the related paths. It is sent with tags `psc-project:<hashed project id>`,
  `psc-kind:<kind>` and `psc-source:smart-compact`, plus metadata (kind, hashed
  project id, local memory id, revision). The raw working directory is not
  sent. `scrubSecrets` and `scrubPii` apply before any confirmation and before
  the request; when enabled, the dialog shows exactly what will be sent.
- **Recall:** the scrubbed query (at most 500 characters), restricted to the
  current project tag with
  `tags_match: "all_strict"`, `budget: "low"`, and no chunks, source facts or
  entities. Results that lack the project tag are also discarded client-side.
- **Resolve:** a `DELETE` of that single document id.

Server-side caveats, observed on a real server (API 0.9.2); check your own
server's configuration:

- `store_document_text` is enabled there, so **the raw retained text is
  stored on the server**, not only the extracted facts.
- Hindsight runs its own LLM and embedding models over retained text. Even a
  self-hosted server may forward the text to the model providers it is
  configured with.
- Deleting a document removes its memory units through the API. It makes no
  promise about server backups or logs.

## Consent

- Enabling `memoryBackend: "hindsight"` is the consent for remote **recall**
  of scrubbed queries.
- Every **save and resolve** still requires your approval in Pi's
  confirmation dialog unless `requireApproval: false` (a standing approval:
  no dialog, and headless hosts may write). The dialog shows the kind, title,
  full scrubbed content, paths, and the destination:
  - server URL and bank;
  - project tag;
  - document id and the ref;
  - for resolve, "DELETE this one document".
- With `requireApproval: true`, sessions without an interactive UI (print,
  RPC, SDK) cannot save or resolve; nothing is sent. Read-only recall is
  still available. With `requireApproval: false`, headless writes are allowed.

What to save:

- Save: durable engineering decisions with rationale, enforced conventions,
  resolved bugs with root cause, tooling gotchas, and stated preferences.
- Never save: raw files, logs, stack traces, TODOs, narration, unexecuted
  plans, speculation, secrets, or facts that are cheap to re-derive from the
  repository.

## Identity, refs, and lifecycle

- **Memory refs:** saves and recall results for facts confirmed through Smart
  Compact carry a ref naming the backend, stable id, and a mandatory
  96-bit target digest: `mnemopi:cg-…@…` or
  `hindsight:cg-…@…` (the removed `local:` prefix is refused). The target is the Mnemopi database
  path or Hindsight server+bank respectively. Hindsight additionally binds
  the project and document id: a copied ref or a document id combined with
  another project's target cannot delete across projects. Unsuffixed or
  altered refs are rejected; there is no legacy retargeting path.
  Unrelated remote documents have no actionable ref. Resolving (`smart_save_memory` with `status: "resolved"`)
  requires the ref; recall renders truncated previews, so exact-text matching
  is gone. A ref never
  embeds a URL, bank, or path: the destination is re-derived from current
  configuration and compared against the digest, so after a config switch an
  old ref cannot silently act on another server, bank, or data root.
- **Refs are exclusive to their backend:** resolving requires
  `memoryBackend` to match the ref's own backend. A `mnemopi:` ref
  presented while Hindsight is selected (or the reverse) is refused
  with an explicit "Switch Memory store to …" message — the inactive store
  is not contacted, and nothing is migrated, copied, or deleted anywhere.
  A `local:` ref is refused as belonging to the removed local graph.
  Switch back to that backend to act on the ref; its data is unchanged.
  Saving the same fact to two backends (by switching between two saves) yields
  two distinct refs and two independent copies that never observe each other.
- **Delete:** `mnemopi:` and `hindsight:` refs delete the stored fact.
- **Document id:** `psc-` + the local manual memory id. That id is a hash of
  the project, kind and normalized content, so the same fact always maps to
  the same document. Retains use `update_mode: "replace"`. Only the latest
  completed submission can satisfy a repeat save. Changing the title from A
  to B and back to A sends three writes, not two. If another revision is
  still pending or unknown, use `smart_recall` to check it before replacing it.
- **Operation id:** each new submission gets a fresh UUID, recorded locally
  before the request. Retries of the same submission reuse that id. A 409
  response means "already accepted", not "completed". If a retry is refused,
  the original submission can still be pending. Status checks use the server's
  id if it returned a different one. A save that discovers a definite operation
  failure during its status check can resubmit once with a fresh id.
- **Concurrent saves:** sessions sharing the receipts file can check the
  same operation, but a missing status does not trigger a second write while
  the first request is in flight. After a crash, an explicit retry can reuse
  the operation id once the request deadline has passed.
- **Receipts:** stored at `~/.pi/agent/.cache/smart-compact/hindsight-receipts.json`
  (under `$PI_CODING_AGENT_DIR` when set). Receipts are scoped to the
  server, bank, project and document. Older versions updated retries in
  place, so an old completion may not describe the current document. After
  an upgrade, an explicit save can write it once more. If the order of older
  submissions is unclear, use `smart_recall` to check the open operation
  before saving again.
  The file holds up to 500 receipts. Completed, failed and deleted receipts
  are pruned in submission order. Only failures and deletions leave per-document
  counts. If all 500 are open, new submissions are refused rather than evicting
  an open receipt. The refusal names the file. If a receipt's server or bank
  is no longer configured, recall marks it `failed` locally after 24 hours
  without contacting that server.

Receipt states and how the tools report them:

| State | Meaning | Tool wording |
| --- | --- | --- |
| `submitted` | Submission reserved locally; no acknowledgement recorded | — |
| `accepted` | Server acknowledged the submission, but completion has not been confirmed | "accepted, indexing unconfirmed" |
| `completed` | Operation completed | "completed … indexed and searchable" |
| `failed` | Server refused the request, or the operation failed or was cancelled | "FAILED" |
| `unknown` | Acceptance could not be confirmed; the server may have received the request | "outcome unknown" |
| `deleted` | The owned document was deleted by a confirmed resolve | "deleted document …" |

Status checks are bounded:

- A save makes one status check right after acceptance and still returns promptly.
  Accepted/unknown receipts are then tracked in the background for up to two
  minutes, checking every five seconds with at most three status requests in
  flight. Up to 32 receipts are tracked at once. A timeout reports the last known
  state, never a fabricated failure or completion; `smart_recall` can check again.
- Session start (including CLI resume and reload) resumes the newest open
  receipts for the selected target and current project, within that same
  32-receipt limit. This older group produces **one short summary**, after its
  tracked operations finish or the two-minute window expires. The summary keeps
  completed, failed, accepted-but-unconfirmed and unknown counts distinct.
  A save explicitly observed in the current session still gets its own result.
  Already-written session messages are not erased, and records beyond the limit
  are not claimed as checked. Shutdown aborts checks; changing the target stops
  old work without contacting another backend. No background retain,
  resubmission, resolve, or deletion is performed.
- Completion/failure is appended as a non-waking memory-status message, queued
  behind compaction when necessary. The original save row is a submission-time
  snapshot; the later status message is the update. Status envelopes are excluded
  from goal/constraint extraction. Late responses cannot overwrite a receipt that
  another operation already completed or deleted.
- `smart_recall` queries memory while checking up to 3 open receipts in parallel.
  Recall waits at most one second for these checks, then returns their last
  known states. Each pending request may still update the ledger until its
  configured timeout or session shutdown. Open receipts refer to individual
  submissions for this project, server and bank. A document can appear in
  results even if a status check failed or another revision is pending.
  `unknown` counts against the ledger cap. An `unknown` receipt stays `unknown`
  on `not_found` (delayed acceptance or pruned status record); a definitive
  terminal status (`completed`/`failed`) frees it. A receipt whose operation
  the server has reported missing for 24 hours since its last state change is
  marked `failed` (`not_found`) so the ledger drains. Uncertain receipts are
  never auto-retried as writes.
- If a retain completed but the local receipt could not be updated (for
  example, another process held the ledger lock), the save reports `unknown`
  and background tracking or the next `smart_recall` refresh reconciles the receipt.

**Resolve safety:**

- Resolve addresses exactly one document, chosen by the ref. Before deleting,
  it checks open retains for that document (at most 3 status checks). Any
  submitted, accepted or unknown outcome blocks deletion: delayed completion
  could recreate the fact. A missing operation status is not proof of absence.
  The tool reports operation ids and asks for a later retry; if status was
  permanently lost, verify the operation on the server before recovery.
  `smart_recall` marks such a receipt `failed` after 24 hours missing, which
  then unblocks deletion. A deletion marks only the receipts it checked, so a
  save that lands meanwhile stays open. The extension never removes a lock
  automatically.

**Failure honesty:** remote failure is never silent and never triggers a
fallback. The tool text and `details.remote` always carry the remote state;
`failed` and `unknown` outcomes leave every other store untouched. "Queued" is never reported as "completed".

## Readiness

`/smart-compact status` and the Extensions page report memory readiness
for the selected store only (or "not loaded" without `pi-smart-memory`). It is read-only and sends nothing:

- **Hindsight:** checks that the server URL and an explicit bank are
  configured and, when the optional `hindsightApiKeyEnv` is set, that the variable is
  present. Configuration presence does not prove the server works. Server reachability, authentication and server-side models are
  **not** verified, and no server is installed, started, or configured.
- **Mnemopi:** checks the optional component, the worker file, and a usable
  Bun executable: first the optional `bun` component installed beside the
  extension (resolved from package metadata and the installed layout, never
  downloaded or self-installed at runtime), then Bun on `PATH`. The worker
  accepts 1.3.14+; use 1.4.4+ to meet Mnemopi's declared minimum. A missing
  component is reported with its install command.

## Troubleshooting

| Symptom | Cause and action |
| --- | --- |
| "Project memory not changed: Hindsight is not usable (…)" or "Hindsight recall not contacted: …" | The reason names the problem: missing or invalid URL, missing bank, or a named key variable that is not set in Pi's environment. Fix the setting, or export the variable and restart Pi. |
| URL rejected | Use HTTPS. Plain `http` works only for `localhost`, `127.x` and `::1`; credentials, query and fragment are not allowed, and redirects are refused. |
| Save reports "accepted, indexing unconfirmed" | Hindsight extracts asynchronously. Background tracking posts completion/failure without starting a turn. If tracking expires or is unavailable, `smart_recall` refreshes up to 3 open receipts. |
| Save reports "outcome unknown … safe to retry" | A timeout or network error after sending. Retrying the same confirmed save is idempotent (the server answers 409 for an operation it already accepted). |
| New saves refused, naming the receipts file | All 500 receipts are open. Run `smart_recall` so open receipts are refreshed; receipts the server has reported missing for 24 hours are marked `failed`, which frees their slot. |
| Resolve refused because a retain is still open | A submitted, accepted or unknown save of that document could recreate it. Retry later; verify the operation on the server if its status was lost. |
| Resolve refused with "Switch Memory store to …" | The ref belongs to another store. Select that store to act on it. |
| Readiness says complete, but requests fail | Readiness does not contact the server. Check reachability, the key and the server logs. |

## Tests

For maintainers. The test files live in `test/` and `packages/*/test/` of the
[source repository](https://github.com/alpertarhan/pi-smart-compact/tree/main),
not in the npm package.

- `packages/memory/test/hindsight-client.test.ts`: HTTP contract against a loopback fake —
  payload shapes, auth, strict tags, path encoding, conflict, redirect refusal,
  response caps, timeout, network errors, and no secret leakage.
- `test/hindsight-memory.test.ts`: end-to-end tool behaviour — confirmation
  destination, non-interactive refusal, scrubbing, the accepted, unknown and
  failed lifecycle, idempotent retry, exclusive-store isolation across
  backend switches (no local fallback on failure/unknown/misconfiguration,
  old data unchanged, foreign refs refused), resolve racing a pending
  retain, target-scoped receipts, cap blocking, render caps and injection
  neutralization.
- `packages/compact/test/hindsight-config.test.ts`: validation, defaults, stale-key removal
  and hot-apply.
- `test/context-tools.test.ts`: tool-layer validation and the refusal of
  removed `local:` refs.
- `packages/memory/test/memory-backend.test.ts`: Bun executable resolution (installed
  component metadata/layout, placeholder rejection, platform fallback,
  traversal refusal), version gate, readiness evidence, and the
  exclusive-policy guard.
- `test/hindsight-live.canary.ts`: opt-in live canary. It is not run by
  `bun test`.

  ```sh
  PSC_HINDSIGHT_LIVE=1 PSC_HINDSIGHT_URL=https://… PSC_HINDSIGHT_BANK=… \
  PSC_HINDSIGHT_KEY_ENV=HINDSIGHT_API_TOKEN bun run test/hindsight-live.canary.ts
  ```

  - A fetch guard enforces a hard budget: 1 retain, at most 10 status checks,
    1 recall, 1 delete. There are no retries.
  - It uses a synthetic fact under a unique per-run project tag, and cleanup
    deletes only that owned document.
  - `HOME` is a temporary directory during the run.
  - Only ids, states and counts are printed.
  - If cleanup cannot be confirmed, it reports the owned document and
    operation ids.

  Last run (2026-09-24, API 0.9.2): accepted → completed after 4 status
  checks; recall returned 1 in-scope fact from the owned document; the server
  reported the document deleted (1 memory unit). There was no extra call to
  verify the deletion independently.
