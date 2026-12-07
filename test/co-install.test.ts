import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import smartCompactExtension from "../src/index.ts";
import { registerMemory } from "../packages/memory/src/index.ts";
import { registerAnchorCache, registerSession } from "../packages/session/src/index.ts";
import { loadConfig } from "../packages/shared/src/utils/config.ts";
import { claimSurface } from "../packages/shared/src/infra/co-install.ts";
import { createEventBus, recordingHost } from "./helpers/registration-recorder.ts";

const rootBaseline = readFileSync(new URL("./fixtures/root-registration.txt", import.meta.url), "utf8").trimEnd().split("\n");

/** What the standalone pi-smart-session entry will be: claim, then register only if it won. */
function standaloneSession(pi: any): void {
  if (!claimSurface(pi, "session")) return;
  registerAnchorCache(pi, { config: loadConfig });
  registerSession(pi, {});
}

function standaloneMemory(pi: any): void {
  if (!claimSurface(pi, "memory")) return;
  registerMemory(pi);
}

const root = (pi: any) => (smartCompactExtension as (pi: unknown) => void)(pi);

function load(...extensions: Array<(pi: any) => void>): string[][] {
  const bus = createEventBus();
  return extensions.map(extension => {
    const host = recordingHost(bus);
    extension(host.pi);
    return host.calls;
  });
}

describe("co-install surface claims", () => {
  it("claims a surface once per bus, first loaded wins", () => {
    const bus = createEventBus();
    const a = recordingHost(bus).pi;
    const b = recordingHost(bus).pi;
    expect(claimSurface(a, "session")).toBe(true);
    expect(claimSurface(b, "session")).toBe(false);
    expect(claimSurface(b, "memory")).toBe(true);
  });

  it("claims on a bus per runtime: a fresh bus starts unclaimed", () => {
    expect(claimSurface(recordingHost().pi, "session")).toBe(true);
    expect(claimSurface(recordingHost().pi, "session")).toBe(true);
  });

  it("claims for a host without an event bus", () => {
    expect(claimSurface({}, "session")).toBe(true);
  });

  it("a lone root registers exactly the single-install sequence", () => {
    const [calls] = load(root);
    expect(calls).toEqual(rootBaseline);
  });

  it("root after a standalone session skips the session surface and keeps compact and memory", () => {
    const [session, rootCalls] = load(standaloneSession, root);
    expect(session.length).toBeGreaterThan(0);
    expect(rootCalls.some(call => call.includes("smart_navigation"))).toBe(false);
    expect(rootCalls.some(call => call.includes("smart_compact"))).toBe(true);
    expect(rootCalls.some(call => call.includes("smart_recall"))).toBe(true);
    expect(rootCalls.length).toBe(rootBaseline.length - session.length);
    // together they register exactly the single-install multiset
    expect([...session, ...rootCalls].sort()).toEqual([...rootBaseline].sort());
  });

  it("a standalone session after root registers nothing", () => {
    const [, second] = load(root, standaloneSession);
    expect(second).toEqual([]);
  });

  it("root after a standalone memory skips the memory surface", () => {
    const [memory, rootCalls] = load(standaloneMemory, root);
    expect(memory.length).toBeGreaterThan(0);
    expect(rootCalls.some(call => call.includes("smart_recall"))).toBe(false);
    expect([...memory, ...rootCalls].sort()).toEqual([...rootBaseline].sort());
  });

  it("root after both standalones registers compact only, with no duplicate names", () => {
    const [session, memory, rootCalls] = load(standaloneSession, standaloneMemory, root);
    expect(rootCalls.length).toBeGreaterThan(0);
    expect([...session, ...memory, ...rootCalls].sort()).toEqual([...rootBaseline].sort());
  });

  it("a second root registers nothing", () => {
    const [, second] = load(root, root);
    expect(second).toEqual([]);
  });

  it("two standalones on different surfaces do not interfere", () => {
    const [session, memory] = load(standaloneSession, standaloneMemory);
    expect(session.length).toBeGreaterThan(0);
    expect(memory.length).toBeGreaterThan(0);
    expect(memory.some(call => call.includes("smart_navigation"))).toBe(false);
    expect(session.some(call => call.includes("smart_recall"))).toBe(false);
  });
});
