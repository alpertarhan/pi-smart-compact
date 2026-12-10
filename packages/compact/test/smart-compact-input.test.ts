import { describe, expect, it } from "bun:test";
import {
  MENU,
  USAGE,
  parseSmartCompactCommand,
  parseSmartCompactTool,
} from "../src/app/smart-compact-input.ts";

const modelToken = (token: string) => token === "openai/gpt-5";

describe("smart compact input parsing", () => {
  it("keeps every menu line short enough for a notice", () => {
    for (const line of MENU.split("\n")) expect(line.length).toBeLessThanOrEqual(60);
  });

  it("lists the five verbs once for the usage and the menu, and none of the retired words", () => {
    const offered = USAGE.split("\n").filter((line) => line.startsWith("  ")).map((line) => line.trim());
    for (const word of ["metrics", "dashboard", "loops", "storage", "restore"]) {
      expect(offered.some((line) => line.startsWith(word))).toBe(false);
    }
    expect(offered).toContain("trim · context");
    expect(offered[1]).toMatch(/^status\s+.*\bstorage$/);
    expect(offered[2]).toMatch(/^undo\s+.*\brestore a backup$/);
    const verbLines = MENU.split("\n").slice(1);
    expect(verbLines).toHaveLength(5);
    expect(USAGE.split("\n").slice(1, 6)).toEqual(verbLines);
  });

  it("parses the settings action without turning it into a user note", () => {
    const result = parseSmartCompactCommand("settings", () => false);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.action).toBe("settings");
      expect(result.value.note).toBeUndefined();
    }
  });

  it("keeps mode-like words in a note that follows the double dash", () => {
    const result = parseSmartCompactCommand(
      "openai/gpt-5 balanced --max-calls=4 -- focus on fast startup in src/auth.ts",
      modelToken,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        modelArg: "openai/gpt-5",
        mode: "balanced",
        verbose: false,
        dryRun: false,
        action: undefined,
        focus: undefined,
        note: "focus on fast startup in src/auth.ts",
        maxLlmCalls: 4,
        maxLlmInputTokens: undefined,
        timeoutMs: undefined,
      },
    });
  });

  it("rejects out-of-range budgets with the exact messages", () => {
    for (const [input, error] of [
      ["--max-calls=0", "--max-calls must be an integer from 1 to 100"],
      ["--max-input-tokens=1.5", "--max-input-tokens must be an integer from 10000 to 1000000"],
      ["--max-latency=abc", "--max-latency must be 5000–600000 ms"],
    ]) {
      expect(parseSmartCompactCommand(input, () => false)).toEqual({ ok: false, error });
    }
  });

  it("preserves explicit notes after the double-dash boundary", () => {
    const result = parseSmartCompactCommand(
      "--  keep  balanced and fast in src/auth.ts",
      modelToken,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.mode).toBeUndefined();
      expect(result.value.note).toBe("keep  balanced and fast in src/auth.ts");
    }
  });

  it("does not reinterpret file paths as provider/model arguments", () => {
    const refused = parseSmartCompactCommand(
      "src/auth.ts must stay reversible",
      modelToken,
    );
    expect(refused).toEqual({
      ok: false,
      level: "warning",
      error: expect.stringContaining('Unknown: "src/auth.ts".'),
    });
    const result = parseSmartCompactCommand(
      "-- src/auth.ts must stay reversible",
      modelToken,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.modelArg).toBeUndefined();
      expect(result.value.note).toBe("src/auth.ts must stay reversible");
    }
  });

  it("parses dry-run and the legacy light command mode", () => {
    const dry = parseSmartCompactCommand("dry-run", () => false);
    expect(dry.ok && dry.value.dryRun).toBe(true);
    const light = parseSmartCompactCommand("light", () => false);
    expect(light.ok && light.value.mode).toBe("thorough");
  });

  it("caps the tool focus at 500 characters", () => {
    const result = parseSmartCompactTool({ focus: " " + "f".repeat(2_000) });
    expect(result.ok && result.value.focus).toBe("f".repeat(500));
    expect(result.ok && result.value.focusNote).toBe("Focus was cut to the first 500 characters.");
  });

  it("treats inherited object keys as ordinary words", () => {
    const command = parseSmartCompactCommand("constructor toString", () => false);
    expect(command.ok).toBe(false);
    const afterRun = parseSmartCompactCommand("run constructor", () => false);
    expect(afterRun.ok).toBe(false);
    expect(parseSmartCompactTool({ mode: "constructor" }).ok).toBe(false);
    expect(parseSmartCompactTool({ mode: "__proto__" }).ok).toBe(false);
  });

  it("rejects the legacy light mode from the tool", () => {
    expect(parseSmartCompactTool({ mode: "light" }).ok).toBe(false);
  });

  it("keeps the dropped dashboard flag on the read-only report", () => {
    const result = parseSmartCompactTool({ dashboard: true });
    expect(result.ok && result.value.action).toBe("metrics");
  });

  it("rejects an invalid tool mode and ignores keys the tool schema dropped", () => {
    expect(parseSmartCompactTool({ mode: "turbo" })).toEqual({
      ok: false,
      error: "mode must be auto, fast, balanced, or thorough",
    });
    // Budgets and the profile alias are command-only now; the configured ceilings govern agent runs.
    const legacy = parseSmartCompactTool({ max_calls: 101, profile: "light" });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.value.mode).toBeUndefined();
      expect(legacy.value).not.toHaveProperty("maxLlmCalls");
    }
  });
});
