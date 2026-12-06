import { describe, expect, it } from "bun:test";
import { FIVE_MINUTES_MS, ONE_HOUR_MS, REBUILD_MIN_TOKENS } from "../packages/shared/src/constants.ts";
import type { ModelPromptCache } from "@earendil-works/pi-ai";
import { cacheLifetimeMs, cacheWriteTierMs, createHostCacheLedger, formatCacheLedgerSummary } from "../src/app/host-cache-ledger.ts";

const MINUTE = 60_000;
function usage(input: number, cacheRead: number, cacheWrite = 0, extra: Record<string, unknown> = {}) {
  return { input, output: 100, cacheRead, cacheWrite, totalTokens: input + cacheRead + cacheWrite + 100, ...extra };
}
/** Explicit model metadata and a stable route, as supplied by the extension hook. */
function ledgerWithMetadata(promptCache: ModelPromptCache = { short: 300, long: 300 }) {
  const ledger = createHostCacheLedger();
  return { ...ledger, observe: (message: Parameters<typeof ledger.observe>[0], at?: number) =>
    ledger.observe({ provider: "anthropic", model: "fixture", ...message }, at, promptCache) };
}

/** Session with a warm first request at t=0. */
function warm() {
  const ledger = ledgerWithMetadata();
  ledger.reset("s1");
  ledger.observe({ usage: usage(1_000, 0, 100_000), provider: "anthropic" }, 0);
  return ledger;
}

describe("model cache lifetime", () => {
  it("uses model metadata in seconds, not a provider-name or five-minute fallback", () => {
    expect(cacheLifetimeMs(undefined, { short: 1_800, long: 1_800 })).toBe(30 * MINUTE);
    expect(cacheLifetimeMs(undefined, { short: 300, long: 86_400 })).toBe(24 * ONE_HOUR_MS);
    expect(cacheLifetimeMs({ cacheWrite1h: 1 }, { short: 300 })).toBe(ONE_HOUR_MS);
    expect(cacheLifetimeMs(undefined)).toBeNull();
    expect(cacheLifetimeMs({ cacheWrite1h: 1 })).toBeNull();
    expect(cacheLifetimeMs(undefined, {})).toBeNull();
  });

  it.each([0, -1, NaN, Infinity, Number.MAX_VALUE])("fails closed on invalid lifetime %s", invalid => {
    expect(cacheLifetimeMs(undefined, { short: 300, long: invalid })).toBeNull();
  });
});

describe("write-tier evidence", () => {
  const tiers: ModelPromptCache = { short: 300, long: 3_600 };

  it("derives the written tier only from a cache write with a numeric 1h split", () => {
    expect(cacheWriteTierMs({ cacheWrite: 5_000, cacheWrite1h: 0 }, tiers)).toBe(FIVE_MINUTES_MS);
    expect(cacheWriteTierMs({ cacheWrite: 5_000, cacheWrite1h: 5_000 }, tiers)).toBe(ONE_HOUR_MS);
    // No write, no split or non-numeric split: no evidence, keep the previous tier.
    expect(cacheWriteTierMs({ cacheRead: 9_000, cacheWrite: 0, cacheWrite1h: 0 }, tiers)).toBeNull();
    expect(cacheWriteTierMs({ cacheWrite: 5_000 }, tiers)).toBeNull();
    expect(cacheWriteTierMs({ cacheWrite: 5_000, cacheWrite1h: Number.NaN }, tiers)).toBeNull();
    expect(cacheWriteTierMs({ cacheWrite1h: 5_000 }, tiers)).toBeNull();
    // A short write without an advertised short tier proves nothing.
    expect(cacheWriteTierMs({ cacheWrite: 5_000, cacheWrite1h: 0 }, { long: 3_600 })).toBeNull();
  });

  it("lets later short-tier writes lower the advertised fallback a pure read set", () => {
    const ledger = ledgerWithMetadata(tiers);
    ledger.reset("s1");
    ledger.observe({ usage: usage(0, 80_000) }, 0); // resumed session: first request is a pure read
    ledger.observe({ usage: usage(1_000, 80_000, 2_000, { cacheWrite1h: 0 }) }, MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 82_000, { cacheWrite1h: 0 }) }, 8 * MINUTE)?.cause).toBe("idle-expiry");
  });

  it("labels a gap of more than 5 min after short-tier writes as idle expiry, not foreign", () => {
    const ledger = ledgerWithMetadata(tiers);
    ledger.reset("s1");
    ledger.observe({ usage: usage(1_000, 0, 80_000, { cacheWrite1h: 0 }) }, 0);
    ledger.observe({ usage: usage(0, 80_000) }, MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 80_000, { cacheWrite1h: 0 }) }, 7 * MINUTE)?.cause).toBe("idle-expiry");
  });

  it("keeps an older 1h write winning over a newer short-tier write", () => {
    const ledger = ledgerWithMetadata(tiers);
    ledger.reset("s1");
    ledger.observe({ usage: usage(1_000, 0, 80_000, { cacheWrite1h: 80_000 }) }, 0);
    ledger.observe({ usage: usage(0, 0, 500, { cacheWrite1h: 0 }) }, MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, 30 * MINUTE)?.cause).toBe("foreign");
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, 31 * MINUTE + ONE_HOUR_MS + 1)?.cause).toBe("idle-expiry");
  });

  it("keeps the longest advertised tier when no write reports a tier split", () => {
    const ledger = ledgerWithMetadata(tiers);
    ledger.reset("s1");
    ledger.observe({ usage: usage(1_000, 0, 80_000) }, 0);
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, 6 * MINUTE)?.cause).toBe("foreign");
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, ONE_HOUR_MS + 6 * MINUTE + 1)?.cause).toBe("idle-expiry");
  });
});

describe("host prompt-cache ledger", () => {
  it("does not call a six-minute miss expiry on a thirty-minute model", () => {
    const ledger = ledgerWithMetadata({ short: 1_800, long: 1_800 });
    ledger.observe({ usage: usage(0, 0, 90_000) }, 0);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 6 * MINUTE)?.cause).toBe("foreign");
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 37 * MINUTE)?.cause).toBe("idle-expiry");
    expect(formatCacheLedgerSummary(ledger.summary()).join("\n")).toContain("possible idle-expiry");
  });

  it("keeps causes unknown without lifetime metadata even after a long gap", () => {
    const ledger = ledgerWithMetadata({});
    ledger.observe({ usage: usage(0, 0, 90_000) }, 0);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 48 * ONE_HOUR_MS)?.cause).toBe("foreign");
    expect(formatCacheLedgerSummary(ledger.summary()).join("\n")).toContain("cause unknown");
  });

  it("starts a new route baseline without borrowing the old route's clock or TTL", () => {
    const ledger = ledgerWithMetadata();
    ledger.observe({ provider: "anthropic", usage: usage(0, 0, 90_000) }, 0);
    ledger.noteContextEdit("trim");
    expect(ledger.observe({ provider: "openai", usage: usage(0, 0, 90_000) }, 6 * MINUTE)?.rebuild).toBe(false);
    expect(ledger.summary().rebuilds.continuity.count).toBe(0);
  });
  it("never classifies the session's first request as a rebuild", () => {
    const ledger = ledgerWithMetadata();
    ledger.reset("s1");
    expect(ledger.observe({ usage: usage(0, 0, 200_000) }, 0)).toMatchObject({ rebuild: false, uncached: 200_000, prompt: 200_000 });
  });

  it("requires uncached >= max(REBUILD_MIN_TOKENS, half the prompt)", () => {
    const ledger = warm();
    // Just under the absolute floor although above half the prompt.
    expect(ledger.observe({ usage: usage(REBUILD_MIN_TOKENS - 1, 0) }, MINUTE)?.rebuild).toBe(false);
    expect(ledger.observe({ usage: usage(REBUILD_MIN_TOKENS, 0) }, 2 * MINUTE)?.rebuild).toBe(true);
    // Above the floor but below half the prompt: a large new tail, not a rebuild.
    expect(ledger.observe({ usage: usage(20_000, 40_001) }, 3 * MINUTE)?.rebuild).toBe(false);
    expect(ledger.observe({ usage: usage(10_000, 20_000, 10_000) }, 4 * MINUTE)).toMatchObject({ rebuild: true, uncached: 20_000, prompt: 40_000 });
  });

  it("attributes continuity before idle-expiry before foreign", () => {
    const ledger = warm();
    ledger.noteContextEdit("trim");
    // Idle gap and a Smart Compact edit: the edit wins, then is consumed.
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 10 * MINUTE)).toMatchObject({ cause: "continuity", editKind: "trim" });
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 10 * MINUTE + FIVE_MINUTES_MS + 1)?.cause).toBe("idle-expiry");
    const at = 10 * MINUTE + FIVE_MINUTES_MS + 1;
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, at + FIVE_MINUTES_MS)?.cause).toBe("foreign");
    // A non-rebuild request still consumes a pending edit.
    ledger.noteContextEdit("navigation");
    ledger.observe({ usage: usage(100, 90_000) }, at + FIVE_MINUTES_MS + MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, at + FIVE_MINUTES_MS + 2 * MINUTE)?.cause).toBe("foreign");
  });

  it("does not shorten an observed 1h prefix when a short tail is written", () => {
    const ledger = ledgerWithMetadata();
    ledger.reset("s1");
    ledger.observe({ usage: usage(100, 0, 80_000, { cacheWrite1h: 80_000 }) }, 0);
    // A pure cache read keeps the 1h retention of the prefix it read.
    ledger.observe({ usage: usage(100, 80_000) }, MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 80_000, { cacheWrite1h: 80_000 }) }, MINUTE + 30 * MINUTE)?.cause).toBe("foreign");
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, 31 * MINUTE + ONE_HOUR_MS + 1)?.cause).toBe("idle-expiry");
    // A later write without a 1h split cannot prove that the entire prefix is short-lived.
    expect(ledger.observe({ usage: usage(0, 0, 80_000) }, 31 * MINUTE + ONE_HOUR_MS + 1 + 6 * MINUTE)?.cause).toBe("foreign");
  });

  it("counts a cache_warm refresh as the previous keep-alive for one cache lifetime", () => {
    const ledger = warm();
    ledger.noteCacheWarm(4 * MINUTE);
    // 8 minutes after the last request, 4 after the refresh: the prefix was still cached.
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 8 * MINUTE)).toMatchObject({ cause: "foreign", gapMs: 8 * MINUTE });
    ledger.noteCacheWarm(9 * MINUTE);
    ledger.noteContextEdit("trim");
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 12 * MINUTE)?.cause).toBe("continuity");
    ledger.noteCacheWarm(30 * MINUTE);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 30 * MINUTE + FIVE_MINUTES_MS + 1)?.cause).toBe("idle-expiry");
  });

  it("dates the prefix again from a real response that follows a refresh", () => {
    const ledger = warm();
    ledger.noteCacheWarm(4 * MINUTE);
    ledger.observe({ usage: usage(0, 0, 90_000) }, 2 * MINUTE);
    // Five minutes past the response: the refresh two minutes newer must not keep it alive.
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 2 * MINUTE + FIVE_MINUTES_MS + 1)?.cause).toBe("idle-expiry");
  });

  it("warns exactly once, on the third foreign rebuild", () => {
    const ledger = warm();
    const warns = Array.from({ length: 5 }, (_, i) => ledger.observe({ usage: usage(0, 0, 90_000) }, (i + 1) * MINUTE)?.warn);
    expect(warns).toEqual([undefined, undefined, true, undefined, undefined]);
    ledger.reset("s2");
    ledger.observe({ usage: usage(0, 0, 90_000) }, 0);
    const again = Array.from({ length: 3 }, (_, i) => ledger.observe({ usage: usage(0, 0, 90_000) }, (i + 1) * MINUTE)?.warn);
    expect(again).toEqual([undefined, undefined, true]);
  });

  it("sums tokens, rebuilds by cause, per-kind attribution and priced cost", () => {
    const ledger = warm();
    const cost = (input: number, cacheWrite: number) => ({ input, output: 0.01, cacheRead: 0.001, cacheWrite, total: input + cacheWrite + 0.011 });
    ledger.noteContextEdit("compaction");
    ledger.observe({ usage: usage(2_000, 0, 30_000, { cost: cost(0.1, 0.2) }) }, MINUTE);
    ledger.observe({ usage: usage(500, 32_000, 0, { cost: cost(0.01, 0) }) }, 2 * MINUTE);
    ledger.observe({ usage: usage(0, 0, 40_000) }, 20 * MINUTE);
    const summary = ledger.summary();
    expect(summary).toMatchObject({
      sessionId: "s1", requests: 4, input: 3_500, cacheRead: 32_000, cacheWrite: 170_000,
      rebuilds: { continuity: { count: 1, uncached: 32_000 }, "idle-expiry": { count: 1, uncached: 40_000 }, foreign: { count: 0, uncached: 0 } },
      continuity: { trim: { count: 0, uncached: 0 }, navigation: { count: 0, uncached: 0 }, compaction: { count: 1, uncached: 32_000 } },
    });
    expect(summary.cost.requests).toBe(2);
    expect(summary.cost.total).toBeCloseTo(0.332, 10);
    expect(summary.cost.rebuildUncached).toBeCloseTo(0.3, 10);
    expect(formatCacheLedgerSummary(summary)).toEqual([
      "Host prompt cache: 4 requests · 16% of prompt tokens read from cache · 2 estimated rebuilds",
      "Rebuild estimates: 1 after Smart Compact edits (compaction 1): 32k uncached · 1 possible idle-expiry: 40k uncached",
      "Cost (Pi model pricing): $0.3320 total · $0.3000 uncached input+cache writes on rebuilds",
    ]);
  });

  it("skips messages without measured usage and never lets them move the baseline", () => {
    const ledger = warm();
    expect(ledger.observe({}, MINUTE)).toBeNull();
    expect(ledger.observe({ usage: { cacheRead: 5 } }, MINUTE)).toBeNull();
    expect(ledger.observe({ usage: usage(0, 0) }, 30 * MINUTE)).toBeNull();
    expect(ledger.summary().requests).toBe(1);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 2 * MINUTE)?.cause).toBe("foreign");
  });

  it("reset forgets totals, the baseline and pending edits", () => {
    const ledger = warm();
    ledger.observe({ usage: usage(0, 0, 90_000) }, MINUTE);
    ledger.noteContextEdit("trim");
    ledger.reset("s2");
    expect(ledger.summary()).toMatchObject({ sessionId: "s2", requests: 0, rebuilds: { foreign: { count: 0 } } });
    expect(formatCacheLedgerSummary(ledger.summary())).toEqual([]);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 2 * MINUTE)?.rebuild).toBe(false);
    expect(ledger.observe({ usage: usage(0, 0, 90_000) }, 3 * MINUTE)?.cause).toBe("foreign");
  });
});
