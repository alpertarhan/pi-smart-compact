import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import smartCompactExtension from "../src/index.ts";
import { contextGraphFile } from "../src/infra/paths.ts";
import { resetConfigCache } from "../src/utils/config.ts";

const originalHome = process.env.HOME;
let home = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-context-tools-"));
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function writeContextGraphSetting(enabled: boolean): void {
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ smartCompact: { contextGraphEnabled: enabled, toolLoading: "lazy" } }),
  );
  resetConfigCache();
}

function writeSmartCompactSettings(settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ smartCompact: settings }),
  );
  resetConfigCache();
}

function registeredTools(options?: {
  contextGraphEnabled?: boolean;
  activeTools?: string[];
}) {
  if (options?.contextGraphEnabled !== undefined) {
    writeContextGraphSetting(options.contextGraphEnabled);
  }
  const tools = new Map<string, any>();
  const active = new Set<string>(
    options?.activeTools ?? ["read", "smart_tools", "smart_recall", "smart_save_memory"],
  );
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  smartCompactExtension({
    registerCommand: () => { },
    registerTool: (definition: any) => tools.set(definition.name, definition),
    on: (event: string, handler: (...args: any[]) => unknown) => {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.clear();
      for (const name of names) active.add(name);
    },
  } as any);
  return { tools, active, handlers };
}


/** Mirrors the real lifecycle: register finishes, then session_start fires. */
function started(tools: ReturnType<typeof registeredTools>) {
  for (const handler of tools.handlers.get("session_start") ?? []) {
    handler({}, context());
  }
  return tools;
}

function context(approved = true, cwd = process.cwd()) {
  return {
    cwd,
    hasUI: true,
    getContextUsage: () => undefined,
    ui: {
      confirm: async (_title: string, _message: string) => approved,
      setStatus: () => { },
    },
    sessionManager: {
      getSessionId: () => "session-a",
      getBranch: () => [{ id: "branch-root" }, { id: "branch-head" }],
    },
  };
}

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
  it("loads memory on demand without creating a store and refuses disabled local memory", async () => {
    const disabled = started(registeredTools({ contextGraphEnabled: false }));
    await expect(disabled.tools.get("smart_tools").execute("load-disabled", { action: "load", group: "memory" }, undefined, undefined, context())).rejects.toThrow();
    expect([...disabled.active]).toEqual(["read", "smart_tools"]);
    expect(fs.existsSync(contextGraphFile())).toBe(false);

    const empty = started(registeredTools({ contextGraphEnabled: true }));
    expect([...empty.active]).toEqual(["read", "smart_tools"]);
    await empty.tools.get("smart_tools").execute("load-memory", { action: "load", group: "memory" }, undefined, undefined, context());
    expect([...empty.active]).toEqual(["read", "smart_tools", "smart_recall", "smart_save_memory"]);
    expect(fs.existsSync(contextGraphFile())).toBe(false);
  });

  it("keeps the host allowlist when loading memory after permission is enabled", async () => {
    const extension = started(registeredTools({
      contextGraphEnabled: false,
      activeTools: ["read", "smart_tools", "smart_save_memory"],
    }));
    expect([...extension.active]).toEqual(["read", "smart_tools"]);
    writeContextGraphSetting(true);
    for (const handler of extension.handlers.get("session_start") ?? []) handler({}, context());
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
