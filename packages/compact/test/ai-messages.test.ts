import { describe, it, expect } from "bun:test";
import {
  contextMessageEntries,
} from "../src/infra/ai-messages.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { makeCompactionEntry } from "./fixtures.ts";
import { computeToolCharPercentage } from "../src/utils/helpers.ts";
import { boundText } from "../../shared/src/utils/text.ts";

describe("boundText", () => {
  it("shortens over-long prose head+tail instead of rejecting it", () => {
    const text = "head-".repeat(100) + "MIDDLE" + "-tail".repeat(100);
    const bound = boundText(text, 200);
    expect(bound.length).toBeLessThanOrEqual(200);
    expect(bound).toContain("characters omitted");
    expect(bound.startsWith("head-")).toBe(true);
    expect(bound.endsWith("-tail")).toBe(true);
    expect(boundText("short", 200)).toBe("short");
  });
});

describe("host-visible context projection", () => {
  it("applies replacements and omissions without changing source IDs", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const branch = [
      { type: "message", id: "replace", parentId: null, timestamp: at, message: { role: "user", content: "OBSOLETE_REPLACED", timestamp: 0 } },
      { type: "message", id: "omit", parentId: "replace", timestamp: at, message: { role: "user", content: "OBSOLETE_OMITTED", timestamp: 0 } },
      { type: "context_edit", id: "edit", parentId: "omit", timestamp: at, targetId: "replace", replacement: { content: "Current facts" } },
      { type: "context_edit", id: "delete", parentId: "edit", timestamp: at, targetId: "omit", replacement: null },
    ] as const satisfies readonly SessionEntry[];
    const projected = contextMessageEntries(branch);
    expect(projected.map(entry => entry.id)).toEqual(["replace"]);
    expect(projected[0].message).toMatchObject({ content: "Current facts" });
    expect(JSON.stringify(projected)).not.toContain("OBSOLETE");
    expect(branch[0].message?.content).toBe("OBSOLETE_REPLACED");
  });

  it("preserves prior compaction and anchor IDs while excluding private and context-disabled entries", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const branch: SessionEntry[] = [
      makeCompactionEntry("compaction", { summary: "Previous facts", tokensBefore: 100 }),
      { type: "message", id: "hidden", parentId: "compaction", timestamp: at, message: { role: "bashExecution", command: "hidden", output: "PRIVATE_SENTINEL", exitCode: 0, cancelled: false, truncated: false, timestamp: 0, excludeFromContext: true } },
      { type: "message", id: "anchor", parentId: "hidden", timestamp: at, message: { role: "toolResult", toolName: "context", toolCallId: "anchor-1", content: [{ type: "text", text: "Decision checkpoint" }], details: { anchor: "checkpoint" }, isError: false, timestamp: 0 } },
      { type: "message", id: "tool", parentId: "anchor", timestamp: at, message: { role: "toolResult", toolName: "read", toolCallId: "call-1", content: [{ type: "text", text: "x".repeat(200) }], isError: false, timestamp: 0 } },
      { type: "custom", id: "private", parentId: "tool", timestamp: at, customType: "state", data: "PRIVATE_SENTINEL" },
    ];
    const msgs = contextMessageEntries(branch);
    expect(msgs.map(entry => entry.id)).toEqual(["compaction", "anchor", "tool"]);
    expect(JSON.stringify(msgs)).not.toContain("PRIVATE_SENTINEL");
    expect(JSON.stringify(msgs)).toContain("Previous facts");
    expect(computeToolCharPercentage(msgs)).toBeGreaterThan(0);
    expect(computeToolCharPercentage(msgs)).toBeLessThan(computeToolCharPercentage(branch));
  });
});
