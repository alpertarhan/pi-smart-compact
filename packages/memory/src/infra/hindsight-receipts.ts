/**
 * Local ledger of Hindsight submissions made by confirmed smart_save_memory
 * calls. The ledger is the only honest source for "what did we send where":
 * a submission is scoped to origin + bank + project + document so a target
 * change can never resolve or report another server's state.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorDetail, reportIssue } from "../../../shared/src/utils/issues.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { acquireLockSync, ensureDir, sweepTempFiles, writeJsonSync } from "../../../shared/src/infra/fs.ts";
import { smartCompactCacheDir } from "../../../shared/src/infra/paths.ts";

export type HindsightReceiptState =
  /** Request sent, no response yet (process died mid-flight). */
  | "submitted"
  /** Server acknowledged the async operation; extraction not yet complete. */
  | "accepted"
  /** Operation completed; facts are searchable. */
  | "completed"
  /** Server reported failure/cancellation, or refused the request. */
  | "failed"
  /** Transport failure: the server may or may not have accepted it. */
  | "unknown"
  /** The owned document was deleted by a confirmed resolve. */
  | "deleted";

export interface HindsightReceipt {
  key: string;
  baseUrl: string;
  bankId: string;
  projectId: string;
  documentId: string;
  revision: string;
  operationId: string;
  /** This POST was reserved only for the latest revision, unlike legacy retries. */
  ordered?: true;
  /** Owns this POST until its response or the crash recovery deadline. */
  postDeadline?: number;
  /** Operation id the server acknowledged, when it differs from `operationId`. */
  serverOperationId?: string;
  kind: string;
  title: string;
  state: HindsightReceiptState;
  createdAt: number;
  updatedAt: number;
  /** Short, secret-free failure reason. */
  detail?: string;
}

export interface HindsightReceiptScope {
  baseUrl: string;
  bankId: string;
  projectId: string;
}

interface Ledger {
  receipts: HindsightReceipt[];
  /** Pruned failures and deletions still count toward the document's save generation. */
  pruned: Record<string, { deleted: number; failed: number }>;
}

export const MAX_HINDSIGHT_RECEIPTS = 500;
// A ledger write holds the lock for milliseconds; this rides out a second session's save and blocks the thread for at most this long.
const RECEIPT_LOCK_WAIT_MS = 1_000;
/** An operation missing server-side this long is treated as failed so the ledger drains. */
export const NOT_FOUND_DRAIN_HOURS = 24;

const OPEN_STATES: readonly HindsightReceiptState[] = [
  "submitted",
  "accepted",
  "unknown",
];

export function isOpenReceipt(receipt: HindsightReceipt): boolean {
  return OPEN_STATES.includes(receipt.state);
}

export function hindsightReceiptsFile(): string {
  return path.join(smartCompactCacheDir(), "hindsight-receipts.json");
}

function hash(parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

export function receiptKey(
  scope: HindsightReceiptScope,
  documentId: string,
  revision: string,
): string {
  return hash([scope.baseUrl, scope.bankId, scope.projectId, documentId, revision]).slice(0, 32);
}

/**
 * Deterministic UUID-shaped operation id for one submission, so a retry of the
 * same confirmed save is idempotent server-side and never double-retains.
 */
export function operationIdFor(
  scope: HindsightReceiptScope,
  documentId: string,
  revision: string,
): string {
  const hex = hash(["op", scope.baseUrl, scope.bankId, scope.projectId, documentId, revision]);
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A present but unreadable ledger is never treated as empty: that would let a
 * resolve delete a document with in-flight retains, and the next save would
 * overwrite the evidence. Callers refuse instead; the file is left untouched.
 */
export class ReceiptLedgerUnreadableError extends Error {
  constructor(file: string, detail: string) {
    super(
      "Hindsight receipt ledger " +
        file +
        " is unreadable (" +
        detail +
        "); it was left untouched. Repair or move it aside before saving or resolving Hindsight memories",
    );
    this.name = "ReceiptLedgerUnreadableError";
  }
}

function unreadableLedger(file: string, detail: string, error?: unknown): ReceiptLedgerUnreadableError {
  const failure = new ReceiptLedgerUnreadableError(file, detail);
  reportIssue({ key: "hindsight-receipts-unreadable:" + file, message: failure.message, error });
  return failure;
}

function readAll(file: string): HindsightReceipt[] {
  return readLedger(file).receipts;
}

function readLedger(file: string): Ledger {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { receipts: [], pruned: {} };
    throw unreadableLedger(file, errorDetail(error), error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw unreadableLedger(file, errorDetail(error), error);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.receipts)) {
    throw unreadableLedger(file, "unexpected ledger shape");
  }
  const receipts = parsed.receipts.filter(
    (item: unknown): item is HindsightReceipt =>
      isRecord(item) &&
      typeof item.key === "string" &&
      typeof item.documentId === "string" &&
      typeof item.operationId === "string" &&
      (item.serverOperationId === undefined || typeof item.serverOperationId === "string"),
  );
  const pruned: Ledger["pruned"] = {};
  if (isRecord(parsed.pruned)) {
    for (const [id, counts] of Object.entries(parsed.pruned)) {
      if (isRecord(counts) && Number.isInteger(counts.deleted) && Number.isInteger(counts.failed)) {
        pruned[id] = { deleted: counts.deleted as number, failed: counts.failed as number };
      }
    }
  }
  return { receipts, pruned };
}

function documentId(receipt: Pick<HindsightReceipt, "baseUrl" | "bankId" | "projectId" | "documentId">): string {
  return hash([receipt.baseUrl, receipt.bankId, receipt.projectId, receipt.documentId]);
}

/**
 * One document's receipts and its save generation, read together. Confirmed
 * deletions and definite failures advance the generation so a re-save after a
 * resolve gets a fresh operation id; pruned receipts still count.
 */
export function documentLedger(
  scope: HindsightReceiptScope,
  docId: string,
  file = hindsightReceiptsFile(),
) {
  return scopedLedger(scope, docId, readLedger(file));
}

function scopedLedger(
  scope: HindsightReceiptScope,
  docId: string,
  { receipts: all, pruned }: Ledger,
) {
  const receipts = all.filter((item) => sameScope(item, scope) && item.documentId === docId);
  const gone = pruned[documentId({ ...scope, documentId: docId })];
  const deleted = (gone?.deleted ?? 0) + receipts.filter((item) => item.state === "deleted").length;
  const failed = (gone?.failed ?? 0) + receipts.filter((item) => item.state === "failed").length;
  // A v1 ledger never shrinks after hitting the cap, where later revisions could have been evicted.
  const canRetryLegacy = all.length < MAX_HINDSIGHT_RECEIPTS &&
    receipts.filter(item => item.state !== "failed" && item.state !== "deleted").length === 1;
  return { receipts, generation: deleted + ":" + failed, canRetryLegacy };
}

export function sameScope(receipt: HindsightReceipt, scope: HindsightReceiptScope): boolean {
  return (
    receipt.baseUrl === scope.baseUrl &&
    receipt.bankId === scope.bankId &&
    receipt.projectId === scope.projectId
  );
}

export function listReceipts(
  scope: HindsightReceiptScope,
  documentId?: string,
  file = hindsightReceiptsFile(),
): HindsightReceipt[] {
  return readAll(file).filter(
    (receipt) =>
      sameScope(receipt, scope) &&
      (documentId === undefined || receipt.documentId === documentId),
  );
}

/** Every receipt in the ledger, across scopes; for orphan-target draining. */
export function listAllReceipts(file = hindsightReceiptsFile()): HindsightReceipt[] {
  return readAll(file);
}

export class ReceiptLedgerFullError extends Error {
  constructor(file = hindsightReceiptsFile()) {
    super(
      "Hindsight receipt ledger " + file + " is full: all " +
        MAX_HINDSIGHT_RECEIPTS +
        " receipts are still open (submitted, accepted or unknown). Run smart_recall to refresh them; it checks the oldest few per call and marks a receipt failed once the server has reported its operation missing for " +
        NOT_FOUND_DRAIN_HOURS +
        "h, which frees its slot. Receipts for an unreachable server stay open until it reports a terminal status or you repair that file",
    );
    this.name = "ReceiptLedgerFullError";
  }
}

/**
 * Insert or update one receipt. Closed receipts (completed, failed, deleted) are
 * pruned in submission order, moving only deleted/failed counts to `pruned`.
 * Open receipts are never evicted — the write is refused.
 */
export function upsertReceipt(
  receipt: HindsightReceipt,
  file = hindsightReceiptsFile(),
): HindsightReceipt {
  writeReceipt(file, () => receipt);
  return receipt;
}

/** Claim the POST and allocate its identity together, without locking across HTTP. */
export function reserveSubmission(
  input: HindsightReceiptScope & Pick<HindsightReceipt, "documentId" | "revision" | "kind" | "title">,
  expected: ReturnType<typeof documentLedger>,
  retry: HindsightReceipt | undefined,
  timeoutMs: number,
): HindsightReceipt | null {
  return writeReceipt(hindsightReceiptsFile(), ledger => {
    const current = scopedLedger(input, input.documentId, ledger);
    const latest = current.receipts.at(-1);
    if (current.generation !== expected.generation || latest?.key !== expected.receipts.at(-1)?.key) return null;
    const now = Date.now();
    const claim = {
      state: "submitted", ordered: true, updatedAt: now, postDeadline: now + timeoutMs + RECEIPT_LOCK_WAIT_MS,
    } as const;
    if (retry) {
      if (retry.ordered !== true && !current.canRetryLegacy) return null;
      if (!latest || latest.key !== retry.key || latest.serverOperationId !== retry.serverOperationId ||
        (latest.state !== "submitted" && latest.state !== "unknown") || (latest.postDeadline ?? 0) > now) return null;
      return { ...latest, ...claim, detail: undefined };
    }
    if (current.receipts.some(isOpenReceipt)) return null;
    // Independent ledgers can replace the same remote document. Only a stored retry may reuse an id.
    const identity = input.revision + ":" + randomUUID();
    return {
      ...input, ...claim, createdAt: now,
      key: receiptKey(input, input.documentId, identity),
      operationId: operationIdFor(input, input.documentId, identity),
    };
  });
}

function writeReceipt(
  file: string,
  prepare: (ledger: Ledger) => HindsightReceipt | null,
): HindsightReceipt | null {
  ensureDir(path.dirname(file));
  const release = acquireLockSync(file, RECEIPT_LOCK_WAIT_MS);
  try {
    sweepTempFiles(path.dirname(file));
    const ledger = readLedger(file);
    const receipt = prepare(ledger);
    if (!receipt) return null;
    const { receipts, pruned } = ledger;
    const index = receipts.findIndex((item) => item.key === receipt.key);
    if (index >= 0) {
      receipts[index] = { ...receipt, createdAt: receipts[index].createdAt };
    } else {
      if (receipts.length >= MAX_HINDSIGHT_RECEIPTS) {
        const terminal = receipts
          .map((item, position) => ({ item, position }))
          .filter(({ item }) => !isOpenReceipt(item));
        const excess = receipts.length - MAX_HINDSIGHT_RECEIPTS + 1;
        if (terminal.length < excess) throw new ReceiptLedgerFullError(file);
        const dropped = terminal.slice(0, excess);
        for (const { item } of dropped) {
          if (item.state !== "deleted" && item.state !== "failed") continue;
          const counts = (pruned[documentId(item)] ??= { deleted: 0, failed: 0 });
          counts[item.state]++;
        }
        const drop = new Set(dropped.map(({ position }) => position));
        const kept = receipts.filter((_, position) => !drop.has(position));
        receipts.length = 0;
        receipts.push(...kept);
      }
      receipts.push(receipt);
    }
    writeJsonSync(file, { version: 1, ...ledger }, true);
    return receipt;
  } finally {
    release();
  }
}

export function updateReceiptState(
  key: string,
  state: HindsightReceiptState,
  detail?: string,
  extra: Pick<HindsightReceipt, "serverOperationId"> & {
    onlyIfOpen?: boolean;
    observed?: HindsightReceipt;
    statusCheck?: boolean;
  } = {},
  file = hindsightReceiptsFile(),
): HindsightReceipt | null {
  const release = acquireLockSync(file, RECEIPT_LOCK_WAIT_MS);
  try {
    const ledger = readLedger(file);
    const receipt = ledger.receipts.find((item) => item.key === key);
    if (!receipt) return null;
    if (extra.onlyIfOpen && !isOpenReceipt(receipt)) return receipt;
    // Ignore responses for an earlier POST or a status check that raced its acknowledgement.
    const observed = extra.observed;
    if (observed && (receipt.postDeadline !== observed.postDeadline || receipt.state !== observed.state ||
      receipt.serverOperationId !== observed.serverOperationId)) return receipt;
    receipt.state = state;
    // A nonterminal GET cannot release the outstanding POST's claim.
    if (!extra.statusCheck || !isOpenReceipt(receipt)) delete receipt.postDeadline;
    receipt.updatedAt = Date.now();
    if (detail) receipt.detail = detail;
    else delete receipt.detail;
    if (extra.serverOperationId) receipt.serverOperationId = extra.serverOperationId;
    writeJsonSync(file, { version: 1, ...ledger }, true);
    return receipt;
  } finally {
    release();
  }
}
