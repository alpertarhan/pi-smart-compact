import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import smartCompactExtension from "../src/index.ts";
import { notifyUser, resetIssuesForTests } from "../packages/shared/src/utils/issues.ts";
import { resetConfigCache } from "../packages/shared/src/utils/config.ts";

const originalHome = process.env.HOME;
let home = "";
let stderr: string[] = [];
const originalWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-headless-"));
  process.env.HOME = home;
  resetConfigCache();
  resetIssuesForTests();
  stderr = [];
  (process.stderr as any).write = (chunk: string) => {
    stderr.push(String(chunk));
    return true;
  };
});

afterEach(() => {
  (process.stderr as any).write = originalWrite;
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
  resetConfigCache();
  resetIssuesForTests();
});

const MODEL = {
  provider: "test",
  id: "model",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:1",
  contextWindow: 100_000,
  maxTokens: 4_096,
} as any;

function extension() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, any>();
  const active = new Set<string>(["read", "smart_compact"]);
  smartCompactExtension({
    registerTool: () => { },
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, handler: (event: any, ctx: any) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...active].map((name) => ({ name })),
    setActiveTools: (names: string[]) => {
      active.clear();
      for (const name of names) active.add(name);
    },
    appendEntry: () => { },
    events: { on: () => { }, emit: () => { } },
  } as any);
  return { handlers, commands };
}

function context(hasUI: boolean) {
  const statuses: Array<[string, string | undefined]> = [];
  const notices: string[] = [];
  const customCalls: unknown[] = [];
  let branchReads = 0;
  const branch = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: new Date(0).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 },
    },
  ];
  const ctx: any = {
    cwd: home,
    hasUI,
    mode: hasUI ? "tui" : "print",
    model: MODEL,
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: (key: string, text?: string) => statuses.push([key, text]),
      setWidget: () => { },
      custom: async (...args: unknown[]) => {
        customCalls.push(args);
        return undefined;
      },
      confirm: async () => false,
    },
    sessionManager: {
      getSessionId: () => "headless-session",
      getBranch: () => {
        branchReads++;
        return branch;
      },
      getEntries: () => branch,
    },
    modelRegistry: {
      getAvailable: () => [MODEL],
      find: () => MODEL,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
    },
    getContextUsage: () => ({ tokens: 10, percent: 0.01, contextWindow: MODEL.contextWindow }),
    waitForIdle: async () => { },
    isIdle: () => true,
    hasPendingMessages: () => false,
    compact: () => { },
  };
  return { ctx, statuses, notices, customCalls, branchReads: () => branchReads };
}


describe("no-UI modes", () => {
  it("sends warnings and errors to stderr and keeps info silent", () => {
    const sink = { hasUI: false, ui: { notify: () => { throw new Error("should not be called"); } } };
    notifyUser(sink, "Routine progress", "info");
    notifyUser(sink, "Manual compaction skipped: fewer than 3 active messages are available.", "warning");
    expect(stderr).toEqual([
      "Smart Compact: Manual compaction skipped: fewer than 3 active messages are available.\n",
    ]);
  });

  it("runs /smart-compact run without arguments with the configured defaults instead of cancelling", async () => {
    const { commands } = extension();
    const harness = context(false);
    await commands.get("smart-compact").handler("run", harness.ctx);
    expect(harness.customCalls).toHaveLength(0);
    expect(harness.branchReads()).toBeGreaterThan(0);
    expect(harness.notices).toEqual([]);
    expect(stderr.join("")).toContain(
      "Smart Compact: Manual compaction skipped: fewer than 3 active messages are available.",
    );
    expect(stderr.join("")).not.toContain("Cancelled");
  });

  const MOVED_VERBS: Array<[string, string]> = [
    ["metrics", "status"],
    ["dashboard", "status"],
    ["loops", "status"],
    ["storage", "status"],
    ["restore", "undo"],
  ];

  it.each(MOVED_VERBS)("answers the retired verb %s in the TUI with one line naming %s, no screen and no run", async (verb, target) => {
    const { commands } = extension();
    const harness = context(true);
    await commands.get("smart-compact").handler(verb, harness.ctx);
    expect(harness.notices).toHaveLength(1);
    expect(harness.notices[0]).toContain(target);
    expect(harness.notices[0]).not.toContain("Unknown");
    expect(harness.notices[0].split("\n")).toHaveLength(1);
    expect(harness.customCalls).toHaveLength(0);
    expect(harness.branchReads()).toBe(0);
    expect(stderr).toEqual([]);
  });

  it.each(MOVED_VERBS)("answers the retired verb %s without a UI with one line naming %s and no run", async (verb, target) => {
    const { commands } = extension();
    const stdout: string[] = [];
    const originalStdout = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: string) => { stdout.push(String(chunk)); return true; };
    const harness = context(false);
    try {
      await commands.get("smart-compact").handler(verb, harness.ctx);
    } finally {
      (process.stdout as any).write = originalStdout;
    }
    expect(stdout.join("")).toContain(target);
    expect(stdout.join("").trimEnd().split("\n")).toHaveLength(1);
    expect(harness.customCalls).toHaveLength(0);
    expect(harness.branchReads()).toBe(0);

    const json = context(false);
    json.ctx.mode = "json";
    await commands.get("smart-compact").handler(verb, json.ctx);
    expect(stderr.join("")).toContain(target);
  });

  it("prints the status report without a UI, ending with the storage inventory", async () => {
    const { commands } = extension();
    const stdout: string[] = [];
    const originalStdout = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: string) => { stdout.push(String(chunk)); return true; };
    try {
      await commands.get("smart-compact").handler("status", context(false).ctx);
    } finally {
      (process.stdout as any).write = originalStdout;
    }
    const report = stdout.join("");
    expect(report).toContain("Smart compact status");
    expect(report).toContain("Agent tool");
    expect(report).toContain("Smart Compact storage — read-only");
  });

  const MENU_VERBS = ["run", "status", "undo", "settings", "handoff"];
  const expectMenu = (text: string) => {
    expect(text).toContain("Smart compact");
    for (const verb of MENU_VERBS) expect(text).toMatch(new RegExp("^\\s+" + verb + "\\s", "m"));
  };

  it("answers a bare /smart-compact in the TUI with the menu notice, no screen and no run", async () => {
    const { commands } = extension();
    const harness = context(true);
    await commands.get("smart-compact").handler("", harness.ctx);
    expect(harness.notices).toHaveLength(1);
    expectMenu(harness.notices[0]);
    expect(harness.customCalls).toHaveLength(0);
    expect(harness.branchReads()).toBe(0);
    expect(stderr).toEqual([]);
  });

  it("answers a bare /smart-compact in print mode with the menu on stdout and no run", async () => {
    const { commands } = extension();
    const stdout: string[] = [];
    const originalStdout = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: string) => { stdout.push(String(chunk)); return true; };
    const harness = context(false);
    try {
      await commands.get("smart-compact").handler("", harness.ctx);
    } finally {
      (process.stdout as any).write = originalStdout;
    }
    expectMenu(stdout.join(""));
    expect(harness.branchReads()).toBe(0);
    expect(harness.customCalls).toHaveLength(0);
  });

  it("answers a bare /smart-compact without a UI or print mode with the menu on stderr and no run", async () => {
    const { commands } = extension();
    const harness = context(false);
    harness.ctx.mode = "json";
    await commands.get("smart-compact").handler("", harness.ctx);
    expectMenu(stderr.join(""));
    expect(harness.branchReads()).toBe(0);
    expect(harness.notices).toEqual([]);
  });
});
