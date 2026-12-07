/**
 * Local ledger of Hindsight submissions made by confirmed smart_save_memory
 * calls. The ledger is the only honest source for "what did we send where":
 * every receipt is keyed by origin + bank + project + document + revision so a
 * target change can never resolve or report another server's state.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorDetail, reportIssue } from "../../../shared/src/utils/issues.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { acquireLockSync, ensureDir, writeJsonSync } from "../../../shared/src/infra/fs.ts";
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

/** Deleted and failed receipts already pruned, per document: they still count towards its save generation. */
type PrunedCounts = Record<string, { deleted: number; failed: number }>;

interface ReceiptFile {
  version: 1;
  receipts: HindsightReceipt[];
  /** Absent in ledgers written before pruning kept these counts. One small entry per document, never pruned. */
  pruned?: PrunedCounts;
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
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-5" +
    hex.slice(13, 16) +
    "-" +
    variant +
    hex.slice(17, 20) +
    "-" +
    hex.slice(20, 32)
  );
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

function readLedger(file: string): { receipts: HindsightReceipt[]; pruned: PrunedCounts } {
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
  const receipts = (parsed as unknown as ReceiptFile).receipts.filter(
    (item) =>
      item &&
      typeof item.key === "string" &&
      typeof item.documentId === "string" &&
      typeof item.operationId === "string" &&
      (item.serverOperationId === undefined || typeof item.serverOperationId === "string"),
  );
  const pruned: PrunedCounts = {};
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
): { receipts: HindsightReceipt[]; generation: string } {
  const { receipts: all, pruned } = readLedger(file);
  const receipts = all.filter((item) => sameScope(item, scope) && item.documentId === docId);
  const gone = pruned[documentId({ ...scope, documentId: docId })];
  const deleted = (gone?.deleted ?? 0) + receipts.filter((item) => item.state === "deleted").length;
  const failed = (gone?.failed ?? 0) + receipts.filter((item) => item.state === "failed").length;
  return { receipts, generation: deleted + ":" + failed };
}

function sameScope(receipt: HindsightReceipt, scope: HindsightReceiptScope): boolean {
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

// Same grace as the compaction state store sweep (STATE_SWEEP_GRACE_MS): a live writer's temp file is younger.
const TEMP_SWEEP_GRACE_MS = 60_000;

/** Remove temp files a killed writer left beside the ledger (atomicWriteFileSync names them `<file>.tmp.<pid>.<hex>`). */
function sweepLedgerTempFiles(file: string): void {
  const prefix = path.basename(file) + ".tmp.";
  try {
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (!name.startsWith(prefix)) continue;
      const full = path.join(path.dirname(file), name);
      try {
        if (Date.now() - fs.lstatSync(full).mtimeMs > TEMP_SWEEP_GRACE_MS) fs.unlinkSync(full);
      } catch {
        // Gone already or not ours to remove; the next upsert retries.
      }
    }
  } catch {
    // Best effort; a failed sweep must not fail the save.
  }
}

/**
 * Insert or update one receipt. Closed receipts (completed, failed, deleted) are
 * pruned oldest-first when the cap is reached, their deleted/failed counts moving
 * to `pruned`; open receipts are never evicted — the write is refused.
 */
export function upsertReceipt(
  receipt: HindsightReceipt,
  file = hindsightReceiptsFile(),
): HindsightReceipt {
  ensureDir(path.dirname(file));
  const release = acquireLockSync(file, RECEIPT_LOCK_WAIT_MS);
  try {
    sweepLedgerTempFiles(file);
    const { receipts, pruned } = readLedger(file);
    const index = receipts.findIndex((item) => item.key === receipt.key);
    if (index >= 0) {
      receipts[index] = { ...receipt, createdAt: receipts[index].createdAt };
    } else {
      if (receipts.length >= MAX_HINDSIGHT_RECEIPTS) {
        const terminal = receipts
          .map((item, position) => ({ item, position }))
          .filter(({ item }) => !isOpenReceipt(item))
          .sort((a, b) => a.item.updatedAt - b.item.updatedAt);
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
    writeJsonSync(file, { version: 1, receipts, pruned } satisfies ReceiptFile, true);
    return receipt;
  } finally {
    release();
  }
}

export function updateReceiptState(
  key: string,
  state: HindsightReceiptState,
  detail?: string,
  extra: Pick<HindsightReceipt, "serverOperationId"> & { onlyIfOpen?: boolean } = {},
  file = hindsightReceiptsFile(),
): HindsightReceipt | null {
  const release = acquireLockSync(file, RECEIPT_LOCK_WAIT_MS);
  try {
    const { receipts, pruned } = readLedger(file);
    const receipt = receipts.find((item) => item.key === key);
    if (!receipt) return null;
    if (extra.onlyIfOpen && !isOpenReceipt(receipt)) return receipt;
    receipt.state = state;
    receipt.updatedAt = Date.now();
    if (detail) receipt.detail = detail;
    else delete receipt.detail;
    if (extra.serverOperationId) receipt.serverOperationId = extra.serverOperationId;
    writeJsonSync(file, { version: 1, receipts, pruned } satisfies ReceiptFile, true);
    return receipt;
  } finally {
    release();
  }
}

/** Capacity check before a remote submission, without writing. */
export function receiptCapacityAvailable(file = hindsightReceiptsFile()): boolean {
  const receipts = readAll(file);
  return (
    receipts.length < MAX_HINDSIGHT_RECEIPTS ||
    receipts.some((receipt) => !isOpenReceipt(receipt))
  );
}
