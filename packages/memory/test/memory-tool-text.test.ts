import { describe, expect, it } from "bun:test";
import { registerMemoryTools } from "../src/app/register-memory-tools.ts";

function registered(): Map<string, any> {
  const tools = new Map<string, any>();
  const pi = { registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {}, events: { on: () => () => {}, emit: () => {} } };
  registerMemoryTools(pi as never);
  return tools;
}

describe("memory tool definitions", () => {
  it("smart_recall offers no session scope, which no backend supports", () => {
    expect(Object.keys(registered().get("smart_recall").parameters.properties)).not.toContain("scope");
  });

  it("smart_save_memory text does not depend on requireApproval", () => {
    const description: string = registered().get("smart_save_memory").description;
    expect(description).toContain("never ask the user to approve in your reply");
    expect(description).not.toContain("requireApproval");
  });
});
