import { describe, expect, it } from "bun:test";
import {
  parseSmartCompactCommand,
  parseSmartCompactTool,
} from "../src/app/smart-compact-input.ts";

// Spot 5: the dry-run token sets the flag (mutation flips it to false).
// Spot 6: the tool rejects the legacy light mode with that exact error
// (mutation makes the tool accept it).
const modelToken = (token: string) => token === "openai/gpt-5";

describe("command input dry-run parsing", () => {
  it("sets dryRun for the dry-run token", () => {
    const result = parseSmartCompactCommand("openai/gpt-5 dry-run", modelToken);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.dryRun).toBe(true);
  });

  it("accepts the legacy light mode as thoroughly and maps it for the command", () => {
    const result = parseSmartCompactCommand("openai/gpt-5 light", modelToken);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.mode).toBe("thorough");
  });
});

describe("tool input legacy light mode check", () => {
  it("rejects the legacy light mode", () => {
    const result = parseSmartCompactTool({ mode: "light" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("mode must be auto, fast, balanced, or thorough");
  });

  it("accepts the current four modes", () => {
    for (const mode of ["auto", "fast", "balanced", "thorough"]) {
      const result = parseSmartCompactTool({ mode });
      expect(result.ok).toBe(true);
    }
  });
});
