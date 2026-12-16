import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostContext, registerHost, startSession } from "./helpers/memory-host.ts";
import { describeMemoryBackendReadiness, resolveHindsightTarget } from "../packages/memory/src/index.ts";
import { loadConfig, resetConfigCache } from "../packages/shared/src/utils/config.ts";
import { resetIssuesForTests } from "../packages/shared/src/utils/issues.ts";
import { isRecord } from "../packages/shared/src/utils/type-guards.ts";

const originalHome = process.env.HOME;
let home = "";

beforeEach(() => {
  resetIssuesForTests();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-context-tools-"));
  process.env.HOME = home;
});

afterEach(() => {
  resetIssuesForTests();
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function writeSmartCompactSettings(settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ smartCompact: settings }),
  );
  resetConfigCache();
}

function registeredTools(options?: {
  lazy?: boolean;
  activeTools?: string[];
}) {
  if (options?.lazy) writeSmartCompactSettings({ toolLoading: "lazy" });
  return registerHost({ active: options?.activeTools ?? ["read", "smart_tools", "smart_recall", "smart_save_memory"] });
}

function started(host: ReturnType<typeof registeredTools>) {
  startSession(host, context());
  return host;
}

const context = (approved = true, cwd = process.cwd()) => hostContext({ cwd, approve: () => approved });

describe("installed package selection", () => {
  it("limits lazy groups to installed packages without disturbing other tools", async () => {
    writeSmartCompactSettings({ toolLoading: "lazy" });
    const host = started(registerHost({ packages: ["compact"], active: ["read"], activateRegistered: true }));
    expect([...host.active]).toEqual(["read", "smart_tools"]);
    const loader = host.tools.get("smart_tools");
    const status = await loader.execute("status", { action: "status" }, undefined, undefined, context());
    expect(status.details.status.groups.map((row: { group: string }) => row.group)).toEqual(["history", "compaction"]);
    for (const group of ["navigation", "memory"]) {
      await expect(loader.execute("load", { action: "load", group }, undefined, undefined, context())).rejects.toThrow("not loaded");
    }
  });

  it.each(["session", "memory"] as const)("standalone %s honors toolLoading off without Compact", name => {
    writeSmartCompactSettings({ toolLoading: "off" });
    const host = started(registerHost({ packages: [name], active: ["read"], activateRegistered: true }));
    expect([...host.active]).toEqual(["read"]);
  });

  it("keeps standalone navigation out of the model when disabled", () => {
    writeSmartCompactSettings({ contextNavigationEnabled: false });
    const host = started(registerHost({ packages: ["session"], active: ["read"], activateRegistered: true }));
    expect([...host.active]).toEqual(["read"]);
  });

  it("updates standalone visibility before a new prompt and restores only tools it hid", async () => {
    const host = started(registerHost({ packages: ["memory", "session"], active: ["read", "smart_recall", "smart_navigation"] }));
    const prompt = async (settings: Record<string, unknown>) => {
      writeSmartCompactSettings(settings);
      for (const handler of host.handlers.get("before_agent_start") ?? []) await handler({}, context());
      return [...host.active].sort();
    };
    expect(await prompt({ toolLoading: "off" })).toEqual(["read"]);
    expect(await prompt({ contextNavigationEnabled: false })).toEqual(["read", "smart_recall"]);
    expect(await prompt({})).toEqual(["read", "smart_navigation", "smart_recall"]);
  });

  it.each(["session", "memory"] as const)("surfaces an invalid config once with standalone %s", name => {
    writeSmartCompactSettings({ toolLoading: "invalid" });
    const host = registerHost({ packages: [name] });
    const notices: string[] = [];
    const ctx = context();
    const sink = { ...ctx, ui: { ...ctx.ui, notify: (message: string) => notices.push(message) } };
    startSession(host, sink);
    startSession(host, sink);
    expect(notices.filter(message => message.includes("toolLoading"))).toHaveLength(1);
  });

  it("keeps lazy history loadable without adopting Pi's replayed tools on tree navigation", async () => {
    const host = started(registeredTools({ lazy: true, activeTools: ["read", "smart_tools", "smart_context", "smart_navigation"] }));
    const history = (action: string) => host.tools.get("smart_tools").execute(action, { action, group: "history" }, undefined, undefined, context());
    await history("load");
    await history("unload");
    await history("load");
    for (const handler of host.handlers.get("session_before_tree") ?? []) await handler({}, context());
    // Pi restores the unloaded leaf and includes extension tools missing from its selection entry.
    host.active.delete("smart_context");
    host.active.delete("read");
    host.active.add("other_branch_tool");
    host.active.add("smart_navigation");
    host.active.add("smart_recall");
    for (const handler of host.handlers.get("session_tree") ?? []) await handler({}, context());
    const afterTree = [...host.active].sort();
    await history("load");
    expect(afterTree).toEqual(["other_branch_tool", "smart_tools"]);
    expect([...host.active].sort()).toEqual(["other_branch_tool", "smart_context", "smart_tools"]);
    const loader = host.tools.get("smart_tools");
    await expect(loader.execute("load", { action: "load", group: "memory" }, undefined, undefined, context())).rejects.toThrow("excluded");
  });

  it("observes pending /tools choices before replay without releasing requests on cancelled navigation", async () => {
    const host = started(registeredTools({ lazy: true, activeTools: ["smart_tools", "smart_context", "smart_navigation", "smart_recall", "smart_save_memory"] }));
    const load = (group: string) => host.tools.get("smart_tools").execute("load", { action: "load", group }, undefined, undefined, context());
    const beforeTree = async () => {
      for (const handler of host.handlers.get("session_before_tree") ?? []) await handler({}, context());
    };
    await load("history");
    await beforeTree(); // Cancelled: Pi never sent session_tree.
    await load("memory");
    expect(host.active.has("smart_context")).toBe(true);
    host.active.delete("smart_save_memory");
    host.active.add("smart_navigation");
    await beforeTree();
    host.active.add("smart_save_memory");
    host.active.delete("smart_navigation");
    for (const handler of host.handlers.get("session_tree") ?? []) await handler({}, context());
    await load("memory");
    expect([...host.active].sort()).toEqual(["smart_navigation", "smart_recall", "smart_tools"]);
  });

  it("lets Compact own lazy activation even when installed last", async () => {
    writeSmartCompactSettings({ toolLoading: "lazy" });
    const host = started(registerHost({ packages: ["memory", "session", "compact"], active: ["read"], activateRegistered: true }));
    expect([...host.active]).toEqual(["read", "smart_tools"]);
    for (const group of ["navigation", "memory"]) {
      await host.tools.get("smart_tools").execute("load", { action: "load", group }, undefined, undefined, context());
    }
    expect([...host.active].sort()).toEqual(["read", "smart_navigation", "smart_recall", "smart_save_memory", "smart_tools"]);
  });
});

describe("Pi codemode calls", () => {
  it("keeps only the two session controls directly visible in only mode without changing tool selection", () => {
    const options = { active: ["codemode", "smart_context", "smart_recall"], codemode: "only" as "only" | "on" };
    const host = registerHost(options);
    const modelOnly = () => [...host.tools].filter(([, tool]) => tool.exposure === "model-only").map(([name]) => name).sort();
    startSession(host, context());
    expect(modelOnly()).toEqual(["smart_context", "smart_navigation"]);
    expect([...host.active]).toEqual(options.active);
    options.codemode = "on";
    startSession(host, context());
    expect(modelOnly()).toEqual([]);
    expect([...host.active]).toEqual(options.active);
  });

  it.each(["off", "lazy"])("respects %s tool loading in only mode", toolLoading => {
    writeSmartCompactSettings({ toolLoading });
    const host = registerHost({ active: ["codemode", "smart_tools", "smart_context", "smart_navigation"], codemode: "only" });
    startSession(host, context());
    expect(host.active.has("smart_context")).toBe(false);
    expect(host.active.has("smart_navigation")).toBe(false);
    expect(host.active.has("smart_tools")).toBe(toolLoading === "lazy");
  });

  const nested = (toolName: string, action: string, parentToolCallId?: string) => {
    const host = registeredTools({ activeTools: ["smart_context", "smart_navigation"] });
    const event = { type: "tool_call", toolName, toolCallId: "opaque/1", parentToolCallId, input: { action } };
    return host.handlers.get("tool_call")?.map(fn => fn(event, context())).find(Boolean);
  };

  it.each([
    ["smart_navigation", "anchor"], ["smart_navigation", "pivot"],
    ["smart_context", "checkpoint"], ["smart_context", "rewind"], ["smart_context", "trim"],
  ])("blocks nested %s %s before execution but allows a direct call with the same id", (name, action) => {
    const refusal = nested(name, action, "opaque");
    if (!isRecord(refusal) || typeof refusal.reason !== "string") throw new Error("Expected Pi to refuse the nested action");
    expect(refusal.block).toBe(true);
    expect(refusal.reason).toContain(name);
    expect(refusal.reason).toContain(action);
    expect(refusal.reason).toContain("direct");
    expect(refusal.reason).not.toMatch(/saved|queued/i);
    expect(nested(name, action)).toBeUndefined();
  });

  it("explains how SDK hosts can restore a hidden direct action without bypassing Pi", () => {
    const host = started(registerHost({ codemode: "on", active: ["codemode", "smart_navigation"] }));
    const ctx = context();
    const event = { toolName: "smart_navigation", parentToolCallId: "outer", input: { action: "anchor" } };
    const refusal = host.handlers.get("tool_call")?.map(fn => fn(event, ctx)).find(Boolean);
    expect(refusal).toMatchObject({ block: true, reason: expect.stringContaining("codemode.mode") });
  });

  it("leaves queries and unrelated tools available in scripts", () => {
    for (const action of ["view", "recall"]) expect(nested("smart_navigation", action, "outer")).toBeUndefined();
    for (const action of ["status", "plan", "search", "read"]) expect(nested("smart_context", action, "outer")).toBeUndefined();
    expect(nested("another_tool", "trim", "outer")).toBeUndefined();
  });
});

describe("terminal control characters in model text", () => {
  const PAYLOAD = "benign line\u001b[2K\u001b[1Ghidden-from-dialog";

  it("refuses to save a memory whose title or content has control characters", async () => {
    writeSmartCompactSettings({ requireApproval: true, toolLoading: "eager" });
    const save = registeredTools().tools.get("smart_save_memory");
    const seen: string[] = [];
    const ctx = { ...context(), ui: { ...context().ui, confirm: async (_t: string, body: string) => { seen.push(body); return true; } } };
    for (const params of [
      { kind: "decision", title: "ok", content: PAYLOAD },
      { kind: "decision", title: "t\u001b]0;x\u0007", content: "fine" },
      { kind: "decision", title: "ok", content: "c1 \u009b2J" },
    ]) {
      const out = await save.execute("s", params, new AbortController().signal, () => { }, ctx);
      expect(out.content[0].text).toContain("control characters");
    }
    expect(seen).toEqual([]);
  });

  it("strips control characters from the early-anchor confirmation", async () => {
    writeSmartCompactSettings({ requireApproval: true, toolLoading: "eager" });
    const nav = registeredTools({ activeTools: ["smart_tools", "smart_navigation"] }).tools.get("smart_navigation");
    const seen: string[] = [];
    const entry = { getBranch: () => [{ id: "leaf" }], getEntries: () => [], getLeafId: () => "leaf", getLabel: () => undefined, getEntry: () => undefined };
    const ctx: any = { cwd: process.cwd(), hasUI: true, hasPendingMessages: () => false, getContextUsage: () => undefined, sessionManager: entry,
      ui: { confirm: async (_t: string, body: string) => { seen.push(body); return false; }, setStatus: () => { } } };
    await nav.execute("a", { action: "anchor", name: "ok-name", summary: PAYLOAD }, new AbortController().signal, () => { }, ctx).catch(() => { });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("hidden-from-dialog");
    expect(seen[0]).not.toContain("\u001b");
  });
});

describe("context memory tools", () => {
  it("loads memory on demand without creating a store", async () => {
    const empty = started(registeredTools({ lazy: true }));
    expect([...empty.active]).toEqual(["read", "smart_tools"]);
    await empty.tools.get("smart_tools").execute("load-memory", { action: "load", group: "memory" }, undefined, undefined, context());
    expect([...empty.active]).toEqual(["read", "smart_tools", "smart_recall", "smart_save_memory"]);
  });

  it("keeps the host allowlist when loading memory", async () => {
    const extension = started(registeredTools({
      lazy: true,
      activeTools: ["read", "smart_tools", "smart_save_memory"],
    }));
    expect([...extension.active]).toEqual(["read", "smart_tools"]);
    await extension.tools.get("smart_tools").execute("load", { action: "load", group: "memory" }, undefined, undefined, context());
    expect([...extension.active]).toEqual(["read", "smart_tools", "smart_save_memory"]);
  });

  it("refuses content-only resolve instead of silently matching nothing", async () => {
    const { tools } = registeredTools();
    const result = await tools.get("smart_save_memory").execute(
      "resolve-noref",
      { kind: "decision", status: "resolved", content: "noref resolve fact" },
      new AbortController().signal,
      () => { },
      context(),
    );
    expect(result.content[0].text).toContain("requires the fact's ref");
  });

  it("refuses a ref from the removed local graph without acting", async () => {
    const { tools } = registeredTools();
    const ref = "local:cg-0123456789abcdef01234567@0123456789abcdef01234567";
    const result = await tools.get("smart_save_memory").execute(
      "resolve-local-ref",
      { status: "resolved", ref },
      new AbortController().signal,
      () => { },
      context(),
    );
    expect(result.content[0].text).toContain("removed local graph");
    expect(result.details).toEqual({ ref });
  });

  it.each([
    ["{", "settings.json"],
    ["[]", "settings.json"],
    ['{"smartCompact":null}', "smartCompact"],
    ['{"semanticCompact":null}', "semanticCompact"],
    ['{"smartCompact":{"memoryBackend":"hindsigt"}}', "memoryBackend"],
    ['{"smartCompact":{"mnemopiDataDir":"relative"}}', "mnemopiDataDir"],
    ['{"smartCompact":{"memoryBackend":"hindsight","hindsightBaseUrl":"http://127.0.0.1:1","hindsightBankId":"test","hindsightApiKeyEnv":"bad key"}}', "hindsightApiKeyEnv"],
  ])("blocks memory before choosing a different destination: %s", async (raw, key) => {
    writeSmartCompactSettings({});
    fs.writeFileSync(path.join(home, ".pi", "agent", "settings.json"), raw);
    const { tools } = registeredTools();
    const confirmations: Array<{ title: string; message: string }> = [];
    const ctx = hostContext({ cwd: process.cwd(), approve: () => false, confirmations });
    const config = loadConfig();
    const ready = await describeMemoryBackendReadiness(config);
    expect(ready.ready).toBe(false);
    expect(ready.reason).toContain(key);
    if (config.memoryBackend === "hindsight") expect(resolveHindsightTarget(config)).toMatchObject({ ok: false });
    for (const [tool, args] of [
      ["smart_save_memory", { kind: "context", content: "local" }],
      ["smart_save_memory", { status: "resolved", ref: "invalid" }],
      ["smart_recall", { query: "local" }],
    ] as const) {
      const result = await tools.get(tool).execute("blocked", args, undefined, undefined, ctx);
      expect(result.content[0].text).toContain(key);
      expect(result.content[0].text).not.toContain("bad key");
    }
    expect(confirmations).toHaveLength(0);
  });

  it("keeps invalid inactive settings from blocking the selected store", async () => {
    writeSmartCompactSettings({ memoryBackend: "hindsight", hindsightBaseUrl: "https://h.example.com",
      hindsightBankId: "test", mnemopiDataDir: "relative" });
    expect(await describeMemoryBackendReadiness(loadConfig())).toMatchObject({ backend: "hindsight", ready: true });
    writeSmartCompactSettings({ memoryBackend: "mnemopi", hindsightApiKeyEnv: "bad key" });
    const confirmations: Array<{ title: string; message: string }> = [];
    const ctx = hostContext({ cwd: process.cwd(), approve: () => false, confirmations });
    await registeredTools().tools.get("smart_save_memory").execute("decline", { kind: "context", content: "test" }, undefined, undefined, ctx);
    expect(confirmations[0]?.message).toContain("Local Mnemopi");
  });

  it("fails closed for project memory save and recall from HOME or root", async () => {
    writeSmartCompactSettings({ memoryBackend: "mnemopi", toolLoading: "lazy" });
    const { tools } = registeredTools();
    for (const cwd of [home, path.parse(home).root]) {
      const ctx = context(true, cwd);
      const saved = await tools.get("smart_save_memory").execute(
        "unsafe-save",
        {
          kind: "context",
          content: "must not cross projects",
        },
        new AbortController().signal,
        () => { },
        ctx,
      );
      const recalled = await tools.get("smart_recall").execute(
        "unsafe-recall",
        {
          query: "cross projects",
        },
        new AbortController().signal,
        () => { },
        ctx,
      );
      expect(saved.content[0].text).toContain("run from a project directory");
      expect(recalled.content[0].text).toContain(
        "run from a project directory",
      );
    }
  });

  it.each(["hindsight", "mnemopi"])("refuses %s under a HOME git root before using any store", async memoryBackend => {
    writeSmartCompactSettings({ memoryBackend, hindsightBaseUrl: "http://127.0.0.1:1", hindsightBankId: "test" });
    expect(Bun.spawnSync(["git", "init", "--quiet", home]).exitCode).toBe(0);
    const cwd = path.join(home, "project");
    fs.mkdirSync(cwd);
    const ctx = context(false, cwd);
    const { tools } = registeredTools();
    const save = await tools.get("smart_save_memory").execute("s", { kind: "context", content: "local" }, undefined, undefined, ctx);
    const recall = await tools.get("smart_recall").execute("r", { query: "local" }, undefined, undefined, ctx);
    expect(save.content[0].text).toContain("run from a project directory");
    expect(recall.content[0].text).toContain("run from a project directory");
  });

  it("shows the full scrubbed content before an unapproved long memory write", async () => {
    writeSmartCompactSettings({ memoryBackend: "mnemopi", toolLoading: "lazy" });
    const { tools } = registeredTools();
    const content = "a".repeat(850) + " visible-confirmation-tail";
    let confirmation = "";
    const ctx = context();
    ctx.ui.confirm = async (_title: string, message: string) => {
      confirmation = message;
      return false;
    };

    const result = await tools.get("smart_save_memory").execute(
      "save-2",
      {
        kind: "context",
        content,
      },
      new AbortController().signal,
      () => { },
      ctx,
    );

    expect(confirmation).toContain(content);
    expect(confirmation).toContain("visible-confirmation-tail");
    expect(result.content[0].text).toContain("user did not approve");
  });

  it("refuses memory writes in a non-interactive host", async () => {
    const save = registeredTools().tools.get("smart_save_memory");
    const ctx = { ...context(), hasUI: false };
    const result = await save.execute(
      "save-3",
      { kind: "context", content: "fact" },
      new AbortController().signal,
      () => { },
      ctx,
    );
    expect(result.content[0].text).toContain("interactive host confirmation");
  });

});
