import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Cell } from "../types.ts";
import { runLocksDir } from "../infra/paths.ts";
import { ONE_HOUR_MS } from "../constants.ts";
import { ownerState, processAlive, processStart } from "../infra/fs.ts";

export interface SessionRunLock extends Cell<boolean> {
  /** A background run starts only when two slots are free, so it never takes the last one. */
  acquire(sessionId: string, background?: boolean): boolean;
  release(sessionId: string): void;
  isSessionActive(sessionId: string): boolean;
  size(): number;
}

interface FileLease { file: string; token: string; heartbeat?: NodeJS.Timeout; }
interface RunLease { session?: FileLease; slot?: FileLease; }

/** What a lease file records: its owner's pid, Linux start time, host and token. */
interface LeaseRecord { pid?: number; createdAt?: number; token?: string; start?: string; host?: string; }

const RECLAIM_GUARD_MS = 10_000;
const HOST = os.hostname();

/** A PID only means something on the host that wrote it. A lease without a host predates the field. */
function fromThisHost(lease: LeaseRecord | null): boolean {
  return !lease?.host || lease.host === HOST;
}

/**
 * The owner is gone for good: its PID no longer exists here. A PID that exists may have been
 * reused, so it counts as alive and the lease waits for the stale ceiling.
 * shortcut: a PID is judged per hostname, not per PID namespace, upgrade when containers that
 * carry the host's name share a lease directory with it.
 */
function deadOwner(lease: LeaseRecord | null): boolean {
  return fromThisHost(lease) && typeof lease?.pid === "number" && !processAlive(lease.pid);
}

function readLease(file: string): LeaseRecord | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as LeaseRecord; }
  catch { return null; }
}

function acquireFileLease(file: string, staleMs: number): FileLease | null {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const create = (): FileLease | null => {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token, start: processStart(process.pid), host: HOST } satisfies LeaseRecord) + "\n");
      } catch (error) {
        try { fs.unlinkSync(file); } catch { /* best effort */ }
        throw error;
      } finally { fs.closeSync(fd); }
      const lease: FileLease = { file, token };
      lease.heartbeat = setInterval(() => {
        if (readLease(file)?.token !== token) {
          if (lease.heartbeat) clearInterval(lease.heartbeat);
          lease.heartbeat = undefined;
          return;
        }
        try { fs.utimesSync(file, new Date(), new Date()); }
        catch { /* release or another process won */ }
      }, Math.max(10_000, Math.floor(staleMs / 3)));
      lease.heartbeat.unref();
      return lease;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return null;
    }
  };
  const first = create();
  if (first) return first;

  const current = readLease(file);
  let observedStat: fs.Stats;
  try { observedStat = fs.statSync(file); } catch { return null; }
  const observedAt = Math.max(Number(current?.createdAt ?? 0), observedStat.mtimeMs);
  const age = Date.now() - observedAt;
  // A live owner keeps its lease through a long suspend (a laptop asleep
  // mid-run stops heartbeating, then resumes on wake), but not forever: past
  // a day the PID more likely belongs to a process that reused it.
  const livePidCeiling = Math.max(24 * ONE_HOUR_MS, staleMs * 4);
  // A recorded Linux start time that no longer matches marks a reused PID, not a sleeping owner.
  // Without a recorded start time a live PID proves nothing, so such a lease expires at staleMs.
  const liveOwner = (lease: LeaseRecord | null): boolean =>
    lease?.pid && lease.start ? ownerState(lease.pid, lease.start) !== "gone" : false;
  if (!deadOwner(current) && (age <= staleMs || (liveOwner(current) && age <= livePidCeiling))) return null;

  // Only one process at a time may reclaim, or two could each unlink the
  // other's fresh lease and both hold it. A guard left by a crash expires.
  const guard = file + ".reclaim";
  try { fs.closeSync(fs.openSync(guard, "wx", 0o600)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try { if (Date.now() - fs.statSync(guard).mtimeMs > RECLAIM_GUARD_MS) fs.unlinkSync(guard); } catch { /* gone or taken */ }
    return null;
  }
  try { return reclaimStale(); }
  finally { try { fs.unlinkSync(guard); } catch { /* best effort */ } }

  function reclaimStale(): FileLease | null {
  // Re-read both logical ownership and inode metadata immediately before
  // reclaim. A release/reacquire that changed either must never be unlinked.
  const latest = readLease(file);
  let latestStat: fs.Stats;
  try { latestStat = fs.statSync(file); } catch { return null; }
  const latestAt = Math.max(Number(latest?.createdAt ?? 0), latestStat.mtimeMs);
  const latestAge = Date.now() - latestAt;
  if (!deadOwner(latest) && (latestAge <= staleMs || (liveOwner(latest) && latestAge <= livePidCeiling))) return null;
  if (current?.token
    ? latest?.token !== current.token
    : latestStat.dev !== observedStat.dev || latestStat.ino !== observedStat.ino
      || latestStat.size !== observedStat.size || latestStat.mtimeMs !== observedStat.mtimeMs) return null;
  try { fs.unlinkSync(file); } catch { return null; }
  return create();
  }
}

function releaseFileLease(lease?: FileLease): void {
  if (!lease) return;
  clearInterval(lease.heartbeat);
  lease.heartbeat = undefined;
  const current = readLease(lease.file);
  if (current?.token !== lease.token) return;
  try { fs.unlinkSync(lease.file); } catch { /* already removed */ }
}

/**
 * Same-session serialization plus a filesystem-backed process-global
 * semaphore. A crashed process leaves a lease that is reclaimed at once on its
 * host once its PID is gone. A PID that still exists keeps the lease: a live
 * owner for at most a day when its start time was recorded, a reused PID, an
 * unreadable lease or one without a start time only until the stale ceiling.
 */
export function createSessionRunLock(
  maxConcurrent = 2,
  options: { leaseDir?: string | null; staleMs?: number } = {},
): SessionRunLock {
  const active = new Map<string, RunLease>();
  const capacity = Math.max(1, maxConcurrent);
  const leaseDir = options.leaseDir === undefined ? runLocksDir() : options.leaseDir;
  const staleMs = Math.max(60_000, options.staleMs ?? 30 * 60_000);

  const release = (sessionId: string): void => {
    const lease = active.get(sessionId);
    if (!lease) return;
    active.delete(sessionId);
    releaseFileLease(lease.slot);
    releaseFileLease(lease.session);
  };

  const lock: SessionRunLock = {
    acquire(sessionId, background = false) {
      if (active.has(sessionId) || active.size + (background ? 2 : 1) > capacity) return false;
      if (!leaseDir) {
        active.set(sessionId, {});
        return true;
      }
      let session: FileLease | null = null;
      const slots: FileLease[] = [];
      try {
        const sessionHash = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
        session = acquireFileLease(path.join(leaseDir, "session-" + sessionHash + ".lock"), staleMs);
        if (!session) return false;
        for (let index = 0; index < capacity && slots.length < (background ? 2 : 1); index++) {
          const held = acquireFileLease(path.join(leaseDir, "slot-" + index + ".lock"), staleMs);
          if (held) slots.push(held);
        }
        if (slots.length < (background ? 2 : 1)) {
          slots.forEach(releaseFileLease);
          releaseFileLease(session);
          return false;
        }
        const slot = slots[slots.length - 1];
        if (background) releaseFileLease(slots[0]);
        active.set(sessionId, { session, slot });
        return true;
      } catch {
        // Failing closed is safer than silently defeating the global budget.
        slots.forEach(releaseFileLease);
        releaseFileLease(session ?? undefined);
        return false;
      }
    },
    release,
    isSessionActive(sessionId) { return active.has(sessionId); },
    size() { return active.size; },
    get value() { return active.size > 0; },
    set value(next: boolean) {
      if (next || !active.size) return;
      for (const sessionId of [...active.keys()]) release(sessionId);
    },
  };
  return lock;
}

export function acquireRunLock(lock: Cell<boolean> | SessionRunLock, sessionId: string, background = false): boolean {
  if ("acquire" in lock && typeof lock.acquire === "function") return lock.acquire(sessionId, background);
  if (lock.value) return false;
  lock.value = true;
  return true;
}

export function releaseRunLock(lock: Cell<boolean> | SessionRunLock, sessionId: string): void {
  if ("release" in lock && typeof lock.release === "function") lock.release(sessionId);
  else lock.value = false;
}
