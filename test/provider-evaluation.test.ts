import { describe, expect, it } from "bun:test";
import { aggregateProviderRoutes, providerStage } from "../src/domain/provider-evaluation.ts";
import type { LLMCallMetric } from "../packages/shared/src/types.ts";

describe("provider evaluation", () => {
  it("maps call phases to stage routes and aggregates calls", () => {
    expect(providerStage("explore-loop")).toBe("explore");
    expect(providerStage("batch")).toBe("synthesize");
    expect(providerStage("patch")).toBe("verify");
    const metrics: LLMCallMetric[] = [
      {
        phase: "explore",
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
        phase: "explore-loop",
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
        phase: "patch",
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
        stage: "explore",
        provider: "p",
        model: "m",
        calls: 2,
        successes: 1,
        avgLatencyMs: 200,
        inputTokens: 30,
        outputTokens: 5,
      },
      {
        stage: "verify",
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
