import { describe, expect, it } from "bun:test";
import { aggregateProviderRoutes, providerStage } from "../src/domain/provider-evaluation.ts";
import type { LLMCallMetric } from "../../shared/src/types.ts";

describe("provider evaluation", () => {
  it("maps call phases to stage routes and aggregates calls", () => {
    expect(providerStage("batch")).toBe("map");
    expect(providerStage("assemble")).toBe("reduce");
    const metrics: LLMCallMetric[] = [
      {
        phase: "batch",
        provider: "p",
        model: "m",
        inputTokens: 10,
        outputTokens: 2,
        cacheHitTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 100,
        success: true,
      },
      {
        phase: "batch",
        provider: "p",
        model: "m",
        inputTokens: 20,
        outputTokens: 3,
        cacheHitTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 300,
        success: false,
      },
      {
        phase: "assemble",
        provider: "q",
        model: "v",
        inputTokens: 5,
        outputTokens: 1,
        cacheHitTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 50,
        success: true,
      },
    ];
    expect(aggregateProviderRoutes(metrics)).toEqual([
      {
        stage: "map",
        provider: "p",
        model: "m",
        calls: 2,
        successes: 1,
        avgLatencyMs: 200,
        inputTokens: 30,
        outputTokens: 5,
      },
      {
        stage: "reduce",
        provider: "q",
        model: "v",
        calls: 1,
        successes: 1,
        avgLatencyMs: 50,
        inputTokens: 5,
        outputTokens: 1,
      },
    ]);
  });
});
