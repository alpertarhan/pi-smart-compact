import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import smartCompactExtension from "../src/index.ts";
import memoryExtension from "../packages/memory/src/extension.ts";
import { fakePi as host } from "./helpers/fake-pi.ts";
import { registerMemory } from "../packages/memory/src/index.ts";
import { registerSession } from "../packages/session/src/index.ts";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import {
  bindIssueHost,
  formatRecentIssues,
  ISSUE_EVENT,
  ownIssues,
  recentIssues,
  reportIssue,
  resetIssuesForTests,
} from "../packages/shared/src/utils/issues.ts";

function sink(sessionId = "s1") {
  const notices: string[] = [];
  return {
    notices,
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
    sessionManager: { getSessionId: () => sessionId },
  };
}

beforeEach(resetIssuesForTests);
afterEach(resetIssuesForTests);

describe("issue event seam", () => {
  it("emits issues in order and the owner dedupes and lists them newest first", () => {
    const bus = createEventBus();
    const seen: Array<Record<string, unknown>> = [];
    bus.on(ISSUE_EVENT, data => { seen.push(data as Record<string, unknown>); });
    ownIssues(bus);
    bindIssueHost(bus);
    const ctx = sink();
    const error = new Error("boom");
    for (const key of ["A", "B", "C", "A"]) reportIssue({ key, message: "Issue " + key + ".", error }, ctx);

    expect(seen.map(item => item.key)).toEqual(["A", "B", "C", "A"]);
    expect(seen[0]).toMatchObject({ key: "A", message: "Issue A.", error, session: "s1" });
    expect(ctx.notices).toEqual(["Smart Compact: Issue A.", "Smart Compact: Issue B.", "Smart Compact: Issue C."]);
    expect(recentIssues().map(item => item.key)).toEqual(["A", "C", "B"]);
    expect(recentIssues()[0]).toMatchObject({ key: "A", count: 2 });
    expect(formatRecentIssues().split("\n").slice(1).map(line => line.replace(/^.*— /, ""))).toEqual(["Issue A.", "Issue C.", "Issue B."]);
  });

  it("handles the issue in a local owner when nothing listens", () => {
    const bus = createEventBus();
    const claimed: unknown[] = [];
    bus.on(ISSUE_EVENT, data => { claimed.push((data as { handled?: boolean }).handled); });
    bindIssueHost(bus);
    const ctx = sink();
    reportIssue({ key: "lonely", message: "Nobody listens." }, ctx);
    reportIssue({ key: "lonely", message: "Nobody listens." }, ctx);
    expect(claimed).toEqual([false, false]);
    expect(ctx.notices).toEqual(["Smart Compact: Nobody listens."]);
    expect(recentIssues()[0]).toMatchObject({ key: "lonely", count: 2 });
  });

  it("lets only the first of several owners handle each issue", () => {
    const bus = createEventBus();
    ownIssues(bus);
    ownIssues(bus);
    const claimed: unknown[] = [];
    bus.on(ISSUE_EVENT, data => { claimed.push((data as { handled?: boolean }).handled); });
    bindIssueHost(bus);
    const ctx = sink();
    reportIssue({ key: "once", message: "Only once." }, ctx);
    expect(claimed).toEqual([true]);
    expect(ctx.notices).toEqual(["Smart Compact: Only once."]);
    expect(recentIssues()).toHaveLength(1);
    expect(recentIssues()[0]).toMatchObject({ key: "once", count: 1 });
  });

  it("only shows settings issues for loaded packages without suppressing Compact issues", () => {
    const { pi } = host();
    smartCompactExtension(pi);
    const ctx = sink();
    reportIssue({ key: "config.memoryBackend", message: "Saved backend needs setup." }, ctx);
    reportIssue({ key: "config.contextPivotEnabled", message: "Invalid pivot setting." }, ctx);
    reportIssue({ key: "config.mode", message: "Check mode." }, ctx);
    expect(ctx.notices).toEqual(["Smart Compact: Check mode."]);
    expect(recentIssues().map(item => item.key)).toEqual(["config.mode"]);
    memoryExtension(pi);
    reportIssue({ key: "config.memoryBackend", message: "Saved backend needs setup." }, ctx);
    expect(ctx.notices.at(-1)).toBe("Smart Compact: Saved backend needs setup.");
  });

  it("is wired by the compact composition: the extension owns issues reported on its host", () => {
    const bus = createEventBus();
    const api = new Proxy({ events: bus, on: () => {}, registerCommand: () => {}, registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {} },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : () => {}) });
    smartCompactExtension(api as any);
    const claimed: unknown[] = [];
    bus.on(ISSUE_EVENT, data => { claimed.push((data as { handled?: boolean }).handled); });
    const ctx = sink();
    reportIssue({ key: "wired", message: "Through the host." }, ctx);
    expect(claimed).toEqual([true]);
    expect(ctx.notices).toEqual(["Smart Compact: Through the host."]);
    expect(recentIssues()).toHaveLength(1);
  });
});

describe("package registration binds the issue host", () => {
  function fakePi() {
    const bus = createEventBus();
    const api = new Proxy({ events: bus, getActiveTools: () => [], setActiveTools: () => {} },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : () => {}) });
    const emitted: unknown[] = [];
    bus.on(ISSUE_EVENT, data => { emitted.push((data as { key?: string }).key); });
    return { api, emitted };
  }

  it.each([
    ["registerSession", (api: any) => registerSession(api, { config: () => ({ ...DEFAULT_CONFIG, toolLoading: "off" }), onContextEdit: () => {} })],
    ["registerMemory", (api: any) => registerMemory(api)],
  ] as const)("%s sends reported issues to the host", (_name, register) => {
    const { api, emitted } = fakePi();
    register(api);
    reportIssue({ key: "bound", message: "Through the package host." }, sink());
    expect(emitted).toEqual(["bound"]);
  });
});

describe("issue owner exception contract", () => {
  it("a throwing owner stays inside the bus: reportIssue returns and the record is kept once", async () => {
    const bus = createEventBus();
    bindIssueHost(bus);
    ownIssues(bus);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr closed"); });
    const busErrors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const headless = { hasUI: false, sessionManager: { getSessionId: () => "s1" } };
      expect(() => reportIssue({ key: "throws", message: "Owner write fails." }, headless)).not.toThrow();
      await Promise.resolve();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(busErrors).toHaveBeenCalledTimes(1);
      expect(recentIssues().filter(issue => issue.key === "throws")).toEqual([expect.objectContaining({ count: 1 })]);
    } finally {
      stderr.mockRestore();
      busErrors.mockRestore();
    }
  });
});
