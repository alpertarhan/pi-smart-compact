import type { PendingCompaction } from "../../../shared/src/types.ts";

interface Entry {
  pending: PendingCompaction;
  createdAt: number;
}

/**
 * "foreign": another compaction (Pi's own or another extension's) was applied while this candidate waited.
 * "session-mismatch": the run was confirmed for a different session; the candidate can never commit.
 */
export type CommitDiscardReason = "expired" | "evicted" | "aborted" | "shutdown" | "apply-error" | "foreign" | "session-mismatch";

interface CompactionCommitStore {
  stage(pending: PendingCompaction): void;
  take(runId: string, sessionId: string): PendingCompaction | null;
  discard(runId: string, reason: CommitDiscardReason): PendingCompaction | null;
  clearSession(sessionId: string, reason?: CommitDiscardReason): PendingCompaction[];
  hasSession(sessionId: string): boolean;
  size(): number;
}

/**
 * Holds summaries only between session_before_compact and session_compact.
 * Nothing durable is written until `take()` confirms both run and session.
 */
export function createCompactionCommitStore(options: {
  ttlMs?: number | (() => number);
  maxEntries?: number;
  onDiscard?: (pending: PendingCompaction, reason: CommitDiscardReason) => void;
} = {}): CompactionCommitStore {
  const ttlMs = () => Math.max(1, (typeof options.ttlMs === "function" ? options.ttlMs() : options.ttlMs) ?? 5 * 60_000);
  const maxEntries = Math.max(1, options.maxEntries ?? 16);
  const entries = new Map<string, Entry>();

  const remove = (runId: string, reason: CommitDiscardReason, notify: boolean): PendingCompaction | null => {
    const entry = entries.get(runId);
    if (!entry) return null;
    entries.delete(runId);
    if (notify) options.onDiscard?.(entry.pending, reason);
    return entry.pending;
  };

  const sweep = (): void => {
    const now = Date.now();
    for (const [runId, entry] of entries) {
      if (now - entry.createdAt > ttlMs()) remove(runId, "expired", true);
    }
  };

  return {
    stage(pending) {
      sweep();
      if (!pending.runId || pending.details.runId !== pending.runId) {
        throw new Error("Compaction candidate runId mismatch");
      }
      if (entries.has(pending.runId)) throw new Error("Duplicate compaction candidate runId");
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value as string | undefined;
        if (!oldest) break;
        remove(oldest, "evicted", true);
      }
      entries.set(pending.runId, { pending, createdAt: Date.now() });
    },

    take(runId, sessionId) {
      sweep();
      const entry = entries.get(runId);
      if (!entry) return null;
      if (entry.pending.sessionId !== sessionId) {
        remove(runId, "session-mismatch", true);
        return null;
      }
      entries.delete(runId);
      return entry.pending;
    },

    discard(runId, reason) {
      sweep();
      return remove(runId, reason, true);
    },

    clearSession(sessionId, reason = "shutdown") {
      sweep();
      const removed: PendingCompaction[] = [];
      for (const [runId, entry] of entries) {
        if (entry.pending.sessionId !== sessionId) continue;
        const pending = remove(runId, reason, true);
        if (pending) removed.push(pending);
      }
      return removed;
    },

    hasSession(sessionId) {
      sweep();
      for (const entry of entries.values()) if (entry.pending.sessionId === sessionId) return true;
      return false;
    },

    size() {
      sweep();
      return entries.size;
    },
  };
}
