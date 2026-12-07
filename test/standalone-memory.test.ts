import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import smartCompactExtension from "../src/index.ts";
import memoryExtension from "../packages/memory/src/extension.ts";
import { FORBIDDEN_MODULES, moduleList } from "../scripts/check-standalone.ts";
import { createEventBus, recordingHost } from "./helpers/registration-recorder.ts";

const rootBaseline = readFileSync(new URL("./fixtures/root-registration.txt", import.meta.url), "utf8").trimEnd().split("\n");

function load(...extensions: Array<(pi: any) => void>): string[][] {
  const bus = createEventBus();
  return extensions.map(extension => {
    const host = recordingHost(bus);
    extension(host.pi);
    return host.calls;
  });
}

/** Multiset difference: what a root loaded alone registers beyond a root loaded after the memory standalone. */
function without(all: string[], taken: string[]): string[] {
  const rest = [...all];
  for (const call of taken) rest.splice(rest.indexOf(call), 1);
  return rest;
}

describe("pi-smart-memory standalone entry", () => {
  it("registers the memory subset of the root registration and nothing else", () => {
    const [memory, rootAfter] = load(memoryExtension as (pi: any) => void, smartCompactExtension as (pi: any) => void);
    // Order within the root is not asserted: identical handler lines cannot be told apart.
    expect([...rootAfter].sort()).toEqual(without(rootBaseline, memory).sort());
    expect(memory).toContain("pi.registerTool(smart_recall)");
    expect(memory).toContain("pi.registerTool(smart_save_memory)");
    expect(memory.some(call => call.startsWith("pi.registerCommand"))).toBe(false);
    expect(memory.some(call => /registerTool\((?!smart_recall|smart_save_memory)/.test(call))).toBe(false);
  });

  it("registers nothing when an earlier extension owns the memory surface", () => {
    const [first, second] = load(memoryExtension as (pi: any) => void, memoryExtension as (pi: any) => void);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual([]);
  });

  it("bundles no compact or session module, not even the session index types", async () => {
    const modules = await moduleList("memory");
    expect(modules.filter(path => FORBIDDEN_MODULES.memory!.test(path))).toEqual([]);
    expect(modules).toContain("packages/memory/src/extension.ts");
  });
});
