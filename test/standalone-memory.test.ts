import { describe, expect, it } from "bun:test";
import smartCompactExtension from "../src/index.ts";
import memoryExtension from "../packages/memory/src/extension.ts";
import { FORBIDDEN_MODULES, moduleList } from "../scripts/check-standalone.ts";
import { createEventBus, recordingHost } from "./helpers/registration-recorder.ts";

function load(...extensions: Array<(pi: any) => void>): string[][] {
  const bus = createEventBus();
  return extensions.map(extension => {
    const host = recordingHost(bus);
    extension(host.pi);
    return host.calls;
  });
}

const memoryExt = memoryExtension as (pi: any) => void;
const rootExt = smartCompactExtension as (pi: any) => void;

describe("pi-smart-memory standalone entry", () => {
  it("registers smart_recall and smart_save_memory and no command", () => {
    const [memory] = load(memoryExt);
    expect(memory).toContain("pi.registerTool(smart_recall)");
    expect(memory).toContain("pi.registerTool(smart_save_memory)");
    expect(memory.some(call => call.startsWith("pi.registerCommand"))).toBe(false);
    expect(memory.some(call => /registerTool\((?!smart_recall|smart_save_memory)/.test(call))).toBe(false);
  });

  it("is independent of the compact root in either load order", () => {
    const [memoryAlone] = load(memoryExt);
    const [rootAlone] = load(rootExt);
    const [memory, rootAfter] = load(memoryExt, rootExt);
    const [rootFirst, memoryAfter] = load(rootExt, memoryExt);
    expect([...memory].sort()).toEqual([...memoryAlone!].sort());
    expect([...rootAfter].sort()).toEqual([...rootAlone!].sort());
    expect([...rootFirst].sort()).toEqual([...rootAlone!].sort());
    expect([...memoryAfter].sort()).toEqual([...memoryAlone!].sort());
    expect(rootAfter.some(call => call.includes("smart_recall") || call.includes("smart_save_memory"))).toBe(false);
  });

  it("registers nothing when an earlier extension owns the memory surface", () => {
    const [first, second] = load(memoryExt, memoryExt);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual([]);
  });

  it("bundles no compact or session module, not even the session index types", async () => {
    const modules = await moduleList("memory");
    expect(modules.filter(path => FORBIDDEN_MODULES.memory!.test(path))).toEqual([]);
    expect(modules).toContain("packages/memory/src/extension.ts");
  });
});
