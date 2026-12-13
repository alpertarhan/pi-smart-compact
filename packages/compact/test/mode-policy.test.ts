import { describe, expect, it } from "bun:test";
import { modeFromLegacyProfile, MODE_POLICIES, resolveMode, resolveCallBudget, resolveOutputBudget, effectiveBudget } from "../src/app/mode-policy.ts";
import { REASONING_OUTPUT_HEADROOM_TOKENS } from "../../shared/src/constants.ts";

describe("compaction mode policy", () => {
  it("adds thinking headroom per allowed call to the run output budget only for reasoning models", () => {
    const plain = { reasoning: false }, thinking = { reasoning: true };
    expect(resolveOutputBudget("fast", 3, [plain, plain])).toBe(MODE_POLICIES.fast.maxOutputTokens);
    expect(resolveOutputBudget("fast", 3, [thinking, plain])).toBe(MODE_POLICIES.fast.maxOutputTokens + 3 * REASONING_OUTPUT_HEADROOM_TOKENS);
    expect(resolveOutputBudget("thorough", 4, [thinking])).toBe(MODE_POLICIES.thorough.maxOutputTokens + 4 * REASONING_OUTPUT_HEADROOM_TOKENS);
    // A plain summary model with a reasoning map model still needs headroom for its calls.
    expect(resolveOutputBudget("thorough", 4, [plain, thinking])).toBe(MODE_POLICIES.thorough.maxOutputTokens + 4 * REASONING_OUTPUT_HEADROOM_TOKENS);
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
  it("picks the auto mode from context pressure alone", () => {
    expect(resolveMode("auto", 90)).toBe("fast");
    expect(resolveMode("auto", 65)).toBe("fast");
    expect(resolveMode("auto", 75)).toBe("balanced");
    expect(resolveMode("auto", 70)).toBe("balanced");
    expect(resolveMode("auto", 85)).toBe("fast");
  });

  it("exposes three stable modes and maps legacy aggressive behavior to Fast", () => {
    for (const mode of ["fast", "balanced", "thorough"] as const) {
      expect(resolveMode(mode, 99)).toBe(mode);
      expect(modeFromLegacyProfile(MODE_POLICIES[mode].profile)).toBe(mode);
    }
    expect(resolveMode("aggressive", 99)).toBe("fast");
    expect(modeFromLegacyProfile()).toBe("balanced");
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

});
