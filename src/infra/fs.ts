/**
 * Filesystem primitives with atomic-write and lock semantics.
 *
 * Why this module exists:
 *
 *  - Several disk writes (extraction cache, project fingerprint, compaction
 *    state, metrics dashboard) used `fs.writeFileSync` directly. A process
 *    crash mid-write leaves the JSON half-truncated, and the next load throws
 *    on `JSON.parse`. We now write to `<file>.tmp.<pid>.<rand>` then rename,
 *    so readers either see the previous payload or the new one — never both.
 *
 *  - The append-only metrics log was written with `appendFileSync`. Multiple
 *    pi sessions writing concurrently could interleave bytes mid-line and
 *    produce a single corrupted JSON record. We hold a short-lived file lock
 *    while opening and appending, so contiguous lines stay intact.
 *
 *  - Several pieces of code re-checked `existsSync` then `mkdirSync`. The
 *    `ensureDir` helper deduplicates that pattern.
 *
 * Sync vs async:
 *  - The extension runs inside the pi event loop. The hot path through
 *    `runSmartCompact` already does many sync FS calls; turning every helper
 *    into async would balloon the diff. We expose both shapes:
 *    `atomicWriteFileSync` for the existing call sites (kept simple) and
 *    `atomicWriteFile` for new async-friendly callers (background metrics).
 *
 * Lock acquisition is fail-closed: callers never continue an append/trim
 * without ownership. A lock whose owner pid is dead (or that outlived the
 * stale bound, where a still-answering pid means pid reuse) is reclaimed.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { errorDetail, reportIssue } from "../utils/issues.ts";
import * as log from "../utils/logger.ts";

const LOCK_RETRY_MS = 25;
const LOCK_MAX_RETRIES = 80; // ≈2s

/** Ensure an extension-owned private directory exists, normalized to 0700. */
export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/**
 * Parent directory for an atomic write. Unlike ensureDir this never
 * re-permissions an existing directory: write targets can live in
 * user-owned paths (a configured backup dir, a symlinked settings.json in a
 * dotfiles repo, ~/.pi/agent itself), and chmod also throws outright on
 * filesystems without POSIX modes, which would break every write.
 */
function ensureParentDirSync(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created !== undefined) {
    try { fs.chmodSync(dir, 0o700); } catch { /* non-POSIX filesystem */ }
  }
}

async function ensureDirAsync(dir: string): Promise<void> {
  const created = await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (created !== undefined) {
    try { await fsp.chmod(dir, 0o700); } catch { /* non-POSIX filesystem */ }
  }
}

function tempPath(target: string): string {
  return target + ".tmp." + process.pid + "." + crypto.randomBytes(4).toString("hex");
}

/**
 * Atomically write a file: write to a sibling temp file, then rename. This
 * prevents partial readers and preserves the previous file on process failure;
 * it does not claim power-loss durability because it deliberately avoids fsync
 * on latency-sensitive cache/backup writes.
 */
export function atomicWriteFileSync(target: string, data: string | Uint8Array): void {
  ensureParentDirSync(path.dirname(target));
  const tmp = tempPath(target);
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    // Clean up the temp file if rename failed — we never want orphans.
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
}

export async function atomicWriteFile(target: string, data: string | Uint8Array): Promise<void> {
  await ensureDirAsync(path.dirname(target));
  const tmp = tempPath(target);
  try {
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, target);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* best effort */ }
    throw e;
  }
}

/** True when pid names a live process; EPERM means alive but owned by another user. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Start time of pid in clock ticks since boot, from Linux /proc; "" where unavailable. */
export function processStart(pid: number): string {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    // Fields after the parenthesised command name begin at field 3; starttime is field 22.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch { return ""; }
}

/** Whether a recorded owner still runs: "same" (its start time matches), "unknown"
 * (alive, no start time to compare) or "gone" (dead, or its PID now names another process). */
export function ownerState(pid: number, recordedStart?: string): "same" | "unknown" | "gone" {
  if (!processAlive(pid)) return "gone";
  const started = recordedStart ? processStart(pid) : "";
  if (!started) return "unknown";
  return started === recordedStart ? "same" : "gone";
}

/**
 * Remove a lock directory left by a crashed owner: its owner file holds
 * "pid:token:start". Reclaim when that pid is dead. A live pid keeps its
 * lock while its Linux start time matches the recorded one, however long the
 * owner slept; another start time means the pid was reused, so the lock is
 * reclaimed at once. Without start times (other systems, older owners) a live
 * pid is trusted for staleMs only. An owner-less lock (mid-acquisition) is
 * reclaimed only by age. The owner and the directory
 * are re-checked immediately before removal so a lock another process
 * already reclaimed and re-acquired is left alone.
 */
export function reclaimStaleLock(lockDir: string, staleMs = 60_000): boolean {
  const ownerFile = path.join(lockDir, "owner");
  let owner = "";
  try { owner = fs.readFileSync(ownerFile, "utf8"); } catch { /* owner-less */ }
  let dir: fs.Stats;
  let stat: fs.Stats;
  try {
    dir = fs.statSync(lockDir);
    stat = owner ? fs.statSync(ownerFile) : dir;
  } catch { return false; }
  const expired = Date.now() - stat.mtimeMs > staleMs;
  const [pid, , recorded] = owner.split(":");
  const state = owner ? ownerState(Number(pid), recorded) : "gone";
  if (state === "same" || (!expired && (!owner || state === "unknown"))) return false;
  let latest = "";
  try { latest = fs.readFileSync(ownerFile, "utf8"); } catch { /* released */ }
  if (latest !== owner) return false;
  // An owner-less re-read cannot tell a peer's fresh directory from the stale one; its inode and mtime can.
  try {
    const again = fs.statSync(lockDir);
    if (again.ino !== dir.ino || again.mtimeMs !== dir.mtimeMs) return false;
  } catch { return false; }
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { return false; }
  return true;
}

/**
 * Acquire a coarse-grained lock by creating a `<file>.lock` directory.
 * `mkdir` is atomic on every reasonable filesystem, which is exactly what we
 * need for a multi-process advisory lock without depending on `flock`.
 *
 * Acquisition errors/timeouts throw, so callers never proceed unlocked. The
 * owner token makes release idempotent and prevents an old release callback
 * from deleting a later owner's lock. A lock left by a crashed process is
 * reclaimed via reclaimStaleLock instead of blocking every later writer.
 */
function tryAcquireLock(target: string): (() => void) | null {
  const lockDir = target + ".lock";
  const ownerFile = path.join(lockDir, "owner");
  const token = process.pid + ":" + crypto.randomBytes(8).toString("hex") + ":" + processStart(process.pid);
  try {
    fs.mkdirSync(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
      throw new Error("Failed to acquire lock for " + target, { cause: error });
    }
    if (!reclaimStaleLock(lockDir)) return null;
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
    } catch (retry) {
      if ((retry as NodeJS.ErrnoException)?.code === "EEXIST") return null; // another process won the reclaimed lock
      throw new Error("Failed to acquire lock for " + target, { cause: retry });
    }
  }
  try {
    fs.writeFileSync(ownerFile, token, { mode: 0o600, flag: "wx" });
  } catch (error) {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of an acquisition interrupted before owner write.
    }
    throw new Error("Failed to acquire lock for " + target, { cause: error });
  }
  return () => {
    try {
      if (fs.readFileSync(ownerFile, "utf8") === token) {
        fs.rmSync(lockDir, { recursive: true });
      }
    } catch {
      // Already released or ownership changed.
    }
  };
}

/** Immediate lock attempt for synchronous best-effort paths; never parks JS. */
export function acquireLockSync(target: string): () => void {
  const release = tryAcquireLock(target);
  if (!release) throw new Error("Lock busy for " + target);
  return release;
}

/** Cooperative multi-process lock for durable read-modify-write operations. */
export async function acquireLock(target: string): Promise<() => void> {
  for (let attempt = 0; attempt < LOCK_MAX_RETRIES; attempt++) {
    const release = tryAcquireLock(target);
    if (release) return release;
    const delay = Promise.withResolvers<void>();
    setTimeout(delay.resolve, LOCK_RETRY_MS);
    await delay.promise;
  }
  throw new Error("Timed out acquiring lock for " + target);
}

/** Append one complete line while enforcing an optional tail-retention cap.
 * Append and trim share the same advisory lock: O_APPEND only serializes
 * writes to one inode, not a concurrent temp-file rename. When the cap is
 * crossed the tail is cut to half the cap, not to just under it, so a full
 * log is rewritten once per half-cap of new lines instead of per line. */
export async function appendLineLockedAsync(target: string, line: string, maxBytes?: number): Promise<void> {
  await ensureDirAsync(path.dirname(target));
  const payload = Buffer.from(line.endsWith("\n") ? line : line + "\n");
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new Error("maxBytes must be a positive safe integer");
  }
  if (maxBytes !== undefined && payload.length > maxBytes) {
    throw new Error("Log entry exceeds retention cap for " + target);
  }
  const release = await acquireLock(target);
  try {
    let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null;
    try {
      stat = await fsp.stat(target);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    if (maxBytes !== undefined && stat && stat.size + payload.length > maxBytes) {
      // An entry over half the cap keeps whatever older lines still fit beside it.
      const halfBudget = Math.floor(maxBytes / 2) - payload.length;
      const retainedLength = Math.min(stat.size, halfBudget > 0 ? halfBudget : maxBytes - payload.length);
      const buffer = Buffer.allocUnsafe(retainedLength);
      if (retainedLength > 0) {
        const handle = await fsp.open(target, "r");
        try {
          await handle.read(buffer, 0, retainedLength, stat.size - retainedLength);
        } finally {
          await handle.close();
        }
      }
      let tail = buffer.toString("utf8");
      if (retainedLength < stat.size) {
        const firstNewline = tail.indexOf("\n");
        tail = firstNewline >= 0 ? tail.slice(firstNewline + 1) : "";
      }
      await atomicWriteFile(target, tail);
    }
    await fsp.appendFile(target, payload, { mode: 0o600 });
    await fsp.chmod(target, 0o600);
  } finally {
    release();
  }
}

/** Read the newest valid JSONL records without loading an entire bounded log. */
export function readJsonlTail<T>(target: string, limit: number, maxBytes = 512 * 1024): T[] {
  if (limit <= 0 || !fs.existsSync(target)) return [];
  const stat = fs.statSync(target);
  const length = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(target, "r");
  try { fs.readSync(fd, buffer, 0, length, stat.size - length); }
  finally { fs.closeSync(fd); }
  let text = buffer.toString("utf8");
  if (stat.size > length) {
    const newline = text.indexOf("\n");
    text = newline >= 0 ? text.slice(newline + 1) : "";
  }
  const values: T[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { values.push(JSON.parse(line) as T); }
    catch { /* corrupt/incomplete lines are ignored at this recovery boundary */ }
  }
  return values.slice(-limit);
}


export type JsonReadErrorReporter = (message: string, error: unknown) => void;

let defaultJsonReadReporter: JsonReadErrorReporter | undefined;

/** Test seam: replace the issue-log default; pass undefined to restore. */
export function setDefaultJsonReadReporter(reporter: JsonReadErrorReporter | undefined): void {
  defaultJsonReadReporter = reporter;
}

export function readJsonSync<T>(target: string, report: JsonReadErrorReporter = (message, err) => {
  if (defaultJsonReadReporter) return defaultJsonReadReporter(message, err);
  return reportIssue({ key: "read-json:" + target, message, error: err });
}): T | null {
  try {
    if (!fs.existsSync(target)) return null;
    const raw = fs.readFileSync(target, "utf8");
    return JSON.parse(raw) as T;
  } catch (e) {
    report(
      "Could not read " + target + " (" + errorDetail(e) + "). It was ignored. Repair or delete the file if this repeats.",
      e,
    );
    return null;
  }
}

export function writeJsonSync(target: string, value: unknown, pretty = false): void {
  atomicWriteFileSync(target, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value));
}
