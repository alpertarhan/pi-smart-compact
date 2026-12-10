import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import { ANCHOR_CUSTOM_TYPE } from "../../shared/src/app/navigation-data.ts";
import { registerNavigation } from "../src/app/register-navigation.ts";

function harness(branch: unknown[], extra: Record<string, unknown> = {}) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const refreshed: unknown[] = [];
  const pi = {
    registerTool: () => {},
    getActiveTools: () => ["smart_navigation"],
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  const navigation = registerNavigation(pi, {
    config: () => ({ ...DEFAULT_CONFIG, contextNavigationEnabled: true, ...extra }),
    onFooterRefresh: ctx => refreshed.push(ctx),
  });
  const ctx = {
    hasUI: true, ui: { setStatus() {} },
    sessionManager: {
      getBranch: () => branch,
      getEntry: (id: string) => branch.find(entry => (entry as { id: string }).id === id),
      getLabel: (id: string) => id === "m9" ? "before refactor" : undefined,
    },
  } as unknown as ExtensionContext;
  return { navigation, ctx, handlers, refreshed };
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const anchor = (id: string, minutes: number) => ({
  type: "custom_message", id, parentId: null, timestamp: minutesAgo(minutes), customType: ANCHOR_CUSTOM_TYPE,
  details: { anchor: { name: "ship PR C", summary: "done so far", targetId: "m1" } },
});
const rewind = (id: string, minutes: number, parentId = "a1") => ({ type: "branch_summary", id, parentId, timestamp: minutesAgo(minutes) });

it("signals the latest anchor", () => {
  const h = harness([anchor("a1", 30)]);
  expect(h.navigation.signal(h.ctx)).toEqual({ kind: "anchor", id: "a1", label: "ship PR C" });
});

it("signals a rewind only while it is newer than the anchor", () => {
  const recent = harness([anchor("a1", 30), rewind("b1", 14)]);
  expect(recent.navigation.signal(recent.ctx)).toEqual({ kind: "rewound", id: "b1", label: "ship PR C" });
  const superseded = harness([rewind("b1", 60), anchor("a2", 3)]);
  expect(superseded.navigation.signal(superseded.ctx)).toEqual({ kind: "anchor", id: "a2", label: "ship PR C" });
});

it("names what a rewind landed on: the user's label, or the entry's id", () => {
  const labelled = harness([rewind("b1", 14, "m9")]);
  expect(labelled.navigation.signal(labelled.ctx)).toEqual({ kind: "rewound", id: "b1", label: "before refactor" });
  const bare = harness([rewind("b1", 14, "msg-47c1ab02")]);
  expect(bare.navigation.signal(bare.ctx)).toEqual({ kind: "rewound", id: "b1", label: "47c1ab02" });
});

it("signals nothing without an anchor or a rewind, or when navigation is disabled", () => {
  const signal = (branch: unknown[], extra?: Record<string, unknown>) => {
    const h = harness(branch, extra);
    return h.navigation.signal(h.ctx);
  };
  expect(signal([])).toBeUndefined();
  expect(signal([{ type: "message", id: "m1" }])).toBeUndefined();
  expect(signal([anchor("a1", 30)], { contextNavigationEnabled: false })).toBeUndefined();
});

it("asks the owner to refresh the line where it used to write its own status", () => {
  const h = harness([]);
  h.handlers.get("context")!({}, h.ctx);
  h.handlers.get("session_tree")!({}, h.ctx);
  expect(h.refreshed).toEqual([h.ctx, h.ctx]);
});
