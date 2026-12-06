import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { deriveProjectIdFromCwd } from "../packages/shared/src/utils/fingerprint.ts";
import { scopedCompactionStateFile } from "../packages/shared/src/infra/paths.ts";
import { VERSION } from "../packages/shared/src/constants.ts";
import { showOpenLoopsUI } from "../src/ui/open-loops-overlay.ts";
import { applyLoopOverrides, loadScopedCompactionState, saveCompactionState } from "../src/utils/state.ts";
import type { OpenLoop } from "../packages/shared/src/types.ts";

const loop: OpenLoop = {
  id: "loop-1", type: "follow-up", priority: "normal", status: "open",
  summary: "Finish authentication tests", files: ["src/auth.ts"],
};

describe("showOpenLoopsUI", () => {
  it("persists a resolve action through a typed override", async () => {
    const answers = ["1. [open/normal] Finish authentication tests", "Resolve", "Done"];
    const ctx = { ui: { select: async () => answers.shift() } } as any;
    const overrides = await showOpenLoopsUI(ctx, [loop], []);
    expect(overrides).not.toBeNull();
    expect(applyLoopOverrides([loop], overrides!)[0].status).toBe("resolved");
  });

  it("supports pinning a loop", async () => {
    const answers = ["1. [open/normal] Finish authentication tests", "Pin", "Done"];
    const ctx = { ui: { select: async () => answers.shift() } } as any;
    const overrides = await showOpenLoopsUI(ctx, [loop], []);
    expect(overrides?.[0].pinned).toBe(true);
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
