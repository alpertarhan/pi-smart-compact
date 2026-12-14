import { describe, expect, it } from "bun:test";
import smartCompactExtension from "../src/index.ts";
import memoryExtension from "../packages/memory/src/extension.ts";
import sessionExtension from "../packages/session/src/extension.ts";
import { claimSurface } from "../packages/shared/src/infra/co-install.ts";
import { createEventBus, recordingHost } from "./helpers/registration-recorder.ts";

type Extension = (pi: any) => void;
const root = smartCompactExtension as Extension;
const session = sessionExtension as Extension;
const memory = memoryExtension as Extension;
const PACKAGES = { root, session, memory } as const;

const names = (calls: string[], kind: "registerTool" | "registerCommand" | "registerMessageRenderer") =>
  calls.flatMap(call => call.match(new RegExp("^pi\\." + kind + "\\(([^,)]+)"))?.[1] ?? []);

function load(...extensions: Extension[]): string[][] {
  const bus = createEventBus();
  return extensions.map(extension => {
    const host = recordingHost(bus);
    extension(host.pi);
    return host.calls;
  });
}

/** Each package's registration when it is the only extension on its bus. */
const solo = Object.fromEntries(Object.entries(PACKAGES).map(([name, extension]) => [name, load(extension)[0]!])) as Record<keyof typeof PACKAGES, string[]>;

describe("package ownership", () => {
  it("compact registers exactly its tools and command, both historical renderers and its hooks", () => {
    expect(names(solo.root, "registerTool").sort()).toEqual(["smart_compact", "smart_context", "smart_tools"]);
    expect(names(solo.root, "registerCommand")).toEqual(["smart-compact"]);
    expect(names(solo.root, "registerMessageRenderer").sort()).toEqual(["smart-compact-memory-status", "smart-context-anchor"]);
    expect(solo.root.some(call => call.startsWith("pi.on("))).toBe(true);
  });

  it("session registers smart_navigation and the /smart-session command", () => {
    expect(names(solo.session, "registerTool")).toEqual(["smart_navigation"]);
    expect(names(solo.session, "registerCommand")).toEqual(["smart-session"]);
  });

  it("memory registers its two tools and no command", () => {
    expect(names(solo.memory, "registerTool").sort()).toEqual(["smart_recall", "smart_save_memory"]);
    expect(names(solo.memory, "registerCommand")).toEqual([]);
  });

  it("no tool or command name is shared between packages", () => {
    const all = Object.values(solo).flatMap(calls => [...names(calls, "registerTool"), ...names(calls, "registerCommand")]);
    expect(all.length).toBe(new Set(all).size);
  });
});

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
});

const orders = (items: (keyof typeof PACKAGES)[]): (keyof typeof PACKAGES)[][] =>
  items.length <= 1 ? [items] : items.flatMap((item, index) => orders([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
const subsets: (keyof typeof PACKAGES)[][] = [
  ["root"], ["session"], ["memory"],
  ["root", "session"], ["root", "memory"], ["session", "memory"],
  ["root", "session", "memory"],
];
const everyOrder = subsets.flatMap(orders);

describe("additive registration over the real entrypoints and bus", () => {
  it.each(everyOrder.map(order => [order.join(" + "), order] as const))("%s: each package registers what it registers alone", (_label, order) => {
    const loaded = load(...order.map(name => PACKAGES[name]));
    order.forEach((name, index) => expect([...loaded[index]!].sort()).toEqual([...solo[name]].sort()));
  });

  it.each([
    ["root + root", ["root", "root"]],
    ["session + session", ["session", "session"]],
    ["memory + memory", ["memory", "memory"]],
    ["root + session + root + memory + session + memory", ["root", "session", "root", "memory", "session", "memory"]],
  ] as const)("repeated copies %s: only the first copy of a package registers", (_label, order) => {
    const loaded = load(...order.map(name => PACKAGES[name]));
    const seen = new Set<string>();
    order.forEach((name, index) => {
      expect([...loaded[index]!].sort()).toEqual(seen.has(name) ? [] : [...solo[name]].sort());
      seen.add(name);
    });
  });
});
