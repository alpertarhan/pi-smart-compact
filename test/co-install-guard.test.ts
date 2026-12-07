import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import smartCompactExtension from "../src/index.ts";
import { guardCoInstall } from "../src/co-install-guard.ts";

const OUR_TOOLS = ["smart_recall", "smart_save_memory", "smart_tools", "smart_navigation", "smart_context", "smart_compact"];

/** A pi whose every method is a recording no-op; the inspection reads answer from the given hosts. */
function fakePi(host: { tools?: () => string[]; commands?: () => string[] } = {}) {
  const tools: string[] = [];
  const commands: string[] = [];
  const noop: any = new Proxy(function () {}, { get: (_t, key) => (key === "then" ? undefined : noop), apply: () => undefined });
  const pi = new Proxy({}, {
    get(_t, key) {
      if (key === "registerTool") return (tool: { name: string }) => { tools.push(tool.name); };
      if (key === "registerCommand") return (name: string) => { commands.push(name); };
      if (key === "getActiveTools") return () => (host.tools ? host.tools() : []);
      if (key === "getCommands") return () => (host.commands ? host.commands() : []).map(name => ({ name }));
      return noop;
    },
  }) as unknown as ExtensionAPI;
  return { pi, tools, commands };
}

describe("co-install guard", () => {
  it("skips the smart_* tools and the command another package already registered", () => {
    const { pi, tools, commands } = fakePi({
      tools: () => ["smart_recall", "smart_navigation", "smart_compact"],
      commands: () => ["smart-compact"],
    });
    smartCompactExtension(pi);
    expect(tools.sort()).toEqual(["smart_context", "smart_save_memory", "smart_tools"]);
    expect(commands).toEqual([]);
  });

  it("registers everything on a single install", () => {
    const { pi, tools, commands } = fakePi();
    smartCompactExtension(pi);
    expect(tools.sort()).toEqual([...OUR_TOOLS].sort());
    expect(commands).toEqual(["smart-compact"]);
  });

  it("registers everything while the host cannot answer yet (Pi throws until its runtime is bound)", () => {
    const unbound = () => { throw new Error("Extension runtime not initialized."); };
    const { pi, tools, commands } = fakePi({ tools: unbound, commands: unbound });
    smartCompactExtension(pi);
    expect(tools.sort()).toEqual([...OUR_TOOLS].sort());
    expect(commands).toEqual(["smart-compact"]);
  });

  it("stops filtering once the factory has returned, so later registrations pass through", () => {
    const { pi, tools } = fakePi({ tools: () => ["late_tool"] });
    let later: ExtensionAPI | undefined;
    guardCoInstall(pi, guarded => { later = guarded; guarded.registerTool({ name: "late_tool" } as never); });
    expect(tools).toEqual([]);
    later!.registerTool({ name: "late_tool" } as never);
    expect(tools).toEqual(["late_tool"]);
  });
});
