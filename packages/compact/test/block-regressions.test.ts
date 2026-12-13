import { describe, expect, it } from "bun:test";
import { markUnverified } from "../src/engine/render.ts";
import { renderForMap } from "../src/engine/scan-window.ts";
import { makeToolCallMessage, makeToolResultMessage } from "./fixtures.ts";

// Path shapes of long sessions and answered dialog questions: guarantees no other block suite states.

describe("unverified marker over long-session path shapes", () => {
  const known = new Set([
    "src/app/steps/window.ts",
    "services/Api.Gateway/Program.cs",
    "infra/k8s/base/deployment.yaml",
    "Dockerfile",
  ]);

  it("leaves modified, read, deleted and root-file paths of every shape unmarked", () => {
    for (const path of known) {
      const out = markUnverified("Continue in " + path + " next", known);
      expect(out.added).toBe(0);
      expect(out.line).not.toContain("(unverified)");
    }
  });

  it("marks a fabricated path beside a known one, once, and marks no known path", () => {
    const line = "Edit src/app/steps/window.ts and src/app/steps/fabricated.ts";
    const out = markUnverified(line, known);
    expect(out.added).toBe(1);
    expect(out.line).toBe("Edit src/app/steps/window.ts and src/app/steps/fabricated.ts (unverified)");
    expect(markUnverified(out.line, known).added).toBe(0);
  });

  it("does not let a longer name vouch for a known path", () => {
    expect(markUnverified("Open services/Api.Gateway/Program.cs.bak", known).added).toBe(1);
  });

  it("stays bounded on hostile input and still marks the unknown path", () => {
    const hostile = "a/".repeat(5_000) + "x.ts";
    const out = markUnverified("See " + hostile, known);
    expect(out.added).toBeGreaterThanOrEqual(1);
    expect(out.line.length).toBeLessThan(hostile.length + 200);
  });
});

describe("dialog results reach the map", () => {
  it("keeps each answered question of an ask_user result, with its answer", () => {
    const text = "User answered 2 of 3 questions:\n1. Storage? → Disk, RAM — both\n2. Format? → (skipped)\n3. Rollout? → Later";
    const call = renderForMap(makeToolCallMessage("ask", "ask_user", { questions: [{ question: "Storage?" }, { question: "Rollout?" }] }));
    const result = renderForMap(makeToolResultMessage("ask", "ask_user", text));
    expect(call + result).toContain("Storage?");
    expect(result).toContain("Disk, RAM");
    expect(result).toContain("Later");
  });
});
