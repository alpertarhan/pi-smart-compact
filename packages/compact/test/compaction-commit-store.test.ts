import { describe, expect, it } from "bun:test";
import { createCompactionCommitStore } from "../src/app/compaction-commit-store.ts";
import type { PendingCompaction } from "../../shared/src/types.ts";

function pending(runId: string, sessionId = "s"): PendingCompaction {
  return {
    runId,
    sessionId,
    summary: "summary",
    firstKeptEntryId: "e",
    originBranchHeadId: "e",
    tokensBefore: 1,
    details: { runId } as PendingCompaction["details"],
  };
}

describe("CompactionCommitStore", () => {
  it("commits only the matching run and session exactly once", () => {
    const store = createCompactionCommitStore();
    store.stage(pending("run-123456"));
    expect(store.take("run-123456", "s")?.runId).toBe("run-123456");
    expect(store.take("run-123456", "s")).toBeNull();
  });

  it("discards a candidate confirmed for another session instead of keeping it staged", () => {
    const discarded: string[] = [];
    const store = createCompactionCommitStore({ onDiscard: (item, reason) => discarded.push(item.runId + ":" + reason) });
    store.stage(pending("run-123456"));
    expect(store.take("run-123456", "other")).toBeNull();
    expect(discarded).toEqual(["run-123456:session-mismatch"]);
    expect(store.size()).toBe(0);
  });

  it("rejects mismatched and duplicate correlation ids", () => {
    const store = createCompactionCommitStore();
    expect(() =>
      store.stage({
        ...pending("run-123456"),
        details: { runId: "different-run" } as any,
      }),
    ).toThrow("runId mismatch");
    store.stage(pending("run-123456"));
    expect(() => store.stage(pending("run-123456"))).toThrow("Duplicate");
  });

  it("bounds candidates and expires them using the latest configured TTL", () => {
    const discarded: string[] = [];
    let ttlMs = 300_000;
    const store = createCompactionCommitStore({
      ttlMs: () => ttlMs,
      maxEntries: 2,
      onDiscard: (item, reason) => discarded.push(item.runId + ":" + reason),
    });
    store.stage(pending("run-one-1"));
    store.stage(pending("run-two-2"));
    store.stage(pending("run-three"));
    expect(discarded).toEqual(["run-one-1:evicted"]);
    Bun.sleepSync(7);
    expect(store.size()).toBe(2);
    ttlMs = 5;
    expect(store.size()).toBe(0);
    expect(discarded).toEqual([
      "run-one-1:evicted",
      "run-two-2:expired",
      "run-three:expired",
    ]);
  });

  it("reports only live candidates for this session without taking or double-discarding them", () => {
    const discarded: string[] = [];
    let ttlMs = 300_000;
    const store = createCompactionCommitStore({ ttlMs: () => ttlMs, onDiscard: (_, reason) => discarded.push(reason) });
    store.stage(pending("native", "a"));
    expect(store.hasSession("a")).toBe(true);
    expect(store.hasSession("b")).toBe(false);
    ttlMs = 1;
    Bun.sleepSync(5);
    expect(store.hasSession("a")).toBe(false);
    expect(store.take("native", "a")).toBeNull();
    expect(discarded).toEqual(["expired"]);
  });

  it("clears only one session", () => {
    const discarded: string[] = [];
    const store = createCompactionCommitStore({
      onDiscard: (item, reason) => discarded.push(item.runId + ":" + reason),
    });
    store.stage(pending("run-a-123", "a"));
    store.stage(pending("run-b-123", "b"));
    expect(store.clearSession("a")).toHaveLength(1);
    expect(store.take("run-b-123", "b")?.sessionId).toBe("b");
    expect(discarded).toEqual(["run-a-123:shutdown"]);
  });
});
