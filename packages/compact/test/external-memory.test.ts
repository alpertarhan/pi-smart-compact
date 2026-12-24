import { describe, expect, it } from "bun:test";
import { externalMemoryNote, memoryToolsLine } from "../src/app/external-memory.ts";

describe("external memory coexistence", () => {
  it("stays quiet unless AgentMemory search is active", () => {
    expect(externalMemoryNote([])).toBe("");
    expect(externalMemoryNote(["smart_recall"])).toBe("");
    expect(memoryToolsLine(["memory_search"])).toBeUndefined();
    expect(memoryToolsLine(["smart_recall"])).toBeUndefined();
  });

  it("warns the model when their search tool is active, and names both tools only when both are", () => {
    expect(externalMemoryNote(["memory_search"])).toContain("Do not copy those notes");
    expect(memoryToolsLine(["memory_search", "smart_recall"])).toContain("does not call memory_search");
  });
});
