import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { FORBIDDEN_MODULES, moduleList } from "../scripts/check-standalone.ts";
import smartCompactExtension from "../src/index.ts";
import sessionExtension from "../packages/session/src/extension.ts";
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

/** Multiset difference: what a root loaded alone registers beyond a root loaded after the session standalone. */
function without(all: string[], taken: string[]): string[] {
  const rest = [...all];
  for (const call of taken) rest.splice(rest.indexOf(call), 1);
  return rest;
}

describe("pi-smart-session standalone entry", () => {
  it("registers the session subset of the root registration and nothing else", () => {
    const [sessionCalls, rootAfter] = load(sessionExtension as (pi: any) => void, smartCompactExtension as (pi: any) => void);
    // The standalone owns exactly one command the root registers differently.
    const session = sessionCalls.filter(call => call !== "pi.registerCommand(smart-session,object)");
    // Order within the root is not asserted: identical handler lines cannot be told apart.
    expect([...rootAfter].sort()).toEqual(without(rootBaseline, session).sort());
    expect(session).toContain("pi.registerTool(smart_navigation)");
    expect(sessionCalls.filter(call => call.startsWith("pi.registerCommand"))).toEqual(["pi.registerCommand(smart-session,object)"]);
    expect(session.some(call => /registerTool\((?!smart_navigation)/.test(call))).toBe(false);
  });

  it("registers nothing when an earlier extension owns the session surface", () => {
    const [first, second] = load(sessionExtension as (pi: any) => void, sessionExtension as (pi: any) => void);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual([]);
  });

  it("bundles shared modules but no compact or memory module", async () => {
    const modules = await moduleList("session");
    expect(modules.filter(path => FORBIDDEN_MODULES.session!.test(path))).toEqual([]);
    expect(modules).toContain("packages/session/src/extension.ts");
    expect(modules.some(path => path.startsWith("packages/shared/"))).toBe(true);
  });
});
