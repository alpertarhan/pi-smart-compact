import { beforeEach, describe, expect, it } from "bun:test";
import { buildSuccessMetrics } from "../src/app/steps/metrics.ts";
import {
  formatSummarySplit, summarySourceOf, summarySourceSplit,
} from "../src/domain/telemetry.ts";
import { createServices } from "../src/infra/services.ts";
import type { CompactMetricsEntry } from "../../shared/src/types.ts";
import { buildMetricsReport } from "../src/ui/metrics-report.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { showReceipt } from "../src/ui/receipts.ts";
import { appliedReceipt, notifySummaryFallback, resetSummaryFallbackNoticesForTests } from "../src/ui/overlays.ts";

function run(patch: Partial<CompactMetricsEntry>): CompactMetricsEntry {
  return {
    ts: new Date().toISOString(), runId: "run-" + Math.random(), sessionId: "s1", metricsSchemaVersion: 2,
    version: "1.0.0", totalCalls: 2, totalInput: 1_000, totalOutput: 100,
    totalCacheHit: 0, avgLatency: 100, cacheHitRate: 0, status: "success",
    provider: "p", model: "p/m", ...patch,
  };
}

function ui() {
  // A receipt is an entry; the level and the text are what the tests read.
  const calls: Array<[string, string]> = [];
  const pi = {
    appendEntry: (_customType: string, data: { level: string; text: string }) => { calls.push([data.level, data.text]); },
  } as unknown as Pick<ExtensionAPI, "appendEntry">;
  const ctx = {
    hasUI: true, ui: { notify: (message: string, type: string) => calls.push([type, message]) },
  } as unknown as ExtensionContext;
  return { pi, ctx, calls };
}

const fallbackDetails = {
  method: "heuristic", summarySource: "fallback", model: "minimax/M3",
  providerRoutes: { map: "minimax/M3", reduce: "minimax/M3" },
  generationFallbacks: ["1 synthesis batch budget fallback(s)", "assembly generation failed"],
  tokensBefore: 1_000, tokensSaved: 500,
} as any;

describe("summary source classification", () => {
  it("separates LLM summaries, committed fallbacks and zero-call plans", () => {
    expect(summarySourceOf({ method: "eesv" })).toBe("llm");
    expect(summarySourceOf({ method: "single-pass-cache" })).toBe("llm");
    expect(summarySourceOf({ method: "heuristic" })).toBe("fallback");
    expect(summarySourceOf({ method: "zero-call" })).toBe("zero-call");
    expect(summarySourceOf({ method: "heuristic-cache" })).toBe("zero-call");
    expect(summarySourceOf({ method: "native" })).toBeUndefined();
    expect(summarySourceOf({ method: "heuristic", summarySource: "llm" })).toBe("llm");
  });

  it("counts only applied runs and tracks the trailing fallback streak", () => {
    const split = summarySourceSplit([
      run({ method: "heuristic" }), run({ method: "eesv" }), run({ method: "heuristic", status: "dry-run" }),
      run({ method: "heuristic" }), run({ method: "zero-call" }), run({ method: "native" }), run({ method: "heuristic" }),
    ]);
    expect(split).toEqual({ llm: 1, fallback: 3, zeroCall: 1, consecutiveFallbacks: 2 });
    expect(formatSummarySplit(split)).toBe("LLM summaries 1/4 (3 deterministic fallback) · 1 zero-call by plan");
    expect(formatSummarySplit(summarySourceSplit([]))).toBeUndefined();
  });
});

describe("summary fallback in metrics and telemetry", () => {
  it("records an explicit source and fallback labels", () => {
    const rc = {
      runId: "run-fallback-metrics", services: createServices(), flags: { skipCompact: false, autoTriggered: true },
      phaseTimings: [], pipelineStart: Date.now(),
      summaryModel: { provider: "minimax", id: "M3" }, modelLabel: "minimax/M3", profile: "balanced", mode: "thorough",
      tier: "full", contextPercent: 80, toolPercent: 60, totalTokens: 1_000, tokensSaved: 500, chunkCount: 2,
      generationFallbacks: ["assembly generation failed"], details: { method: "heuristic" },
    } as any;
    expect(buildSuccessMetrics(rc, "success")).toMatchObject({
      method: "heuristic", summarySource: "fallback", generationFallbacks: ["assembly generation failed"],
    });
    expect(buildSuccessMetrics({ ...rc, details: { method: "zero-call" }, generationFallbacks: [] }, "success")).toMatchObject({
      summarySource: "zero-call", generationFallbacks: undefined,
    });
  });

  it("keeps the summary source the block engine states instead of deriving it from the method", () => {
    const rc = {
      runId: "run-block-metrics", services: createServices(), flags: { skipCompact: false, autoTriggered: true },
      phaseTimings: [], pipelineStart: Date.now(),
      summaryModel: { provider: "minimax", id: "M3" }, modelLabel: "minimax/M3", profile: "balanced", mode: "fast",
      tier: "full", contextPercent: 80, toolPercent: 60, totalTokens: 1_000, tokensSaved: 500, chunkCount: 1,
      generationFallbacks: ["notes only"],
      details: { engine: "block/1", method: "eesv", summarySource: "fallback" },
    } as any;
    const notesOnly = buildSuccessMetrics(rc, "success");
    expect(summarySourceOf(notesOnly)).toBe("fallback");
    expect(summarySourceSplit([notesOnly])).toMatchObject({ llm: 0, fallback: 1 });
    const fromModel = buildSuccessMetrics({ ...rc, generationFallbacks: [], details: { engine: "block/1", method: "eesv", summarySource: "llm" } }, "success");
    expect(summarySourceOf(fromModel)).toBe("llm");
  });

  it("shows the split in the metrics summary", () => {
    const entries = [
      ...Array.from({ length: 3 }, () => run({ method: "eesv" })),
      ...Array.from({ length: 3 }, () => run({ method: "heuristic" })),
    ];
    expect(buildMetricsReport(entries)).toContain("LLM summaries: 3/6 (3 deterministic fallback) across applied runs");
  });
});

describe("summary fallback notices", () => {
  beforeEach(() => resetSummaryFallbackNoticesForTests());

  it("notes an isolated fallback once per session and route with cause and route", () => {
    const { pi, ctx, calls } = ui();
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, []);
    notifySummaryFallback(pi, ctx, "s1", { ...fallbackDetails, summarySource: "llm" }, []); // ends the streak
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, [run({ method: "heuristic" }), run({ method: "eesv" })]);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("info");
    expect(calls[0][1]).toContain("cause: 1 synthesis batch budget fallback(s), assembly generation failed; summary model minimax/M3");
    expect(calls[0][1]).toContain("LLM summaries 0/1 (1 deterministic fallback) this session");
    notifySummaryFallback(pi, ctx, "s2", fallbackDetails, []);
    expect(calls).toHaveLength(2);
  });

  it("warns every time fallbacks repeat in the session", () => {
    const { pi, ctx, calls } = ui();
    const earlier = [run({ method: "eesv" }), run({ method: "heuristic" })];
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, earlier);
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, [...earlier, run({ method: "heuristic" })]);
    expect(calls.map(call => call[0])).toEqual(["warning", "warning"]);
    expect(calls[1][1]).toContain("3 summaries in a row fell back");
    expect(calls[1][1]).toContain("LLM summaries 1/4 (3 deterministic fallback) this session");
  });

  it("seeds a repeated warning from committed entries after reload even when metrics writes failed", () => {
    const { pi, ctx, calls } = ui();
    const current = { ...fallbackDetails, method: "eesv", engine: "block/1", runId: "summary-current",
      profile: "balanced", totalMessages: 2, readFiles: [], modifiedFiles: [], topics: [] };
    const entries = ["llm", "fallback", "zero-call", "fallback"].map((summarySource, i) => ({
      type: "compaction", fromHook: true, details: { ...current, summarySource, runId: i === 3 ? current.runId : "summary-" + i },
    }));
    Object.assign(ctx, { sessionManager: {
      getHeader: () => ({ id: "s1" }), getSessionFile: () => "test.jsonl",
      getEntryCount: () => entries.length, getEntries: () => entries,
    } });
    notifySummaryFallback(pi, ctx, "s1", current, []);
    expect(calls[0][0]).toBe("warning");
    expect(calls[0][1]).toContain("2 summaries in a row fell back");
    expect(calls[0][1]).toContain("LLM summaries 1/3 (2 deterministic fallback) · 1 zero-call by plan this session");
    expect(calls[0][1]).not.toContain("Recent records only");
  });

  it("keeps warning on repeated fallbacks when the metrics log misses earlier runs", () => {
    const { pi, ctx, calls } = ui();
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, []);
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, []); // the first run's metrics write failed
    notifySummaryFallback(pi, ctx, "s1", { ...fallbackDetails, summarySource: "llm" }, []);
    notifySummaryFallback(pi, ctx, "s1", fallbackDetails, []);
    expect(calls.map(call => call[0])).toEqual(["info", "warning"]);
    expect(calls[1][1]).toContain("2 summaries in a row fell back");
  });

  it("stays silent for LLM summaries and zero-call plans", () => {
    const { pi, ctx, calls } = ui();
    notifySummaryFallback(pi, ctx, "s1", { ...fallbackDetails, summarySource: "llm" }, [run({ method: "heuristic" })]);
    notifySummaryFallback(pi, ctx, "s1", { ...fallbackDetails, method: "heuristic", summarySource: "zero-call", generationFallbacks: [] }, []);
    expect(calls).toEqual([]);
  });

  it("labels a committed fallback in the applied notice", () => {
    const { pi, ctx, calls } = ui();
    showReceipt(pi, ctx, appliedReceipt(fallbackDetails));
    expect(calls[0][1]).toContain("deterministic fallback summary, not LLM (1 synthesis batch budget fallback(s), assembly generation failed)");
  });
});
