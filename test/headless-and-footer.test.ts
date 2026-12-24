import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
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
  return { handlers, commands, active };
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

  // The report path writes to process.stdout; swap in a collector for one call.
  const captureStdout = async <T>(body: () => Promise<T>): Promise<{ out: string; result: T }> => {
    const chunks: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as typeof write;
    try {
      const result = await body();
      return { out: chunks.join(""), result };
    } finally {
      process.stdout.write = write;
    }
  };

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
    const harness = context(false);
    const { out } = await captureStdout(() => commands.get("smart-compact").handler(verb, harness.ctx));
    expect(out).toContain(target);
    expect(out.trimEnd().split("\n")).toHaveLength(1);
    expect(harness.customCalls).toHaveLength(0);
    expect(harness.branchReads()).toBe(0);

    const json = context(false);
    json.ctx.mode = "json";
    await commands.get("smart-compact").handler(verb, json.ctx);
    expect(stderr.join("")).toContain(target);
  });

  it("prints the status report without a UI, ending with the storage inventory", async () => {
    const { commands } = extension();
    const { out: report } = await captureStdout(() => commands.get("smart-compact").handler("status", context(false).ctx));
    expect(report).toContain("Smart compact status");
    expect(report).toContain("Agent tool");
    expect(report).not.toMatch(/Mnemopi|Memory readiness|Memory selected|Hindsight/);
    expect(report).toContain("Smart Compact storage — read-only");
  });

  it("reports the two enabled memory tools without claiming either store is available", async () => {
    const { commands, active } = extension();
    const status = async () => (await captureStdout(() => commands.get("smart-compact").handler("status", context(false).ctx))).out;
    expect(await status()).not.toContain("External memory:");
    active.add("memory_search");
    expect(await status()).not.toContain("External memory:");
    active.add("smart_recall");
    expect(await status()).toContain("External memory: memory_search and smart_recall are enabled. Smart Compact does not call memory_search.");
    active.delete("memory_search");
    expect(await status()).not.toContain("External memory:");
  });

  const MENU_VERBS = ["run", "status", "undo", "settings", "extensions"];
  const expectMenu = (text: string) => {
    expect(text).toContain("Smart compact");
    for (const verb of MENU_VERBS) expect(text).toMatch(new RegExp("^\\s+" + verb + "\\s", "m"));
  };

  it("opens Home with Status selected and cancels without reading the branch or running", async () => {
    const { commands } = extension();
    const harness = context(true);
    await commands.get("smart-compact").handler("", harness.ctx);
    expect(harness.customCalls).toHaveLength(1);
    expect(harness.notices).toEqual([]);
    expect(harness.branchReads()).toBe(0);
    expect(stderr).toEqual([]);
  });

  it("points users with saved add-on settings to Extensions once on Home, without changing settings", async () => {
    const file = path.join(home, ".pi", "agent", "settings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = JSON.stringify({ smartCompact: { memoryBackend: "hindsight", hindsightBankId: "old-bank" } });
    fs.writeFileSync(file, data);
    initTheme("dark", false);
    const { commands } = extension();
    const { ctx, notices } = context(true);
    const screens: string[] = [];
    const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
    ctx.ui.custom = async (factory: (...args: unknown[]) => Component) => {
      const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, getKeybindings(), () => {});
      screens.push(stripTerminalSequences(screen.render(96).join("\n")));
    };
    await commands.get("smart-compact").handler("", ctx);
    await commands.get("smart-compact").handler("", ctx);
    expect(screens[0]).toMatch(/Extensions.*Saved settings: Memory/);
    expect(screens[0]).not.toContain("old-bank");
    expect(screens[1]).not.toContain("Saved settings:");
    expect(notices).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(data);
  });

  it("opens Status on Enter, returns to Home, then runs only on an explicit selection", async () => {
    initTheme("dark", false);
    const { commands } = extension();
    const harness = context(true);
    const keys = [["\r"], ["\x1b"], ["\x1b[B", "\r"]];
    const screens: string[] = [];
    const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
    harness.ctx.ui.custom = (factory: (...args: unknown[]) => Component) => new Promise((resolve, reject) => {
      const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, getKeybindings(), resolve);
      screens.push(stripTerminalSequences(screen.render(80).join("\n")));
      const input = keys.shift();
      if (!input) return reject(new Error("unexpected screen"));
      for (const key of input) screen.handleInput?.(key);
    });
    await commands.get("smart-compact").handler("", harness.ctx);
    expect(screens).toHaveLength(3);
    expect(screens[0]).toContain("→ Status");
    expect(screens[0]).toContain("Compact now");
    expect(screens[0]).toContain("Extensions");
    expect(screens[0]).not.toMatch(/Anchors|Handoff/);
    expect(screens[0]).toContain("Context");
    expect(screens[1]).toContain("Smart compact status");
    expect(screens[1]).toContain("Esc back");
    expect(screens[2]).toContain("→ Status");
    expect(harness.notices.join(" ")).toContain("fewer than 3 active messages");
  });

  it("offers live verbs first and accepts, but does not suggest, retired ones", () => {
    const command = extension().commands.get("smart-compact");
    const names = command.getArgumentCompletions("").map((item: { value: string }) => item.value);
    for (const verb of [...MENU_VERBS, "trim"]) expect(names.slice(0, 6)).toContain(verb);
    for (const verb of ["handoff", "context"]) expect(names).not.toContain(verb);
    for (const [verb] of MOVED_VERBS) expect(names).not.toContain(verb);
  });

  it("gives install guidance without attempting a run or changing the session", async () => {
    const { commands } = extension();
    for (const verb of ["context", "handoff -- local note", "extensions"]) {
      const harness = context(false);
      const { out } = await captureStdout(() => commands.get("smart-compact").handler(verb, harness.ctx));
      expect(out).toContain("pi install npm:pi-smart-session");
      if (verb === "extensions") expect(out).toContain("pi install npm:pi-smart-memory");
      expect(out).not.toContain("internal");
      expect(harness.branchReads()).toBe(0);
    }
  });

  it("answers a bare /smart-compact in print mode with the menu on stdout and no run", async () => {
    const { commands } = extension();
    const harness = context(false);
    const { out } = await captureStdout(() => commands.get("smart-compact").handler("", harness.ctx));
    expectMenu(out);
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
