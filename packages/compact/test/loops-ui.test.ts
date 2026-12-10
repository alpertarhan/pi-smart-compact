import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { deriveProjectIdFromCwd } from "../../shared/src/utils/fingerprint.ts";
import { scopedCompactionStateFile } from "../../shared/src/infra/paths.ts";
import { VERSION } from "../../shared/src/constants.ts";
import { getKeybindings } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { showStatusList } from "../src/ui/status-list.ts";
import type { StatusData } from "../src/app/status-data.ts";
import { loadScopedCompactionState, saveCompactionState } from "../src/utils/state.ts";
import type { OpenLoop } from "../../shared/src/types.ts";

const loop: OpenLoop = {
  id: "loop-1", type: "follow-up", priority: "normal", status: "open",
  summary: "Finish authentication tests", files: ["src/auth.ts"],
};

describe("status list keys", () => {
  beforeAll(() => initTheme("dark", false));
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  function open() {
    let value = "";
    const changes: [string, string][] = [];
    const data: StatusData = {
      before: [{ title: "State", rows: [{ label: "Mode", value: "auto · trigger off" }] }],
      after: [],
      storageText: "",
      loops: {
        rows: () => [{ id: "loop-1", label: loop.summary, value, description: "Files: src/auth.ts", dismissed: value === "dismissed" }],
        change(id, change) {
          changes.push([id, change]);
          value = change === "pin" ? "pinned" : change === "dismiss" ? "dismissed" : "high";
          return true;
        },
      },
    };
    let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
    let close: () => void = () => {};
    const ctx = {
      ui: {
        notify: () => {},
        custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
          close = resolve;
          component = factory({ requestRender: () => {}, terminal: { rows: 24, columns: 80 } }, theme, getKeybindings(), resolve);
        }),
      },
    } as never;
    let reports = 0;
    const closed = showStatusList(ctx, data, () => { reports++; });
    return { component: () => component!, changes, closed, reports: () => reports, close: () => close() };
  }

  it("p, d and r persist at once and update the row in place", () => {
    const screen = open();
    expect(screen.component().render(80).join("\n")).toContain("Smart compact status");
    screen.component().handleInput("\x1b[B");
    screen.component().handleInput("p");
    expect(screen.component().render(80).join("\n")).toContain("pinned");
    screen.component().handleInput("r");
    screen.component().handleInput("d");
    expect(screen.changes).toEqual([["loop-1", "pin"], ["loop-1", "priority"], ["loop-1", "dismiss"]]);
    expect(screen.component().render(80).join("\n")).toContain("dismissed");
  });

  it("m closes the list and then writes the report; Esc closes without one", async () => {
    const withReport = open();
    withReport.component().handleInput("m");
    await withReport.closed;
    expect(withReport.reports()).toBe(1);

    const plain = open();
    plain.component().handleInput("\x1b");
    await plain.closed;
    expect(plain.reports()).toBe(0);
  });
});

describe("/smart-compact loops vs a state saved while the manager is open", () => {
  const originalHome = process.env.HOME;
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "loops-cmd-"));
    process.env.HOME = path.join(root, "home");
    fs.mkdirSync(path.join(root, "proj"), { recursive: true });
  });
  afterAll(() => {
    process.env.HOME = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps the compaction state committed during the UI wait", async () => {
    const cwd = path.join(root, "proj");
    const projectId = deriveProjectIdFromCwd(cwd)!;
    const scope = { schemaVersion: 2 as const, projectId, sessionId: "s-loops", branchHeadId: "H", branchAncestryIds: ["H"] };
    const state = (goal: string, updatedAt: number) => ({
      goal, decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [],
      unresolvedErrors: [], resolvedErrors: [], openLoops: [loop], topics: [], nextActions: [], criticalContext: [],
      sessionType: "implementation", compactionVersion: VERSION, updatedAt, scope,
    }) as never;
    expect(saveCompactionState(projectId, state("old goal", Date.now() - 5000))).toBe(true);

    let registered: { handler(args: string, ctx: unknown): Promise<void> } | undefined;
    registerSmartCompactCommand(
      { registerCommand: (_n: string, d: typeof registered) => { registered = d; } } as never,
      {} as never, // The loops action reads no dependency.
    );
    const answers = ["1. [open/normal] Finish authentication tests", "Resolve", "Done"];
    const ctx = {
      cwd, hasUI: true, mode: "tui", waitForIdle: async () => {},
      sessionManager: { getSessionId: () => "s-loops", getBranch: () => [{ id: "H" }] },
      modelRegistry: { getAvailable: () => [] },
      ui: {
        notify: () => {},
        select: async () => {
          const next = answers.shift();
          // A compaction commits at the same head while the manager is open.
          if (next === "Done") saveCompactionState(projectId, state("new goal", Date.now() + 1000));
          return next;
        },
      },
    };
    await registered!.handler("loops", ctx);
    const after = loadScopedCompactionState({ projectId, sessionId: "s-loops", branchHeadId: "H" }, ["H"]);
    expect(after?.loopOverrides?.[0]?.status).toBe("resolved");
    expect(after?.goal).toBe("new goal");
  });

  it("saves the overrides onto the copy loaded before the UI when the state file disappears meanwhile", async () => {
    const cwd = path.join(root, "proj");
    const projectId = deriveProjectIdFromCwd(cwd)!;
    const scope = { schemaVersion: 2 as const, projectId, sessionId: "s-fallback", branchHeadId: "H", branchAncestryIds: ["H"] };
    const state = {
      goal: "g", decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [],
      unresolvedErrors: [], resolvedErrors: [], openLoops: [loop], topics: [], nextActions: [], criticalContext: [],
      sessionType: "implementation", compactionVersion: VERSION, updatedAt: Date.now() - 5000, scope,
    } as never;
    expect(saveCompactionState(projectId, state)).toBe(true);

    let registered: { handler(args: string, ctx: unknown): Promise<void> } | undefined;
    registerSmartCompactCommand(
      { registerCommand: (_n: string, d: typeof registered) => { registered = d; } } as never,
      {} as never,
    );
    const answers = ["1. [open/normal] Finish authentication tests", "Resolve", "Done"];
    const ctx = {
      cwd, hasUI: true, mode: "tui", waitForIdle: async () => {},
      sessionManager: { getSessionId: () => "s-fallback", getBranch: () => [{ id: "H" }] },
      modelRegistry: { getAvailable: () => [] },
      ui: {
        notify: () => {},
        select: async () => {
          const next = answers.shift();
          if (next === "Done") {
            fs.rmSync(path.dirname(scopedCompactionStateFile(projectId, "s-fallback", "x")), { recursive: true, force: true });
          }
          return next;
        },
      },
    };
    await registered!.handler("loops", ctx);
    const after = loadScopedCompactionState({ projectId, sessionId: "s-fallback", branchHeadId: "H" }, ["H"]);
    expect(after?.loopOverrides?.[0]?.status).toBe("resolved");
    expect(after?.openLoops[0]?.status).toBe("resolved");
  });
});
