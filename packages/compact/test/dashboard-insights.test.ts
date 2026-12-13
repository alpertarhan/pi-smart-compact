import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  buildDashboardInsights, calculateDashboardDataConfidence,
} from "../src/ui/dashboard-insights.ts";
import type { CompactMetricsEntry } from "../../shared/src/types.ts";

function run(patch: Partial<CompactMetricsEntry> = {}): CompactMetricsEntry {
  return {
    ts: new Date().toISOString(), runId: "run-" + randomUUID(), sessionId: "s", metricsSchemaVersion: 2,
    version: "8.0.0", status: "success", engine: "block/1", engineRung: 1,
    provider: "openai", model: "openai/gpt", method: "eesv", mode: "balanced",
    durationMs: 1_000, avgLatency: 500, totalCalls: 1,
    totalInput: 2_000, totalOutput: 500, totalCacheHit: 0, cacheHitRate: 0,
    providerRoutes: [{
      stage: "reduce", provider: "openai", model: "gpt", calls: 1,
      successes: 1, avgLatencyMs: 500, inputTokens: 2_000, outputTokens: 500,
    }],
    ...patch,
  };
}

describe("dashboard trust insights", () => {
  it("meets the >=85 Data Confidence target with complete recent schema-v2 evidence", () => {
    const confidence = calculateDashboardDataConfidence(Array.from({ length: 20 }, () => run()));
    expect(confidence.score).toBe(100);
    expect(confidence.targetMet).toBe(true);
    expect(confidence.label).toBe("high");
  });

  it("cannot reach the release target without evidence of a reducer outcome", () => {
    const entries = Array.from({ length: 20 }, () => run({ engineRung: undefined }));
    expect(calculateDashboardDataConfidence(entries)).toMatchObject({ score: 80, targetMet: false });
    entries[0] = run({ engineRung: 3 });
    expect(calculateDashboardDataConfidence(entries).score).toBe(81);
  });

  it("does not meet the trust target with a half-legacy window", () => {
    const entries = [
      ...Array.from({ length: 20 }, () => run({ metricsSchemaVersion: undefined })),
      ...Array.from({ length: 20 }, () => run()),
    ];
    const confidence = calculateDashboardDataConfidence(entries);
    expect(confidence.targetMet).toBe(false);
    expect(confidence.score).toBeLessThan(85);
  });

  it("reports why legacy or stale evidence is not trustworthy", () => {
    const old = run({
      ts: "2020-01-01T00:00:00.000Z", metricsSchemaVersion: undefined,
      providerRoutes: undefined,
    });
    const confidence = calculateDashboardDataConfidence(Array.from({ length: 20 }, () => ({ ...old })));
    expect(confidence.targetMet).toBe(false);
    expect(confidence.schemaScore).toBe(0);
    expect(confidence.freshnessScore).toBe(0);
    expect(confidence.guidance.join(" ")).toContain("Collect more schema-v2 telemetry");
  });

  it("groups provider routes by map and reduce stage", () => {
    const route = { provider: "openai", model: "gpt", calls: 1, successes: 1, avgLatencyMs: 10, inputTokens: 10, outputTokens: 1 };
    const insights = buildDashboardInsights([run({ providerRoutes: [{ stage: "map", ...route }, { stage: "reduce", ...route }] })]);
    expect(insights.providers.map(item => item.stage)).toEqual(["map", "reduce"]);
  });

  it("builds provider and failure drilldowns", () => {
    const entries = [
      ...Array.from({ length: 20 }, () => run()),
      run({ status: "error", failureKind: "provider" }),
      run({ status: "error", failureKind: "yield" }),
    ];
    const insights = buildDashboardInsights(entries);
    expect(insights.providers[0]).toMatchObject({
      stage: "reduce", provider: "openai", model: "gpt", reliability: 1,
    });
    expect(insights.failures.provider).toBe(1);
    expect(insights.failures.yield).toBe(1);
  });
});
