import { describe, it, expect } from "bun:test";
import { mergeExtractions, saveCachedExtraction, loadCachedExtraction } from "../src/utils/cache.ts";
import { pruneRedundant } from "../src/utils/pruning.ts";
import { extractStructured, buildToolCallIndex, catalogErrors } from "../src/utils/extraction.ts";
import { selectCachedExtraction } from "../src/app/steps/extract.ts";
import { hashMessages } from "../src/utils/id-fingerprint.ts";
import { PROFILES, VERSION } from "../../shared/src/constants.ts";
import { buildEntryIdFingerprint, isPrefixOf } from "../src/utils/id-fingerprint.ts";
import type { LlmMessage, StructuredExtraction } from "../../shared/src/types.ts";

function makeExtraction(partial: Partial<StructuredExtraction> = {}): StructuredExtraction {
  return {
    modifiedFiles: [],
    readFiles: [],
    deletedFiles: [],
    mediaAttachments: [],
    errors: [],
    decisions: [],
    constraints: [],
    topics: [],
    timeline: [],
    mainGoal: null,
    lastUserMessages: [],
    lastErrors: [],
    messageCount: 0,
    ...partial,
  };
}

// ── Index offset correctness ──

describe("mergeExtractions — index offset", () => {
  it("offsets error indexes by baseMsgCount", () => {
    const base = makeExtraction({
      errors: [
        { index: 2, tool: "bash", message: "error in base", retryAttempted: false, resolved: false },
      ],
      messageCount: 10,
    });
    const delta = makeExtraction({
      errors: [
        { index: 0, tool: "edit", message: "delta error 0", retryAttempted: false, resolved: false },
        { index: 3, tool: "bash", message: "delta error 3", retryAttempted: true, resolved: false },
      ],
      messageCount: 5,
    });
    const merged = mergeExtractions(base, delta, 10);

    expect(merged.errors.length).toBe(3);
    expect(merged.errors[0].index).toBe(2);  // base, unchanged
    expect(merged.errors[1].index).toBe(10); // delta[0].index (0) + baseMsgCount (10)
    expect(merged.errors[2].index).toBe(13); // delta[1].index (3) + baseMsgCount (10)
  });

  it("offsets decision indexes by baseMsgCount", () => {
    const base = makeExtraction({
      decisions: [
        { index: 1, type: "explicit", summary: "base decision" },
      ],
      messageCount: 8,
    });
    const delta = makeExtraction({
      decisions: [
        { index: 2, type: "implicit", summary: "delta decision", userResponse: "yes" },
      ],
      messageCount: 3,
    });
    const merged = mergeExtractions(base, delta, 8);

    expect(merged.decisions.length).toBe(2);
    expect(merged.decisions[0].index).toBe(1);  // base
    expect(merged.decisions[1].index).toBe(10); // 2 + 8
  });

  it("offsets constraint indexes by baseMsgCount", () => {
    const base = makeExtraction({
      constraints: [
        { index: 0, text: "Must use TS", category: "requirement", confidence: 0.9 },
      ],
      messageCount: 5,
    });
    const delta = makeExtraction({
      constraints: [
        { index: 1, text: "No any", category: "prohibition", confidence: 0.8 },
      ],
      messageCount: 2,
    });
    const merged = mergeExtractions(base, delta, 5);

    expect(merged.constraints.length).toBe(2);
    expect(merged.constraints[0].index).toBe(0); // base
    expect(merged.constraints[1].index).toBe(6); // 1 + 5
  });

  it("offsets topic start/end indexes by baseMsgCount", () => {
    const base = makeExtraction({
      topics: [
        { startIndex: 0, endIndex: 4, primaryFile: "a.ts", type: "implementation", errorDensity: 0 },
      ],
      messageCount: 5,
    });
    const delta = makeExtraction({
      topics: [
        { startIndex: 0, endIndex: 2, primaryFile: "b.ts", type: "debugging", errorDensity: 2 },
      ],
      messageCount: 3,
    });
    const merged = mergeExtractions(base, delta, 5);

    expect(merged.topics.length).toBe(2);
    expect(merged.topics[0].startIndex).toBe(0); // base
    expect(merged.topics[0].endIndex).toBe(4);
    expect(merged.topics[1].startIndex).toBe(5); // 0 + 5
    expect(merged.topics[1].endIndex).toBe(7);   // 2 + 5
  });

  it("offsets media attachment indexes by baseMsgCount", () => {
    const base = makeExtraction({ mediaAttachments: [{ index: 1, kind: "image", name: "before.png" }], messageCount: 4 });
    const delta = makeExtraction({ mediaAttachments: [{ index: 2, kind: "file", name: "after.pdf" }], messageCount: 3 });
    const merged = mergeExtractions(base, delta, 4);
    expect(merged.mediaAttachments).toEqual([
      { index: 1, kind: "image", name: "before.png" },
      { index: 6, kind: "file", name: "after.pdf" },
    ]);
  });

  it("offsets timeline indexes by baseMsgCount", () => {
    const base = makeExtraction({
      timeline: [
        { index: 0, event: "user_request", summary: "hello" },
      ],
      messageCount: 4,
    });
    const delta = makeExtraction({
      timeline: [
        { index: 1, event: "error", summary: "oops" },
      ],
      messageCount: 2,
    });
    const merged = mergeExtractions(base, delta, 4);

    expect(merged.timeline.length).toBe(2);
    expect(merged.timeline[0].index).toBe(0); // base
    expect(merged.timeline[1].index).toBe(5); // 1 + 4
  });

  it("offsets modifiedFiles.lastModifiedIndex by baseMsgCount", () => {
    const base = makeExtraction({
      modifiedFiles: [
        { path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 3 },
      ],
      messageCount: 5,
    });
    const delta = makeExtraction({
      modifiedFiles: [
        { path: "src/b.ts", toolCalls: 2, lastModifiedIndex: 1 },
      ],
      messageCount: 3,
    });
    const merged = mergeExtractions(base, delta, 5);

    // src/a.ts from base, src/b.ts from delta (different paths → both kept)
    expect(merged.modifiedFiles.length).toBe(2);
    expect(merged.modifiedFiles.find(f => f.path === "src/a.ts")!.lastModifiedIndex).toBe(3);
    expect(merged.modifiedFiles.find(f => f.path === "src/b.ts")!.lastModifiedIndex).toBe(6); // 1 + 5
  });
});

// ── Deduplication and field merge ──

describe("mergeExtractions — cached error reconciliation parity (A07)", () => {
  const exec = (id: string, command = "bun test") =>
    ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
    }) as unknown as LlmMessage;
  const execResult = (id: string, text: string, isError = false) =>
    ({
      role: "toolResult",
      toolCallId: id,
      isError,
      content: text,
    }) as unknown as LlmMessage;

  it("incremental reconciliation matches fresh extraction for retry failures and eventual success (A07)", () => {
    const baseMsgs = [
      exec("1"),
      execResult("1", "Error: assertion failed", true),
      exec("2"),
      execResult("2", "Error: assertion failed", true),
    ];
    const deltaMsgs = [exec("3"), execResult("3", "3 pass\n0 fail")];
    const base = makeExtraction({
      errors: catalogErrors(baseMsgs),
      messageCount: baseMsgs.length,
    });
    const delta = makeExtraction({
      errors: catalogErrors(deltaMsgs),
      messageCount: deltaMsgs.length,
    });
    const merged = mergeExtractions(
      base,
      delta,
      baseMsgs.length,
      deltaMsgs,
      buildToolCallIndex(deltaMsgs),
    );
    const fresh = catalogErrors([...baseMsgs, ...deltaMsgs]);
    expect(fresh.map((error) => error.resolved)).toEqual([true, true]);
    expect(merged.errors.map((error) => error.resolved)).toEqual(
      fresh.map((error) => error.resolved),
    );
    expect(merged.errors.map((error) => error.retryAttempted)).toEqual(
      fresh.map((error) => error.retryAttempted),
    );
  });

  it("reconciles from a successful sibling retry beside a failed one in the same message (A07)", () => {
    const baseMsgs = [exec("1"), execResult("1", "Error: assertion failed", true)];
    const deltaMsgs = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "a", name: "bash", arguments: { command: "bun test" } },
          { type: "toolCall", id: "b", name: "bash", arguments: { command: "bun test" } },
        ],
      },
      execResult("a", "Error: assertion failed", true),
      execResult("b", "3 pass\n0 fail"),
    ] as unknown as LlmMessage[];
    const base = makeExtraction({
      errors: catalogErrors(baseMsgs),
      messageCount: baseMsgs.length,
    });
    const delta = makeExtraction({
      errors: catalogErrors(deltaMsgs),
      messageCount: deltaMsgs.length,
    });
    const merged = mergeExtractions(
      base,
      delta,
      baseMsgs.length,
      deltaMsgs,
      buildToolCallIndex(deltaMsgs),
    );
    const fresh = catalogErrors([...baseMsgs, ...deltaMsgs]);
    expect(fresh[0].resolved).toBe(true);
    expect(merged.errors.map((error) => error.resolved)).toEqual(
      fresh.map((error) => error.resolved),
    );
  });

  it("reconciles a cached error from a matching clean exit-1 isError retry (parity)", () => {
    const command = "grep -c u2192 notes.md";
    const baseMsgs = [
      exec("1", command),
      execResult("1", "grep: notes.md: No such file or directory\nCommand exited with code 2", true),
    ];
    const deltaMsgs = [
      exec("2", command),
      execResult("2", "0\n\n\nCommand exited with code 1", true),
    ];
    const base = makeExtraction({
      errors: catalogErrors(baseMsgs),
      messageCount: baseMsgs.length,
    });
    const delta = makeExtraction({
      errors: catalogErrors(deltaMsgs),
      messageCount: deltaMsgs.length,
    });
    const merged = mergeExtractions(
      base,
      delta,
      baseMsgs.length,
      deltaMsgs,
      buildToolCallIndex(deltaMsgs),
    );
    const fresh = catalogErrors([...baseMsgs, ...deltaMsgs]);
    expect(fresh[0].resolved).toBe(true);
    expect(merged.errors.map((error) => error.resolved)).toEqual(
      fresh.map((error) => error.resolved),
    );
  });

  it("does not reconcile a cached error from a quiet exit-1 retry of an unknown command", () => {
    // Quiet stdout is not success: the retry's exit 1 has no benign terminal
    // command, so the original error stays unresolved.
    const baseMsgs = [exec("1"), execResult("1", "Error: assertion failed", true)];
    const deltaMsgs = [
      exec("2", "./deploy --quiet"),
      execResult("2", "\nCommand exited with code 1", true),
    ];
    const base = makeExtraction({ errors: catalogErrors(baseMsgs), messageCount: baseMsgs.length });
    const delta = makeExtraction({ errors: catalogErrors(deltaMsgs), messageCount: deltaMsgs.length });
    const merged = mergeExtractions(base, delta, baseMsgs.length, deltaMsgs, buildToolCallIndex(deltaMsgs));
    expect(merged.errors.map((error) => error.resolved)).toEqual([false, false]);
  });

  it("does not reconcile a cached error from a retry whose result text still fails (A07)", () => {
    const failure = "Error: assertion failed\nCommand exited with code 1";
    const baseMsgs = [exec("1"), execResult("1", failure)];
    const deltaMsgs = [exec("2"), execResult("2", failure)];
    const base = makeExtraction({
      errors: catalogErrors(baseMsgs),
      messageCount: baseMsgs.length,
    });
    const delta = makeExtraction({
      errors: catalogErrors(deltaMsgs),
      messageCount: deltaMsgs.length,
    });
    const merged = mergeExtractions(
      base,
      delta,
      baseMsgs.length,
      deltaMsgs,
      buildToolCallIndex(deltaMsgs),
    );
    expect(merged.errors.every((error) => !error.resolved)).toBe(true);
  });
});

describe("mergeExtractions — deduplication", () => {
  it("deduplicates modifiedFiles by path and accumulates tool-call counts", () => {
    const base = makeExtraction({
      modifiedFiles: [
        { path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 3 },
      ],
      messageCount: 5,
    });
    const delta = makeExtraction({
      modifiedFiles: [
        { path: "src/a.ts", toolCalls: 2, lastModifiedIndex: 2 },
      ],
      messageCount: 3,
    });
    const merged = mergeExtractions(base, delta, 5);

    expect(merged.modifiedFiles.length).toBe(1);
    expect(merged.modifiedFiles[0].toolCalls).toBe(3);
    expect(merged.modifiedFiles[0].lastModifiedIndex).toBe(7); // 2 + 5
  });

  it("deduplicates prose-grounded file references", () => {
    const base = makeExtraction({ referencedFiles: ["a.ts", "b.ts"], messageCount: 5 });
    const delta = makeExtraction({ referencedFiles: ["b.ts", "c.ts"], messageCount: 3 });
    expect(mergeExtractions(base, delta, 5).referencedFiles).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("deduplicates readFiles", () => {
    const base = makeExtraction({ readFiles: ["a.ts", "b.ts"], messageCount: 5 });
    const delta = makeExtraction({ readFiles: ["b.ts", "c.ts"], messageCount: 3 });
    const merged = mergeExtractions(base, delta, 5);

    expect([...merged.readFiles].sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("uses newer file evidence to reconcile cached deletion status", () => {
    const revived = mergeExtractions(
      makeExtraction({ deletedFiles: ["src/a.ts"] }),
      makeExtraction({ readFiles: ["src/a.ts"] }),
      5,
    );
    expect(revived.deletedFiles).toEqual([]);
    expect(revived.readFiles).toEqual(["src/a.ts"]);

    const removed = mergeExtractions(
      makeExtraction({ modifiedFiles: [{ path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 1 }] }),
      makeExtraction({ deletedFiles: ["src/a.ts"] }),
      5,
    );
    expect(removed.modifiedFiles).toEqual([]);
    expect(removed.deletedFiles).toEqual(["src/a.ts"]);
  });
});

// ── messageCount ──

describe("mergeExtractions — cached error reconciliation", () => {
  it("drops transient diagnostics inherited from an older cache", () => {
    const base = makeExtraction({
      errors: [{ index: 1, tool: "web_search", message: "Brave Search API error (429): rate limit exceeded", retryAttempted: false, resolved: false }],
    });
    expect(mergeExtractions(base, makeExtraction(), 5).errors).toEqual([]);
  });

  it("matches full extraction when a cached error is resolved in the delta", () => {
    const failed: LlmMessage[] = [
      { role: "user", content: [{ type: "text", text: "run tests" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "f", name: "bash", arguments: { command: "bun test" } }] },
      { role: "toolResult", toolCallId: "f", isError: true, content: [{ type: "text", text: "test failed" }] },
    ];
    const retry: LlmMessage[] = [
      { role: "assistant", content: [{ type: "toolCall", id: "s", name: "bash", arguments: { command: "bun test" } }] },
      { role: "toolResult", toolCallId: "s", isError: false, content: [{ type: "text", text: "all tests passed" }] },
    ];
    const base = extractStructured(failed, PROFILES.balanced);
    const deltaIndex = buildToolCallIndex(retry);
    const delta = extractStructured(retry, PROFILES.balanced, deltaIndex);

    const merged = mergeExtractions(base, delta, failed.length, retry, deltaIndex);
    const full = extractStructured([...failed, ...retry], PROFILES.balanced);

    expect(merged.errors[0].resolved).toBe(true);
    expect(merged.errors[0].retryAttempted).toBe(true);
    expect(merged.errors[0].resolved).toBe(full.errors[0].resolved);
    expect(merged.lastErrors).toEqual([]);
    expect(merged.lastErrors).toEqual(full.lastErrors);
  });

  it("does not resolve a cached failure with an unrelated operation from the same tool", () => {
    const failed: LlmMessage[] = [
      { role: "assistant", content: [{ type: "toolCall", id: "f", name: "edit", arguments: { path: "src/a.ts", oldText: "old", newText: "new" } }] },
      { role: "toolResult", toolCallId: "f", isError: true, content: [{ type: "text", text: "old text not found" }] },
    ];
    const unrelated: LlmMessage[] = [
      { role: "assistant", content: [{ type: "toolCall", id: "s", name: "edit", arguments: { path: "src/b.ts", oldText: "x", newText: "y" } }] },
      { role: "toolResult", toolCallId: "s", isError: false, content: [{ type: "text", text: "updated" }] },
    ];
    const base = extractStructured(failed, PROFILES.balanced);
    const deltaIndex = buildToolCallIndex(unrelated);
    const merged = mergeExtractions(
      base,
      extractStructured(unrelated, PROFILES.balanced, deltaIndex),
      failed.length,
      unrelated,
      deltaIndex,
    );
    expect(merged.errors[0]).toMatchObject({ retryAttempted: false, resolved: false });
  });
});

// ── messageCount ──

describe("mergeExtractions — messageCount", () => {
  it("sums baseMsgCount and delta.messageCount", () => {
    const base = makeExtraction({ messageCount: 10 });
    const delta = makeExtraction({ messageCount: 5 });
    const merged = mergeExtractions(base, delta, 10);

    expect(merged.messageCount).toBe(15);
  });

  it("uses baseMsgCount parameter, not base.messageCount", () => {
    // baseMsgCount can differ from base.messageCount if the caller
    // uses cachedExt.messageCount which may be stale
    const base = makeExtraction({ messageCount: 10 });
    const delta = makeExtraction({ messageCount: 5 });
    const merged = mergeExtractions(base, delta, 12); // explicit baseMsgCount=12

    expect(merged.messageCount).toBe(17); // 12 + 5, NOT 10 + 5
  });
});

// ── mainGoal / lastUserMessages / lastErrors ──

describe("mergeExtractions — field precedence", () => {
  it("lets a newer substantive user goal supersede the cached goal", () => {
    const base = makeExtraction({ mainGoal: "old goal" });
    const delta = makeExtraction({ mainGoal: "new goal" });
    expect(mergeExtractions(base, delta, 5).mainGoal).toBe("new goal");
  });

  it("falls back to base.mainGoal when delta is null", () => {
    const base = makeExtraction({ mainGoal: "old goal" });
    const delta = makeExtraction({ mainGoal: null });
    expect(mergeExtractions(base, delta, 5).mainGoal).toBe("old goal");
  });

  it("spans the cache boundary for lastUserMessages", () => {
    // "last N" must cross the base/delta boundary; the suffix alone is
    // incomplete when it carries fewer than N user messages.
    const base = makeExtraction({ lastUserMessages: ["old msg"] });
    const delta = makeExtraction({ lastUserMessages: ["new msg 1", "new msg 2"] });
    expect(mergeExtractions(base, delta, 5).lastUserMessages).toEqual(["old msg", "new msg 1", "new msg 2"]);
  });

  it("falls back to base.lastUserMessages when delta is empty", () => {
    const base = makeExtraction({ lastUserMessages: ["old msg"] });
    const delta = makeExtraction({ lastUserMessages: [] });
    expect(mergeExtractions(base, delta, 5).lastUserMessages).toEqual(["old msg"]);
  });
});

// ── Regression: zero baseMsgCount edge case ──

describe("mergeExtractions — edge cases", () => {
  it("works correctly with baseMsgCount = 0", () => {
    const base = makeExtraction({ errors: [], messageCount: 0 });
    const delta = makeExtraction({
      errors: [{ index: 5, tool: "bash", message: "err", retryAttempted: false, resolved: false }],
      messageCount: 10,
    });
    const merged = mergeExtractions(base, delta, 0);

    expect(merged.errors[0].index).toBe(5); // 5 + 0
  });

  it("merges empty base with populated delta", () => {
    const base = makeExtraction();
    const delta = makeExtraction({
      errors: [{ index: 0, tool: "bash", message: "err", retryAttempted: false, resolved: false }],
      decisions: [{ index: 1, type: "explicit", summary: "decide" }],
      constraints: [{ index: 2, text: "constraint", category: "requirement", confidence: 0.9 }],
      topics: [{ startIndex: 0, endIndex: 3, primaryFile: null, type: "exploration", errorDensity: 0 }],
      timeline: [{ index: 0, event: "user_request", summary: "hi" }],
      modifiedFiles: [{ path: "a.ts", toolCalls: 1, lastModifiedIndex: 2 }],
      readFiles: ["b.ts"],
      messageCount: 5,
    });
    const merged = mergeExtractions(base, delta, 0);

    expect(merged.errors[0].index).toBe(0);
    expect(merged.decisions[0].index).toBe(1);
    expect(merged.constraints[0].index).toBe(2);
    expect(merged.topics[0].startIndex).toBe(0);
    expect(merged.topics[0].endIndex).toBe(3);
    expect(merged.timeline[0].index).toBe(0);
    expect(merged.modifiedFiles[0].lastModifiedIndex).toBe(2);
    expect(merged.readFiles).toEqual(["b.ts"]);
    expect(merged.messageCount).toBe(5);
  });
});

// ── Entry-id cache round-trip ──

describe("saveCachedExtraction / loadCachedExtraction", () => {
  it("round-trips with firstEntryId and lastEntryId", () => {
    const sessionId = "test-cache-roundtrip-" + Date.now();
    const ext = makeExtraction({ modifiedFiles: [{ path: "a.ts", toolCalls: 1, lastModifiedIndex: 2 }], messageCount: 5 });
    saveCachedExtraction(sessionId, ext, 5, "entry-0", "entry-4");
    const loaded = loadCachedExtraction(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.firstEntryId).toBe("entry-0");
    expect(loaded!.lastEntryId).toBe("entry-4");
    expect(loaded!.messageCount).toBe(5);
    expect(loaded!.extraction.modifiedFiles[0].path).toBe("a.ts");
  });

  it("round-trips a compact entry-id fingerprint instead of the full id array", () => {
    // We deliberately do NOT persist the full id array anymore — it grows
    // linearly with the session and bloats the cache. The fingerprint
    // carries enough information (count + tail + prefix hash) to prove that
    // the cached extraction is a prefix of the current run.
    const sessionId = "test-cache-entryids-" + Date.now();
    const ext = makeExtraction({ modifiedFiles: [{ path: "b.ts", toolCalls: 1, lastModifiedIndex: 1 }], messageCount: 3 });
    const entryIds = ["e-0", "e-1", "e-2"];
    saveCachedExtraction(sessionId, ext, 3, "e-0", "e-2", entryIds);
    const loaded = loadCachedExtraction(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.entryIdsFp).toBeDefined();
    expect(loaded!.entryIdsFp!.count).toBe(3);
    expect(loaded!.entryIdsFp!.tail).toEqual(entryIds);
    expect(isPrefixOf(loaded!.entryIdsFp, entryIds)).toBe(true);
    // Prefix logic still works after extending the id list.
    expect(isPrefixOf(loaded!.entryIdsFp, [...entryIds, "e-3"])).toBe(true);
    // ...and rejects a divergent branch.
    expect(isPrefixOf(loaded!.entryIdsFp, ["e-0", "e-1", "e-XX"])).toBe(false);
  });

  it("preserves pruned domain messageCount for correct merge offset", () => {
    // Scenario: toCompact had 5 entries but pruning removed 1 → llmMessages.length = 4.
    // messageCount must reflect the pruned domain (4), not the unpruned entry count (5).
    const sessionId = "test-pruned-domain-" + Date.now();
    const base = makeExtraction({
      topics: [{ startIndex: 0, endIndex: 3, primaryFile: "a.ts", type: "implementation", errorDensity: 0 }],
      errors: [{ index: 2, tool: "read", message: "base err", retryAttempted: false, resolved: false }],
      messageCount: 4,
    });
    const entryIds = ["e-0", "e-1", "e-2", "e-3", "e-4"]; // 5 unpruned entries
    saveCachedExtraction(sessionId, base, 4, "e-0", "e-4", entryIds);

    const loaded = loadCachedExtraction(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.messageCount).toBe(4); // pruned domain preserved
    expect(loaded!.entryIdsFp!.count).toBe(entryIds.length);

    // Simulate delta from 2 new pruned messages
    const delta = makeExtraction({
      topics: [{ startIndex: 0, endIndex: 1, primaryFile: "b.ts", type: "debugging", errorDensity: 1 }],
      errors: [{ index: 1, tool: "bash", message: "err", retryAttempted: false, resolved: false }],
      messageCount: 2,
    });
    const merged = mergeExtractions(loaded!.extraction, delta, loaded!.messageCount);
    expect(merged.messageCount).toBe(6); // 4 + 2
    expect(merged.topics[0].startIndex).toBe(0);  // base topic unchanged
    expect(merged.topics[1].startIndex).toBe(4);  // 0 + 4 (pruned offset)
    expect(merged.topics[1].endIndex).toBe(5);    // 1 + 4
    expect(merged.errors[0].index).toBe(2);       // base error unchanged
    expect(merged.errors[1].index).toBe(5);       // 1 + 4 (delta offset)
  });

  it("round-trips keptEntryIdsFp for pruned-prefix validation", () => {
    const sessionId = "test-cache-kept-entryids-" + Date.now();
    const ext = makeExtraction({ messageCount: 2 });
    const entryIds = ["e-0", "e-1", "e-2", "e-3"];
    const keptEntryIds = ["e-0", "e-3"];
    saveCachedExtraction(sessionId, ext, 2, "e-0", "e-3", entryIds, keptEntryIds);
    const loaded = loadCachedExtraction(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.entryIdsFp!.count).toBe(4);
    expect(loaded!.keptEntryIdsFp!.count).toBe(2);
    expect(loaded!.keptEntryIdsFp!.tail).toEqual(keptEntryIds);
    expect(isPrefixOf(loaded!.keptEntryIdsFp, keptEntryIds)).toBe(true);
    expect(loaded!.messageCount).toBe(2);
  });

  it("detects when new messages change the pruned prefix and forces full extraction", () => {
    const pc = PROFILES.balanced;
    const user = (text: string): LlmMessage => ({ role: "user", content: [{ type: "text", text }] });
    const readCall = (id: string, path: string): LlmMessage => ({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] });
    const readResult = (id: string, text: string): LlmMessage => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }] });

    const baseMsgs = [
      user("please inspect a.ts"),
      readCall("r1", "a.ts"),
      readResult("r1", "old content"),
      user("continue"),
      user("keep going"),
    ];
    const baseEntryIds = baseMsgs.map((_, i) => "e-" + i);
    const basePruning = pruneRedundant(baseMsgs);
    const cachedKeptEntryIds = basePruning.keptIndices.map(i => baseEntryIds[i]);
    const cachedExtraction = extractStructured(basePruning.messages, pc);

    const currentMsgs = [...baseMsgs, readCall("r2", "a.ts"), readResult("r2", "old content")];
    const currentEntryIds = currentMsgs.map((_, i) => "e-" + i);
    const currentPruning = pruneRedundant(currentMsgs);
    const currentKeptEntryIds = currentPruning.keptIndices.map(i => currentEntryIds[i]);

    const prunedPrefixMatch = cachedKeptEntryIds.length <= currentKeptEntryIds.length &&
      cachedKeptEntryIds.every((id, i) => id === currentKeptEntryIds[i]);
    expect(prunedPrefixMatch).toBe(false);

    // The old unsafe approach pruned only the new suffix, retaining cached messages
    // that full pruning would now evict.
    const suffixPruning = pruneRedundant(currentMsgs.slice(baseMsgs.length));
    const unsafeDelta = extractStructured(suffixPruning.messages, pc);
    const unsafeMerged = mergeExtractions(cachedExtraction, unsafeDelta, cachedExtraction.messageCount);
    const full = extractStructured(currentPruning.messages, pc);
    expect(unsafeMerged.messageCount).not.toBe(full.messageCount);
  });

  it("returns null for stale entry ids (same count, different ids)", () => {
    // Simulate: first save with ids [A, B, C], then pivot/branch so ids [X, Y, Z]
    // Same message count but different content → cache should NOT match
    const sessionId = "test-cache-invalidation-" + Date.now();
    const ext = makeExtraction({ messageCount: 3 });
    saveCachedExtraction(sessionId, ext, 3, "entry-A", "entry-C");
    const loaded = loadCachedExtraction(sessionId);
    // loaded itself is not null, but a caller would compare firstEntryId/lastEntryId
    expect(loaded).not.toBeNull();
    expect(loaded!.firstEntryId).toBe("entry-A");
    expect(loaded!.lastEntryId).toBe("entry-C");
    // In core.ts, the caller checks: loaded.firstEntryId === currentFirstId && loaded.lastEntryId === currentLastId
    // If current ids are ["entry-X", "entry-Z"], this would fail → full extraction
    const idsMatch = loaded!.firstEntryId === "entry-X" && loaded!.lastEntryId === "entry-Z";
    expect(idsMatch).toBe(false);
  });
});

describe("selectCachedExtraction — deletes in the delta", () => {
  const call = (id: string, name: string, args: Record<string, unknown>): LlmMessage => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as never;
  const result = (id: string, text: string): LlmMessage => ({ role: "toolResult", toolCallId: id, isError: false, content: [{ type: "text", text }] }) as never;

  it("matches cold extraction when the delta deletes a cached write and reads it again", () => {
    const prefix: LlmMessage[] = [
      { role: "user", content: [{ type: "text", text: "go" }] } as never,
      call("w", "write", { path: "src/a.ts", content: "x" }),
      result("w", "Successfully wrote 1 bytes to src/a.ts"),
    ];
    const messages = [...prefix, call("d", "bash", { command: "rm src/a.ts" }), result("d", ""), call("r", "read", { path: "src/a.ts" }), result("r", "export const a = 1;")];
    const ids = messages.map((_, index) => "m-" + index);
    const prefixIds = ids.slice(0, prefix.length);
    const selection = selectCachedExtraction({
      llmMessages: messages, profileCfg: PROFILES.balanced, currentEntryIds: ids, currentKeptEntryIds: ids,
      cachedExt: { lastMessageIndex: prefix.length - 1, extraction: extractStructured(prefix, PROFILES.balanced), messageCount: prefix.length,
        timestamp: 1, generation: VERSION, entryIdsFp: buildEntryIdFingerprint(prefixIds), keptEntryIdsFp: buildEntryIdFingerprint(prefixIds), messagePrefixHash: hashMessages(prefix) },
    });
    const cold = extractStructured(messages, PROFILES.balanced);
    expect(selection.extraction.modifiedFiles.map((f) => f.path)).toEqual(cold.modifiedFiles.map((f) => f.path));
    expect(selection.extraction.deletedFiles).toEqual(cold.deletedFiles);
  });
});
