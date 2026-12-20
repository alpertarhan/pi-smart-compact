import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import * as files from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildStatus, formatStatusText } from "../src/app/status-data.ts";
import { deriveProjectIdFromCwd } from "../../shared/src/utils/fingerprint.ts";
import { metricsLogFile, scopedCompactionStateFile, sessionsDir, settingsFile } from "../../shared/src/infra/paths.ts";
import { resetConfigCache, writeGlobalConfigValue } from "../../shared/src/utils/config.ts";
import { VERSION } from "../../shared/src/constants.ts";
import { appendMetricsSnapshot } from "../src/utils/metrics-log.ts";
import { loadScopedCompactionState, saveCompactionState } from "../src/utils/state.ts";
import type { OpenLoop } from "../../shared/src/types.ts";
import { recordIssue, resetIssuesForTests } from "../../shared/src/utils/issues.ts";
import { fakeModel } from "./fixtures.ts";

const loop: OpenLoop = {
  id: "loop-1", type: "follow-up", priority: "normal", status: "open",
  summary: "Finish authentication tests", files: ["src/auth.ts"],
};

const MODEL = fakeModel("model", 100_000);
const originalHome = process.env.HOME;
let root = "";
let cwd = "";
let projectId = "";

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "status-"));
  process.env.HOME = path.join(root, "home");
  cwd = path.join(root, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  projectId = deriveProjectIdFromCwd(cwd)!;
});
afterAll(() => {
  process.env.HOME = originalHome;
  resetConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => resetConfigCache());
afterEach(() => fs.rmSync(settingsFile(), { force: true }));

function state(sessionId: string, goal: string, updatedAt: number) {
  const scope = { schemaVersion: 2 as const, projectId, sessionId, branchHeadId: "H", branchAncestryIds: ["H"] };
  return {
    goal, decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [],
    unresolvedErrors: [], resolvedErrors: [], openLoops: [loop], topics: [], nextActions: [], criticalContext: [],
    sessionType: "implementation", compactionVersion: VERSION, updatedAt, scope,
  } as never;
}

function context(sessionId: string) {
  return {
    cwd, hasUI: true, mode: "tui", model: MODEL,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [{ id: "H" }] },
    modelRegistry: { getAvailable: () => [MODEL], find: () => MODEL },
    getContextUsage: () => ({ tokens: 10, percent: 0.01, contextWindow: 100_000 }),
  } as never;
}

function deps(snapshot: Record<string, unknown> = {}) {
  return {
    policy: { snapshot: () => ({ autoTrigger: true, agentToolAccess: "inherit", agentToolEnabled: true, showStatus: true, ...snapshot }) },
  } as never;
}

const summaryDetails = { method: "eesv", profile: "balanced", totalMessages: 1, topics: [], readFiles: [], modifiedFiles: [] };

function reloadedContext(file: string, dir: string) {
  const manager = SessionManager.open(file, dir, cwd);
  // Older SDKs can exercise the bounded host path with a fixture count.
  if (!Reflect.has(manager, "getEntryCount")) {
    const count = manager.getEntries().length;
    Object.assign(manager, { getEntryCount: () => count });
  }
  const ctx = context(manager.getSessionId()) as Parameters<typeof buildStatus>[0];
  Object.assign(ctx, { sessionManager: manager });
  return ctx;
}

const rowsOf = (data: Awaited<ReturnType<typeof buildStatus>>, title: string) =>
  [...data.before, ...data.after].find((section) => section.title === title)?.rows ?? [];

describe("status data", () => {
  it("edits the block on this branch without writing it as a legacy snapshot", async () => {
    const ctx = context("block-status") as Parameters<typeof buildStatus>[0];
    const block = { v: 1, gen: 1, seq: 2, goal: null, cover: { from: "", to: "" }, entries: [
      { id: "i1", kind: "issue", origin: "model", text: "Totals mismatch", status: "open", ev: [], gen: 1, born: 1 },
    ] };
    Object.assign(ctx.sessionManager, { getBranch: () => [{ type: "compaction", id: "B", details: { engine: "block/1", block } }] });
    const loops = (await buildStatus(ctx, deps())).loops;
    expect(loops.rows()[0]?.label).toBe("Totals mismatch");
    expect(loops.change("i1", "pin")).toBe(true);
    expect((await buildStatus(ctx, deps())).loops.rows()[0]?.value).toContain("pinned");
    expect(loadScopedCompactionState({ projectId, sessionId: "block-status" }, ["B"])).toBeNull();
  });

  it("previews the auto mode and its configured budgets independently of the trigger", async () => {
    const ctx = context("s-mode") as Parameters<typeof buildStatus>[0];
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    await writeGlobalConfigValue("profiles.aggressive.summaryBudgetTokens", 3500);
    ctx.getContextUsage = () => ({ tokens: 80_000, contextWindow: 100_000, percent: 85 });
    const fast = await buildStatus(ctx, deps({ autoTrigger: false }));
    expect(await fast.metrics()).toContain("Mode: auto → fast · 3,500 summary / 10,000 recent tokens");
    ctx.getContextUsage = () => ({ tokens: 80_000, contextWindow: 100_000, percent: 84.99 });
    expect(await (await buildStatus(ctx, deps())).metrics()).toContain("Mode: auto → balanced · 6,000 summary / 20,000 recent tokens");
  });

  it("labels the auto mode budgets as presets when retention adapts to a large window", async () => {
    const ctx = context("s-large-window") as Parameters<typeof buildStatus>[0];
    Object.assign(ctx, { model: fakeModel("model", 1_000_000) });
    ctx.getContextUsage = () => ({ tokens: 210_000, contextWindow: 1_000_000, percent: 21 });
    const status = await buildStatus(ctx, deps());
    const mode = (await status.metrics()).split("\n").find(line => line.startsWith("Mode: auto"));
    expect(mode).toContain("fast · 3,000 summary / 10,000 recent tokens (profile presets; actual retention varies)");
    expect(mode).toContain("manual target: 20,000 recent tokens");
    const small = await buildStatus(context("s-small-window"), deps());
    expect(await small.metrics()).not.toContain("manual target:");
  });

  it("names the mode and the trigger, then the agent tool in its three states", async () => {
    const on = await buildStatus(context("s-state"), deps());
    expect(rowsOf(on, "State")[0]?.value).toBe("auto · When idle");
    expect(rowsOf(on, "Agent tool")).toEqual([{ label: "Agent tool", value: "available" }]);

    const off = await buildStatus(context("s-state"), deps({ autoTrigger: false, agentToolEnabled: false, agentToolAccess: "disabled" }));
    expect(rowsOf(off, "State")[0]?.value).toBe("auto · trigger off");
    expect(rowsOf(off, "Agent tool")[0]?.value).toBe("hidden · Agent can compact is off in Settings");

    const eager = await buildStatus(context("s-state"), deps({ agentToolEnabled: false }));
    expect(rowsOf(eager, "Agent tool")[0]?.value).toBe("hidden · Pi's /tools does not include smart_compact");

    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    await writeGlobalConfigValue("toolLoading", "lazy");
    const lazy = await buildStatus(context("s-state"), deps({ agentToolEnabled: false }));
    expect(rowsOf(lazy, "Agent tool")[0]?.value).toBe("on-demand · the loader offers it when a compaction is due");
  });

  it("lists the open loops with files and state, and a pin, a dismissal and a priority persist", async () => {
    expect(saveCompactionState(projectId, state("s-loops", "g", Date.now() - 5000))).toBe(true);
    const data = await buildStatus(context("s-loops"), deps());
    expect(data.loops.rows()).toEqual([
      { id: "loop-1", label: "Finish authentication tests", value: "", description: "Files: src/auth.ts", dismissed: false },
    ]);

    expect(data.loops.change("loop-1", "pin")).toBe(true);
    expect(data.loops.rows()[0]?.value).toBe("pinned");
    expect(data.loops.change("loop-1", "priority")).toBe(true);
    expect(data.loops.rows()[0]?.value).toBe("pinned · high");
    expect(data.loops.change("loop-1", "dismiss")).toBe(true);
    expect(data.loops.rows()[0]).toMatchObject({ dismissed: true, value: "dismissed" });

    const saved = loadScopedCompactionState({ projectId, sessionId: "s-loops", branchHeadId: "H" }, ["H"]);
    expect(saved?.loopOverrides?.[0]).toMatchObject({ pinned: true, priority: "high", status: "resolved" });

    expect(data.loops.change("loop-1", "dismiss")).toBe(true);
    expect(data.loops.rows()[0]?.dismissed).toBe(false);
  });

  it("keeps a compaction committed while the list was open, and survives a vanished state file", async () => {
    expect(saveCompactionState(projectId, state("s-race", "old goal", Date.now() - 5000))).toBe(true);
    const data = await buildStatus(context("s-race"), deps());
    expect(saveCompactionState(projectId, state("s-race", "new goal", Date.now() + 1000))).toBe(true);
    expect(data.loops.change("loop-1", "pin")).toBe(true);
    const after = loadScopedCompactionState({ projectId, sessionId: "s-race", branchHeadId: "H" }, ["H"]);
    expect(after?.goal).toBe("new goal");
    expect(after?.loopOverrides?.[0]?.pinned).toBe(true);

    expect(saveCompactionState(projectId, state("s-gone", "g", Date.now() - 5000))).toBe(true);
    const gone = await buildStatus(context("s-gone"), deps());
    fs.rmSync(path.dirname(scopedCompactionStateFile(projectId, "s-gone", "x")), { recursive: true, force: true });
    expect(gone.loops.change("loop-1", "dismiss")).toBe(true);
    const fallback = loadScopedCompactionState({ projectId, sessionId: "s-gone", branchHeadId: "H" }, ["H"]);
    expect(fallback?.openLoops[0]?.status).toBe("resolved");
  });

  it("has no loops without a saved state", async () => {
    const data = await buildStatus(context("s-none"), deps());
    expect(data.loops.rows()).toEqual([]);
  });

  it("counts applied summaries across sibling branches after reload, not just the global metrics tail", async () => {
    const dir = path.join(root, "summary-sessions");
    const session = SessionManager.create(cwd, dir);
    const sessionId = session.getSessionId();
    const start = session.appendMessage({ role: "user", content: "Start", timestamp: 1 });
    const details = summaryDetails;
    const rows: string[] = [];
    function apply(summarySource: string, count: number) {
      for (let i = 0; i < count; i++) {
        const runId = "summary-" + rows.length;
        const engine = summarySource === "zero-call" ? undefined : "block/1";
        session.appendCompaction("Summary", start, 100, { ...details, runId, summarySource, engine }, true);
        rows.push(JSON.stringify({ sessionId, runId, summarySource, status: "success" }));
      }
    }
    apply("zero-call", 1);
    apply("llm", 7);
    apply("fallback", 2);
    session.branch(start);
    rows.push(...Array(129).fill(JSON.stringify({ sessionId: "other", status: "success", method: "eesv" })));
    apply("llm", 49);
    apply("fallback", 22);
    session.appendCompaction("Foreign", start, 100, { runId: "other-extension", method: "eesv", summarySource: "llm" }, true);
    session.appendCompaction("Native", start, 100, { ...details, runId: "native-run", summarySource: "llm" }, false);
    fs.mkdirSync(path.dirname(metricsLogFile()), { recursive: true });
    fs.writeFileSync(metricsLogFile(), rows.join("\n") + "\n");
    const file = session.getSessionFile()!;
    const ctx = reloadedContext(file, dir);
    const report = await (await buildStatus(ctx, deps())).metrics();
    expect(report).toContain("LLM summaries 56/80 (24 deterministic fallback) · 1 zero-call by plan this session (applied runs)");
    expect(report).not.toContain("Recent records only: LLM summaries");

    const fork = SessionManager.forkFrom(file, cwd, dir);
    Object.assign(ctx, { sessionManager: fork });
    await appendMetricsSnapshot(fork.getSessionId(), { status: "success", method: "heuristic" } as never);
    expect(await (await buildStatus(ctx, deps())).metrics()).toContain("Recent records only: LLM summaries 0/1 (1 deterministic fallback) this session (applied runs)");
  });

  it.each(["fallback", undefined])("counts legacy summaries after reload only with a known source: %s", async summarySource => {
    const dir = path.join(root, "summary-legacy-" + summarySource);
    const session = SessionManager.create(cwd, dir);
    const start = session.appendMessage({ role: "user", content: "Start", timestamp: 1 });
    const modern = { ...summaryDetails, runId: "modern-run", summarySource: "llm" };
    session.appendCompaction("Legacy", start, 100, { ...summaryDetails, summarySource }, true);
    session.appendCompaction("Modern", start, 100, modern, true);
    session.appendCompaction("Foreign", start, 100, { ...summaryDetails, engine: "foreign/1", summarySource: "llm" }, true);
    session.appendCompaction("Native", start, 100, { ...summaryDetails, method: "native", summarySource: "llm" }, true);
    session.appendCompaction("Non-hook", start, 100, { ...summaryDetails, summarySource: "llm" }, false);
    session.appendCompaction("Malformed", start, 100, { ...summaryDetails, method: "magic", summarySource: "llm" }, true);
    const id = session.getSessionId();
    await appendMetricsSnapshot(id, { status: "success", method: "eesv" } as never);
    await appendMetricsSnapshot(id, { status: "success", ...modern } as never);
    const ctx = reloadedContext(session.getSessionFile()!, dir);
    const report = await (await buildStatus(ctx, deps())).metrics();
    if (summarySource) {
      expect(report).toContain("LLM summaries 1/2 (1 deterministic fallback) this session (applied runs)");
      expect(report).not.toContain("Recent records only: LLM summaries");
    } else {
      expect(report).toContain("Recent records only: LLM summaries 2/2 this session (applied runs)");
    }
  });

  it("labels recent counts without copying oversized sessions or relying on a count API", async () => {
    const ctx = context("s-limited") as Parameters<typeof buildStatus>[0];
    await appendMetricsSnapshot("s-limited", { status: "success", method: "eesv" } as never);
    let reads = 0;
    Object.assign(ctx.sessionManager, {
      getHeader: () => ({ id: "s-limited" }), getSessionFile: () => "limited.jsonl",
      getEntries: () => { reads++; return []; },
    });
    for (const getEntryCount of [undefined, () => 1_000_000]) {
      Object.assign(ctx.sessionManager, { getEntryCount });
      expect(await (await buildStatus(ctx, deps())).metrics()).toContain("Recent records only: LLM summaries 1/1 this session");
    }
    expect(reads).toBe(0);
  });

  it("shows this session's last five runs, newest first", async () => {
    for (let index = 0; index < 7; index++) {
      await appendMetricsSnapshot("s-runs", { status: "success", tokensBefore: 10_000 + index, tokensSaved: 4_000, durationMs: 1500 } as never);
    }
    await appendMetricsSnapshot("other", { status: "error", tokensBefore: 1, durationMs: 1 } as never);
    const rows = rowsOf(await buildStatus(context("s-runs"), deps()), "Last runs");
    expect(rows).toHaveLength(5);
    expect(rows[0]?.value).toBe("success · 10,006 → 6,006 tokens · 1.5s");
    expect(rows.every((row) => !row.value.startsWith("error"))).toBe(true);
  });

  it("does not open session files for Status or Metrics; only Storage scans them", async () => {
    const file = path.join(sessionsDir(), "status-probe.jsonl");
    fs.mkdirSync(sessionsDir(), { recursive: true });
    fs.writeFileSync(file, '{"type":"session","id":"probe"}\n');
    const open = spyOn(files, "open");
    const scans = () => open.mock.calls.filter(([name]) => name === file).length;
    try {
      const data = await buildStatus(context("s-lazy"), deps());
      expect(scans()).toBe(0);
      await data.metrics();
      expect(scans()).toBe(0);
      expect((await data.storage()).text).toContain("1 session file");
      expect(scans()).toBe(1);
    } finally {
      open.mockRestore();
      fs.unlinkSync(file);
    }
  });

  it("reads backups with their retention, the cache and the session files as rows", async () => {
    const data = await buildStatus(context("s-storage"), deps());
    const { rows } = await data.storage();
    expect(rows.map((row) => row.label)).toEqual(["Backups", "Cache", "Session files"]);
    expect(rows[0]?.value).toBe("0 · keeps up to 20 files for 14 days");
    expect(rows[1]?.value).toBe("pruned after 7 days");
  });

  it("prints every section as text, then the metrics report and the storage inventory", async () => {
    const data = await buildStatus(context("s-text"), deps());
    const text = await formatStatusText(data);
    for (const title of ["State", "Agent tool", "Open issues", "Recent issues", "Last runs", "Storage"]) {
      expect(text).toContain(title);
    }
    expect(text).toContain("Smart Compact storage — read-only");
  });

  it("shows passive wrap-up counts only in the human TUI runtime details", async () => {
    const runtime = { running: false, preparation: "idle", paused: false,
      research: { eligible: 3, continued: 2, rewinds: 1, compactions: 1, laterTurns: 4 } };
    const options = Object.assign(deps(), { getRuntimeState: () => runtime });
    const ctx = context("pilot") as Parameters<typeof buildStatus>[0];
    const data = await buildStatus(ctx, options);
    expect(JSON.stringify(data.before)).not.toContain("wrap-up");
    expect(await data.metrics()).toMatch(/wrap-up.*this session since.*84%.*3 eligible.*2 next.*1 confirmed rewind.*1 applied compaction.*4 later completed turns/i);
    const other = await buildStatus({ ...ctx, mode: "rpc" }, options);
    expect(await other.metrics()).not.toContain("wrap-up");
  });

  it("puts the effective state and every recent issue into the m report, while the list keeps five", async () => {
    resetIssuesForTests();
    for (let index = 1; index <= 7; index++) recordIssue({ key: "k" + index, message: "issue number " + index });
    const data = await buildStatus(context("s-report"), deps());
    const report = await data.metrics();
    expect(report).toContain("Effective state — local evidence only");
    expect(report).toContain("Summary output:");
    expect(report).toContain("issue number 2");
    expect(report).not.toContain("Smart Compact storage — read-only");
    expect((await data.storage()).text).toContain("Smart Compact storage — read-only");
    expect(rowsOf(data, "Recent issues")).toHaveLength(5);
    resetIssuesForTests();
  });
});
