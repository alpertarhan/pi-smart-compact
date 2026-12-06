import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadCachedExtraction } from "../src/utils/cache.ts";
import { selectCachedExtraction } from "../src/app/steps/extract.ts";
import { extractStructured } from "../src/utils/extraction.ts";
import { buildEntryIdFingerprint, hashMessages } from "../src/utils/id-fingerprint.ts";
import { PROFILES, VERSION } from "../packages/shared/src/constants.ts";
import { extractionCacheFile } from "../packages/shared/src/infra/paths.ts";
import type { LlmMessage } from "../packages/shared/src/types.ts";

// Option A (perf/extraction-cache-ttl): the 1-hour TTL was deleted. A
// same-prefix cache older than one hour still loads and still is used by
// selectCachedExtraction; the other guards (content hash) still reject.

function messages(): LlmMessage[] {
  return [
    { role: "user", content: "Set up the project." },
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
  ];
}

function matchingCache(msgs: LlmMessage[], prefix: number) {
  const ext = extractStructured(msgs.slice(0, prefix), PROFILES.balanced);
  const ids = msgs.map((_, index) => "m-" + index);
  return {
    lastMessageIndex: prefix - 1,
    extraction: ext,
    messageCount: prefix,
    timestamp: Date.now() - 100 * 60 * 60 * 1000, // 100 hours old
    generation: VERSION,
    messagePrefixHash: hashMessages(msgs, prefix),
    firstEntryId: ids[0],
    lastEntryId: ids[prefix - 1],
    entryIdsFp: buildEntryIdFingerprint(ids.slice(0, prefix)),
    keptEntryIdsFp: buildEntryIdFingerprint(ids.slice(0, prefix)),
  };
}

describe("extraction cache prune", () => {
  it("removes an orphaned temp file past the prune age", async () => {
    const orphan = extractionCacheFile("test-orphan-" + Date.now()) + ".tmp.1.ab";
    fs.mkdirSync(path.dirname(orphan), { recursive: true });
    fs.writeFileSync(orphan, "{");
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(orphan, old, old);
    loadCachedExtraction("test-orphan-trigger");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe("option A: no 1-hour TTL on extraction cache", () => {
  const sessionId = "test-cache-ttl-" + Date.now();
  const profile = PROFILES.balanced;

  it("an old same-prefix cache still loads (TTL deleted)", () => {
    const file = extractionCacheFile(sessionId);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = matchingCache(messages(), 2);
      fs.writeFileSync(file, JSON.stringify(payload));
      const loaded = loadCachedExtraction(sessionId);
      expect(loaded).not.toBeNull();
      expect(loaded!.messageCount).toBe(2);
    } finally {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    }
  });

  it("an old same-prefix cache still yields an exact hit through select", () => {
    const msgs = messages();
    const ids = msgs.map((_, index) => "m-" + index);
    const selection = selectCachedExtraction({
      llmMessages: msgs, profileCfg: profile, currentEntryIds: ids, currentKeptEntryIds: ids,
      cachedExt: matchingCache(msgs, msgs.length) as never,
    });
    expect(selection.cache).toBe("exact");
  });

  it("old prefix still yields an incremental hit from the delta merge", () => {
    const msgs = [
      { role: "user", content: "Set up the project." },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      { role: "user", content: "Now add the test." },
    ] as unknown as LlmMessage[];
    const prefix = 2;
    const ids = msgs.map((_, index) => "m-" + index);
    const selection = selectCachedExtraction({
      llmMessages: msgs, profileCfg: profile, currentEntryIds: ids, currentKeptEntryIds: ids,
      cachedExt: matchingCache(msgs, prefix) as never,
    });
    expect(selection.cache).toBe("incremental");
  });

  it("a content-hash mismatch still misses", () => {
    const msgs = messages();
    const cache = matchingCache(msgs, msgs.length);
    const other = messages();
    other[0] = { role: "user", content: "Different content entirely." };
    const ids = msgs.map((_, index) => "m-" + index);
    const selection = selectCachedExtraction({
      llmMessages: other, profileCfg: profile, currentEntryIds: ids, currentKeptEntryIds: ids,
      cachedExt: { ...cache, messagePrefixHash: "bogus" } as never,
    });
    expect(selection.cache).toBe("miss");
  });

  it("wrong generation still misses", () => {
    const msgs = messages();
    const ids = msgs.map((_, index) => "m-" + index);
    const selection = selectCachedExtraction({
      llmMessages: msgs, profileCfg: profile, currentEntryIds: ids, currentKeptEntryIds: ids,
      cachedExt: { ...matchingCache(msgs, msgs.length), generation: "0.0.1-ancient" } as never,
    });
    expect(selection.cache).toBe("miss");
  });
});
