import { describe, expect, it } from "bun:test";
import { batchOutputLimit, deterministicExtractionConfidence, modeFromLegacyProfile, MODE_POLICIES, resolveMode, resolveCallBudget, resolveOutputBudget, effectiveBudget } from "../src/app/mode-policy.ts";
import { REASONING_OUTPUT_HEADROOM_TOKENS } from "../packages/shared/src/constants.ts";
import type { StructuredExtraction } from "../packages/shared/src/types.ts";

const extraction = (partial: Partial<StructuredExtraction> = {}): StructuredExtraction => ({
  modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [], constraints: [], topics: [], timeline: [],
  mainGoal: "goal", lastUserMessages: [], lastErrors: [], messageCount: 10, ...partial,
});

describe("compaction mode policy", () => {
  it("adds thinking headroom per allowed call to the run output budget only for reasoning models", () => {
    const plain = { reasoning: false }, thinking = { reasoning: true };
    expect(resolveOutputBudget("fast", 3, [plain, plain, plain])).toBe(MODE_POLICIES.fast.maxOutputTokens);
    expect(resolveOutputBudget("fast", 3, [thinking, plain, plain])).toBe(MODE_POLICIES.fast.maxOutputTokens + 3 * REASONING_OUTPUT_HEADROOM_TOKENS);
    expect(resolveOutputBudget("thorough", 4, [thinking])).toBe(MODE_POLICIES.thorough.maxOutputTokens + 4 * REASONING_OUTPUT_HEADROOM_TOKENS);
    // A plain summary model with a reasoning verification model still needs headroom for repair calls.
    expect(resolveOutputBudget("thorough", 4, [plain, plain, thinking])).toBe(MODE_POLICIES.thorough.maxOutputTokens + 4 * REASONING_OUTPUT_HEADROOM_TOKENS);
  });

  it("keeps preset defaults finite, automatic runs capped, and explicit manual overrides usable", () => {
    expect(resolveCallBudget(0, "fast", 0, true)).toBe(3);
    expect(resolveCallBudget(0, "balanced", 0, true)).toBe(4);
    expect(resolveCallBudget(0, "thorough", undefined, true)).toBe(4);
    expect(resolveCallBudget(2, "thorough", undefined, true)).toBe(2);
    expect(resolveCallBudget(0, "fast", 10)).toBe(10);
    expect(resolveCallBudget(0, "fast", 10, true)).toBe(4);
    expect(effectiveBudget(0, 100_000, 0)).toBe(100_000);
  });
  it("uses pressure first and deterministic risk second in auto mode", () => {
    expect(resolveMode("auto", 90, extraction())).toBe("fast");
    expect(resolveMode("auto", 65, extraction())).toBe("fast");
    expect(resolveMode("auto", 75, extraction({
      errors: Array.from({ length: 3 }, (_, index) => ({ index, tool: "bash", message: "failed", retryAttempted: false, resolved: false })),
      decisions: Array.from({ length: 6 }, (_, index) => ({ index, type: "explicit" as const, summary: "d" + index })),
    }))).toBe("thorough");
  });

  it("escalates auto mode when prior damage or continuity adds risk", () => {
    expect(resolveMode("auto", 65, extraction(), 12)).toBe("thorough");
  });

  it("scores deterministic extraction confidence conservatively", () => {
    expect(deterministicExtractionConfidence(extraction({
      modifiedFiles: [{ path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 1 }],
      lastUserMessages: ["finish the task"],
    }))).toBeGreaterThanOrEqual(0.85);
    expect(deterministicExtractionConfidence(extraction({
      modifiedFiles: [{ path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 1 }],
      lastUserMessages: ["finish"],
      messageCount: 500,
    }))).toBeLessThan(0.85);
    expect(deterministicExtractionConfidence(extraction({
      modifiedFiles: [{ path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 1 }],
      lastUserMessages: ["finish"],
      messageCount: 20,
    }), { conversationTokens: 180_000, toolPercent: 85 })).toBeLessThan(0.85);
    expect(deterministicExtractionConfidence(extraction({
      mainGoal: undefined,
      errors: Array.from({ length: 3 }, (_, index) => ({ index, tool: "bash", message: "failed", retryAttempted: false, resolved: false })),
    }))).toBeLessThan(0.5);
  });

  it("exposes three stable modes and maps legacy aggressive behavior to Fast", () => {
    for (const mode of ["fast", "balanced", "thorough"] as const) {
      expect(resolveMode(mode, 99, extraction())).toBe(mode);
    }
    expect(resolveMode("aggressive", 99, extraction())).toBe("fast");
    expect(modeFromLegacyProfile("aggressive")).toBe("fast");
    expect(Object.keys(MODE_POLICIES)).toEqual(["fast", "balanced", "thorough"]);
    expect(MODE_POLICIES.fast.profile).toBe("aggressive");
    expect(MODE_POLICIES.fast.targetContextPercent).toBeLessThan(MODE_POLICIES.balanced.targetContextPercent);
    expect(MODE_POLICIES.balanced.targetContextPercent).toBeLessThan(MODE_POLICIES.thorough.targetContextPercent);
  });

  it("gives every preset a finite token and call ceiling", () => {
    for (const policy of Object.values(MODE_POLICIES)) {
      expect(policy.maxLlmCalls).toBeGreaterThan(0);
      expect(policy.maxInputTokens).toBeGreaterThan(0);
      expect(policy.maxOutputTokens).toBeGreaterThan(0);
      expect(policy.targetContextPercent).toBeGreaterThan(0);
    }
  });

  it("bounds batch output by mode and provider", () => {
    expect(batchOutputLimit("fast", 20, 128_000)).toBe(2_400);
    expect(batchOutputLimit("balanced", 2, 128_000)).toBe(1_000);
    expect(batchOutputLimit("thorough", 20, 4_000)).toBe(4_000);
  });
});
