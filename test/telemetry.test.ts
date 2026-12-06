import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  buildPreparationStats, buildPrivacySafeTelemetry, buildQualityProvenanceStats,
  classifyTelemetryFailure, formatPrivacySafeTelemetry,
} from "../src/domain/telemetry.ts";
import type { CompactMetricsEntry } from "../packages/shared/src/types.ts";
import { ModelCapacityError } from "../src/domain/error-classes.ts";

function metric(
  patch: Partial<CompactMetricsEntry> = {},
): CompactMetricsEntry {
  return {
    ts: new Date().toISOString(), runId: "run-" + randomUUID(), sessionId: "private-session", metricsSchemaVersion: 2,
    version: "8.0.0",
    totalCalls: 1, totalInput: 2_000, totalOutput: 500, totalCacheHit: 0,
    avgLatency: 1_000, cacheHitRate: 0, status: "success",
    verificationScore: 95, method: "eesv", provider: "p", model: "p/m",
    ...patch,
  };
}

describe("privacy-safe telemetry", () => {
  it("classifies failures without persisting error text", () => {
    expect(classifyTelemetryFailure(Object.assign(new Error("Too many requests"), { status: 429 }))).toBe("rate-limit");
    expect(classifyTelemetryFailure(new Error("API key is invalid"))).toBe("authentication");
    expect(classifyTelemetryFailure(Object.assign(new Error("aborted"), { name: "AbortError" }), true)).toBe("timeout");
    expect(classifyTelemetryFailure(new Error("LLM call budget exhausted"))).toBe("budget");
    expect(classifyTelemetryFailure(new ModelCapacityError("batch", "request exceeds the selected model window"))).toBe("budget");
    expect(classifyTelemetryFailure(new Error("maximum output length limit"))).toBe("output-limit");
    expect(
      classifyTelemetryFailure(
        Object.assign(
          new Error("Malformed batch summary response: non-terminal stop reason length"),
          { name: "BatchSummaryFormatError" },
        ),
      ),
    ).toBe("output-limit");
    expect(classifyTelemetryFailure(new Error("native compaction write failed"))).toBe("persistence");
    expect(classifyTelemetryFailure(new Error("provider stream failed"))).toBe("provider");
    expect(classifyTelemetryFailure(Object.assign(new Error("Verification gate rejected summary"), { name: "VerificationGateError" }))).toBe("verification");
    expect(classifyTelemetryFailure(Object.assign(new Error("estimate miss"), { name: "YieldGateError" }))).toBe("yield");
    expect(classifyTelemetryFailure(new Error("unexpected invariant"))).toBe("internal");
  });

  it("bounds cyclic causes and distinguishes output watchdogs from timeouts", () => {
    const first = new Error("provider request failed");
    const second = Object.assign(new Error("unauthorized"), { status: 401, cause: first });
    first.cause = second;
    expect(classifyTelemetryFailure(first)).toBe("authentication");
    expect(classifyTelemetryFailure(new Error("Codex visible-output watchdog stopped generation"))).toBe("output-limit");
    expect(classifyTelemetryFailure(new Error("Codex visible-output watchdog stopped generation"), true)).toBe("timeout");
  });

  it("aggregates preparation policy outcomes content-free and counts discarded cost once", () => {
    const entries = [
      metric({ preparation: "background", preparationReadyMs: 8_000, preparationWaitMs: 2_000 }),
      metric({ preparation: "background", preparationReadyMs: 12_000, preparationWaitMs: 6_000 }),
      metric({
        preparation: "background", status: "discarded", preparationDiscardReason: "ttl",
        totalInput: 900, totalCacheHit: 100, totalCacheWrite: 50, totalOutput: 200,
      }),
      metric({
        preparation: "background", status: "discarded", preparationDiscardReason: "branch",
        totalInput: 400, totalCacheHit: 0, totalOutput: 100,
      }),
      metric({ preparation: "background", status: "timeout", failureKind: "timeout" }),
      metric(),
    ];
    const prep = buildPreparationStats(entries);
    expect(prep.preparedRuns).toBe(5);
    expect(prep.usedRuns).toBe(2);
    expect(prep.discardedRuns).toBe(2);
    expect(prep.otherOutcomes).toBe(1);
    expect(prep.discardReasons).toEqual({ ttl: 1, branch: 1 });
    expect(prep.reuseRate).toBe(0.5);
    expect(prep.medianReadyMs).toBe(10_000);
    expect(prep.medianWaitMs).toBe(4_000);
    expect(prep.discardedCost).toEqual({
      calls: 2, inputTokens: 1_300, cacheReadTokens: 100, cacheWriteTokens: 50, outputTokens: 300,
    });
  });

  it("surfaces existing verification-provenance fields in aggregates", () => {
    const provenance = buildQualityProvenanceStats([
      metric({ verificationScore: 95, initialVerificationScore: 80, deterministicPatchCount: 2, llmPatched: true }),
      metric({ verificationScore: 90, initialVerificationScore: 90, qualityFloorUsed: true }),
    ]);
    expect(provenance.measuredRuns).toBe(2);
    expect(provenance.avgInitialQuality).toBe(85);
    expect(provenance.avgRepairGain).toBe(7.5);
    expect(provenance.deterministicPatchRuns).toBe(1);
    expect(provenance.llmPatchRuns).toBe(1);
    expect(provenance.qualityFloorRuns).toBe(1);
  });

  it("does not split groups for old rows that carry a release channel", () => {
    const oldCanary = { ...metric(), releaseChannel: "canary" };
    const oldStable = { ...metric(), releaseChannel: "stable" };
    const report = buildPrivacySafeTelemetry([oldCanary, oldStable, metric()]);
    expect(report.aggregates).toHaveLength(1);
    expect(report.aggregates[0].runs).toBe(3);
    expect(formatPrivacySafeTelemetry(report)).not.toContain("Channel");
  });

  it("exports aggregates without session, project, prompt, path, or error text", () => {
    const report = buildPrivacySafeTelemetry([
      metric({ failureKind: "authentication", status: "error" }),
      metric({ estimatedAfterTokens: 600, estimatedSavedTokens: 400, relaxedSoftBoundaries: ["anchor"] }),
    ]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("private-session");
    expect(serialized).not.toContain("run-");
    expect(serialized).not.toContain("projectId");
    expect(serialized).not.toContain("estimatedAfterTokens");
    expect(serialized).not.toContain("relaxedSoftBoundaries");
    expect(report.aggregates[0].model).toBe("m");
    expect(report.failures.authentication).toBe(1);
    expect(report.privacy).toContain("aggregate-only");
    expect(formatPrivacySafeTelemetry(report)).toContain("# Smart Compact Telemetry");
  });
});
