import { describe, it, expect } from "bun:test";
import {
  selectCompactionTier,
  computeToolCharPercentage,
} from "../packages/compact/src/utils/helpers.ts";
import { validateSmartCompactConfig } from "../packages/shared/src/utils/config.ts";
import {
  AUTO_TRIGGER_TIMEOUT_CAP_MS,
  DEFAULT_CONFIG,
  VERSION,
  MIN_TOKEN_THRESHOLD,
} from "../packages/shared/src/constants.ts";
import pkg from "../package.json";
import path from "node:path";
import { home } from "../packages/shared/src/infra/paths.ts";

describe("validateSmartCompactConfig", () => {
  it("deletes invalid profile", () => {
    const sc = { profile: "super" };
    validateSmartCompactConfig(sc);
    expect("profile" in sc).toBe(false);
  });

  it("drops a valid profile (loadConfig derives mode from it first)", () => {
    const sc = { profile: "light" };
    validateSmartCompactConfig(sc);
    expect("profile" in sc).toBe(false);
  });

  it("validates the three optimization modes and migrates legacy aggressive to Fast", () => {
    for (const mode of ["fast", "balanced", "thorough"]) {
      const valid: Record<string, unknown> = { mode };
      validateSmartCompactConfig(valid);
      expect(valid.mode).toBe(mode);
    }
    const legacy: Record<string, unknown> = { mode: "aggressive" };
    validateSmartCompactConfig(legacy);
    expect(legacy.mode).toBe("fast");
    const invalid: Record<string, unknown> = { mode: "turbo" };
    validateSmartCompactConfig(invalid);
    expect(invalid.mode).toBeUndefined();
  });

  it("validates per-phase thinking levels", () => {
    const sc: Record<string, unknown> = {
      summaryThinkingLevel: "max",
      segmentationThinkingLevel: "extreme",
    };
    validateSmartCompactConfig(sc);
    expect(sc.summaryThinkingLevel).toBe("max");
    expect(sc.segmentationThinkingLevel).toBeUndefined();
    expect(DEFAULT_CONFIG.summaryThinkingLevel).toBe("minimal");
    expect(DEFAULT_CONFIG.segmentationThinkingLevel).toBe("minimal");
  });

  it("validates roadmap security and policy flags", () => {
    const sc: Record<string, unknown> = {
      requireApproval: "yes",
      scrubSecrets: true,
      scrubPii: false,
      focusWeighting: true,
      zeroCallEnabled: true,
          adaptiveDamageFeedback: false,
      onlineDamageMonitor: true,
    };
    validateSmartCompactConfig(sc);
    expect(sc.requireApproval).toBeUndefined();
    expect(sc.scrubSecrets).toBe(true);
    expect(sc.zeroCallEnabled).toBe(true);
  });

  it("validates optional call and latency budgets", () => {
    const valid: Record<string, unknown> = {
      maxLlmCalls: 8,
      maxLlmInputTokens: 120_000,
      codexMaxCallMs: 25_000,
      maxLatencyMs: 20_000,
    };
    validateSmartCompactConfig(valid);
    expect(valid).toEqual({
      maxLlmCalls: 8,
      maxLlmInputTokens: 120_000,
      codexMaxCallMs: 25_000,
      maxLatencyMs: 20_000,
    });
    const invalid: Record<string, unknown> = {
      maxLlmCalls: -1,
      maxLlmInputTokens: -1,
      codexMaxCallMs: 1_000,
      maxLatencyMs: 1000,
    };
    validateSmartCompactConfig(invalid);
    expect(invalid.maxLlmCalls).toBeUndefined();
    expect(invalid.maxLlmInputTokens).toBeUndefined();
    expect(invalid.codexMaxCallMs).toBeUndefined();
    expect(invalid.maxLatencyMs).toBeUndefined();
  });

  it("accepts maxContextTokens as 0 (off) or 16384–2000000 and discards the rest", () => {
    for (const value of [0, 16_384, 200_000, 2_000_000]) {
      const sc: Record<string, unknown> = { maxContextTokens: value };
      validateSmartCompactConfig(sc);
      expect(sc.maxContextTokens).toBe(value);
    }
    for (const value of [16_383, 2_000_001, -1, 200_000.5, Number.NaN, "200000"]) {
      const sc: Record<string, unknown> = { maxContextTokens: value };
      validateSmartCompactConfig(sc);
      expect("maxContextTokens" in sc).toBe(false);
    }
  });

  it("accepts slow-model timeout values up to the raised ceilings (#61)", () => {
    const sc: Record<string, unknown> = {
      codexMaxCallMs: 1_800_000,
      maxLatencyMs: 7_200_000,
    };
    validateSmartCompactConfig(sc);
    expect(sc.codexMaxCallMs).toBe(1_800_000);
    expect(sc.maxLatencyMs).toBe(7_200_000);

    const over: Record<string, unknown> = {
      codexMaxCallMs: 3_600_001,
      maxLatencyMs: 7_200_001,
    };
    validateSmartCompactConfig(over);
    expect(over.codexMaxCallMs).toBeUndefined();
    expect(over.maxLatencyMs).toBeUndefined();
  });

  it("validates pendingTtlMs and defaults to five minutes", () => {
    const sc: Record<string, unknown> = { pendingTtlMs: 60_000 };
    validateSmartCompactConfig(sc);
    expect(sc.pendingTtlMs).toBe(60_000);

    const bad: Record<string, unknown> = { pendingTtlMs: 999 };
    validateSmartCompactConfig(bad);
    expect(bad.pendingTtlMs).toBeUndefined();

    expect(DEFAULT_CONFIG.pendingTtlMs).toBe(300000);
  });

  it("discards a relative backupDir and expands ~/ to the home directory", () => {
    for (const relative of ["bk", "./bk", "../bk", "~", "~other/bk"]) {
      const sc: Record<string, unknown> = { backupDir: relative };
      validateSmartCompactConfig(sc);
      expect("backupDir" in sc).toBe(false);
    }
    const kept: Record<string, unknown> = { backupDir: "/var/backups/psc" };
    validateSmartCompactConfig(kept);
    expect(kept.backupDir).toBe("/var/backups/psc");
    const tilde: Record<string, unknown> = { backupDir: "~/bk" };
    validateSmartCompactConfig(tilde);
    expect(tilde.backupDir).toBe(path.join(home(), "bk"));
  });

  it("ships roadmap features with explicit safety defaults", () => {
    expect(DEFAULT_CONFIG.requireApproval).toBe(true);
    expect(DEFAULT_CONFIG.scrubSecrets).toBe(true);
    expect(DEFAULT_CONFIG.scrubPii).toBe(false);
    expect(DEFAULT_CONFIG.zeroCallEnabled).toBe(true);
    expect(DEFAULT_CONFIG.adaptiveDamageFeedback).toBe(false);
    expect(DEFAULT_CONFIG.mode).toBe("auto");
    expect(DEFAULT_CONFIG.maxLlmCalls).toBe(8);
    expect(DEFAULT_CONFIG.maxLlmInputTokens).toBe(0);
    expect(DEFAULT_CONFIG.codexMaxCallMs).toBe(0);
    expect(DEFAULT_CONFIG.summaryThinkingLevel).toBe("minimal");
    expect(DEFAULT_CONFIG.segmentationThinkingLevel).toBe("minimal");
    expect(DEFAULT_CONFIG.maxLatencyMs).toBe(0);
  });
});

describe("computeToolCharPercentage", () => {
  it("counts only text blocks and ignores tool-call text-like fields", () => {
    const branch = [
      {
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              text: "x".repeat(1000),
              name: "write",
              arguments: {},
            },
            { type: "text", text: "assistant" },
          ],
        },
      },
      {
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "tool" }],
        },
      },
    ];
    expect(computeToolCharPercentage(branch)).toBe(
      Math.round((4 / (9 + 4)) * 100),
    );
  });

  it("counts text blocks via .text and ignores a stray .content field", () => {
    // A text block carries its payload in `.text`; a sibling `.content` must
    // not be counted (guards against the removed dead branch).
    const branch = [
      {
        message: {
          role: "toolResult",
          content: [
            { type: "text", text: "abc", content: "XXXXXXXXXXXXXXXXXX" },
          ],
        },
      },
    ];
    // total = 3 (only .text "abc"), tool = 3 → 100%. If .content were
    // counted, total would include the Xs and the share would drop.
    expect(computeToolCharPercentage(branch)).toBe(100);
  });
});

describe("selectCompactionTier", () => {
  it("returns none if below MIN_TOKEN_THRESHOLD", () => {
    expect(selectCompactionTier(50, 4000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "none",
    );
  });

  it("returns none if contextPercent is below the configured threshold", () => {
    expect(selectCompactionTier(5, 10000, MIN_TOKEN_THRESHOLD, 60)).toBe(
      "none",
    );
    expect(selectCompactionTier(35, 10000, MIN_TOKEN_THRESHOLD, 60)).toBe(
      "none",
    );
    expect(selectCompactionTier(59, 10000, MIN_TOKEN_THRESHOLD, 60)).toBe(
      "none",
    );
  });

  it("uses 60 as the default minContextPercent", () => {
    expect(selectCompactionTier(50, 10000, MIN_TOKEN_THRESHOLD)).toBe("none");
    expect(selectCompactionTier(69, 10000, MIN_TOKEN_THRESHOLD)).toBe("light");
  });

  it("returns light below 80 percent once the minimum is met", () => {
    expect(selectCompactionTier(50, 10000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "light",
    );
    expect(selectCompactionTier(60, 10000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "light",
    );
    expect(selectCompactionTier(79, 10000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "light",
    );
  });

  it("returns full at 80 percent or above", () => {
    expect(selectCompactionTier(80, 10000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "full",
    );
    expect(selectCompactionTier(95, 10000, MIN_TOKEN_THRESHOLD, 30)).toBe(
      "full",
    );
  });

  it("respects custom minContextPercent", () => {
    expect(selectCompactionTier(15, 10000, MIN_TOKEN_THRESHOLD, 10)).toBe(
      "light",
    );
    expect(selectCompactionTier(15, 10000, MIN_TOKEN_THRESHOLD, 20)).toBe(
      "none",
    );
  });
});
