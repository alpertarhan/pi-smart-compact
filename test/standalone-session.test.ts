import { describe, expect, it } from "bun:test";
import { FORBIDDEN_MODULES, moduleList } from "../scripts/check-standalone.ts";
import smartCompactExtension from "../src/index.ts";
import sessionExtension from "../packages/session/src/extension.ts";
import { createEventBus, recordingHost } from "./helpers/registration-recorder.ts";

function load(...extensions: Array<(pi: any) => void>): string[][] {
  const bus = createEventBus();
  return extensions.map(extension => {
    const host = recordingHost(bus);
    extension(host.pi);
    return host.calls;
  });
}

const sessionExt = sessionExtension as (pi: any) => void;
const rootExt = smartCompactExtension as (pi: any) => void;

describe("pi-smart-session standalone entry", () => {
  it("registers smart_navigation and the /smart-session command only", () => {
    const [session] = load(sessionExt);
    expect(session).toContain("pi.registerTool(smart_navigation)");
    expect(session.filter(call => call.startsWith("pi.registerCommand"))).toEqual(["pi.registerCommand(smart-session,object)"]);
    expect(session.some(call => /registerTool\((?!smart_navigation)/.test(call))).toBe(false);
  });

  it("is independent of the compact root in either load order", () => {
    const [sessionAlone] = load(sessionExt);
    const [rootAlone] = load(rootExt);
    const [session, rootAfter] = load(sessionExt, rootExt);
    const [rootFirst, sessionAfter] = load(rootExt, sessionExt);
    expect([...session].sort()).toEqual([...sessionAlone!].sort());
    expect([...rootAfter].sort()).toEqual([...rootAlone!].sort());
    expect([...rootFirst].sort()).toEqual([...rootAlone!].sort());
    expect([...sessionAfter].sort()).toEqual([...sessionAlone!].sort());
    expect(rootAfter.some(call => call.includes("smart_navigation") || call.includes("smart-session"))).toBe(false);
  });

  it("registers nothing when an earlier extension owns the session surface", () => {
    const [first, second] = load(sessionExt, sessionExt);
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
