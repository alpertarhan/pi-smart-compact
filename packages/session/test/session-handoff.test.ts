import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import smartCompactExtension from "../../../src/index.ts";
import sessionExtension from "../src/extension.ts";
import memoryExtension from "../../memory/src/extension.ts";
import { HANDOFF_MAX_CHARS } from "../../shared/src/constants.ts";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_SUMMARY_LIMIT, listAnchors, resolveAnchorTarget } from "../../shared/src/app/navigation-data.ts";
import { buildHandoff, collectHandoffSources, type CompactStateReader, type HandoffSources } from "../src/app/session-handoff.ts";
import type { CompactionState } from "../../shared/src/types.ts";
import { resetConfigCache, writeGlobalConfigValue } from "../../shared/src/utils/config.ts";
import { resetIssuesForTests } from "../../shared/src/utils/issues.ts";
import { deriveProjectIdFromCwd } from "../../shared/src/utils/fingerprint.ts";
import { branchBlockState } from "../../compact/src/engine/plan.ts";
import { isCompactionStateRecord, loadScopedCompactionState, paddedOverrideState, renderContinuityCapsule, saveCompactionState } from "../../compact/src/utils/state.ts";

const reader: CompactStateReader = { branchBlockState, loadScoped: loadScopedCompactionState, renderCapsule: renderContinuityCapsule, isStateRecord: isCompactionStateRecord };
const previousHome = process.env.HOME;
let home: string;
let cwd: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-handoff-"));
  cwd = path.join(home, "project");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  process.env.HOME = home;
  resetConfigCache();
  // The command flushes the process-wide issue queue into ctx.ui.notify.
  resetIssuesForTests();
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  resetConfigCache();
  fs.rmSync(home, { recursive: true, force: true });
});

function state(goal: string, partial: Partial<CompactionState> = {}): CompactionState {
  return {
    goal, decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [],
    unresolvedErrors: [], resolvedErrors: [], openLoops: [], topics: [], nextActions: [],
    criticalContext: [], sessionType: "implementation", compactionVersion: "test", updatedAt: Date.now(),
    ...partial,
  };
}

function sources(partial: Partial<HandoffSources> = {}): HandoffSources {
  return {
    anchor: { name: "reviewed", summary: "ANCHOR_FACT_913\nNext validate flags." },
    ledger: "## Continuity Ledger\n- Goal: Ship the handoff",
    pinPaths: ["src/keep.ts"],
    recall: { query: "continue parser", text: "MEMORY_FACT_71" },
    lineage: { sessionId: "0123456789abcdef", branchHeadId: "head", cwd: "/work/project", when: "2026-09-28T00:00:00.000Z" },
    note: "continue parser",
    ...partial,
  };
}

const scrubber = () => new SecretScrubber(true, false);

function withAnchor(sm: SessionManager, summary = "ANCHOR_FACT_913\nNext validate flags."): string {
  const userId = sm.appendMessage({ role: "user", content: "Completed work before the anchor.", timestamp: 1 });
  sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, `Anchor: reviewed\n\n${summary}`, true, { anchor: { name: "reviewed", summary, targetId: userId } });
  return userId;
}

describe("buildHandoff", () => {
  it("orders sections, omits absent ones and is deterministic", () => {
    const full = buildHandoff(sources(), scrubber());
    expect(full.content.startsWith("Handoff from session 0123456789abcdef (/work/project, 2026-09-28T00:00:00.000Z).")).toBe(true);
    const order = ["## Note", "## Last anchor: reviewed", "## Continuity Ledger", "## Always-kept files", "## Memory recall", "## Earlier evidence"]
      .map(heading => full.content.indexOf(heading));
    expect(order.every(index => index > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(full.content).toContain("Query: continue parser\n\nMEMORY_FACT_71");
    expect(full.content).toContain("Raw history stays in session 0123456789abcdef; `smart_context action=search scope=lineage` and `read` reach its archived evidence from here");
    expect(full.name).toBe("handoff-01234567");
    expect(full.summary).toBe("ANCHOR_FACT_913\nNext validate flags.");
    expect(buildHandoff(sources(), scrubber())).toEqual(full);

    const sparse = buildHandoff(sources({ anchor: undefined, ledger: undefined, pinPaths: [], note: undefined }), scrubber());
    for (const heading of ["## Note", "## Last anchor", "## Continuity Ledger", "## Always-kept files"]) expect(sparse.content).not.toContain(heading);
    expect(sparse.content).toContain("## Memory recall");
    expect(sparse.content).not.toContain("[truncated]");
  });

  it("redacts secrets in the seed and the anchor summary", () => {
    const key = "sk-ant-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const handoff = buildHandoff(sources({ anchor: { name: "reviewed", summary: `Deploy with ${key}` } }), scrubber());
    expect(handoff.content).not.toContain(key);
    expect(handoff.summary).not.toContain(key);
    expect(handoff.content).toContain("## Last anchor: reviewed\nDeploy with ");
  });

  it("cuts recall before the ledger and keeps the header", () => {
    const ledger = "## Continuity Ledger\n" + "- Goal: keep ledger line\n".repeat(400);
    const handoff = buildHandoff(sources({ ledger, recall: { query: "q", text: "recall line\n".repeat(900) } }), scrubber());
    expect(handoff.content.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(handoff.content.startsWith("Handoff from session 0123456789abcdef")).toBe(true);
    expect(handoff.content).toContain(ledger.trim());
    expect(handoff.content).toContain("## Last anchor: reviewed\nANCHOR_FACT_913");
    expect(handoff.content).toMatch(/## Memory recall\n[\s\S]*recall line\n\[truncated\]\n\n## Earlier evidence/);
  });

  it("cuts a bounded capsule between ledger lines rather than dropping a rule's condition", () => {
    const rule = "Deploy ".padEnd(1_500, "x") + " staging-only.";
    const ledger = renderContinuityCapsule(state("Verify release", {
      constraints: [{ id: "c1", text: rule, category: "requirement", confidence: 1 }],
    }));
    const handoff = buildHandoff(sources({
      ledger, pinPaths: [], recall: undefined, anchor: undefined, note: "n".repeat(HANDOFF_MAX_CHARS - 600),
    }), scrubber());
    expect(handoff.content.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(handoff.content.split("## Continuity Ledger\n")[1]?.split("\n\n")[0]).toBe("- Goal: Verify release\n[truncated]");
    expect(handoff.content).toContain("## Earlier evidence");
  });

  it("cuts the seed before a multiline anchor rule when the ledger no longer fits", () => {
    const prefix = "## Constraints & Preferences\n- Keep logs. [c1]";
    const summary = prefix + "\n- You may publish.\n" + "Check first. ".repeat(100) + "Only to staging. [c2]";
    const handoff = buildHandoff(sources({
      anchor: { name: "reviewed", summary }, note: "n".repeat(HANDOFF_MAX_CHARS - 900),
      pinPaths: [], recall: undefined,
    }), scrubber());
    expect(handoff.content.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(handoff.content).not.toContain("## Continuity Ledger");
    expect(handoff.content.includes("You may publish.")).toBe(false);
    expect(handoff.content).toContain("## Last anchor: reviewed\n" + prefix + "\n[truncated]\n\n## Earlier evidence");
    expect(handoff.summary).toBe(summary);
  });

  it("bounds the saved handoff summary separately without splitting a decision", () => {
    const summary = "## Key Decisions\n- Model: Verify. [d1]\n- User: You may publish. " + "Check first. ".repeat(940) + "Only to staging. [d2]";
    const handoff = buildHandoff(sources({ anchor: { name: "reviewed", summary } }), scrubber());
    expect(handoff.content.includes(summary)).toBe(true);
    expect(handoff.summary.length).toBeLessThanOrEqual(ANCHOR_SUMMARY_LIMIT);
    expect(handoff.summary).toBe("## Key Decisions\n- Model: Verify. [d1]\n[truncated]");
  });

  it.each([
    ["plain continuation", "- You may publish.\nOnly to staging."],
    ["adjacent bullets", "- You may publish.\n- Only to staging."],
    ["heading", "## You may publish.\nOnly to staging."],
  ])("keeps a conditional note out of a short preview: %s", (_, rule) => {
    const note = "Check first.\n".repeat(7) + rule;
    const handoff = buildHandoff(sources({ anchor: undefined, ledger: undefined, note }), scrubber());
    expect(handoff.content).toContain(note);
    expect(handoff.summary).not.toContain("You may publish.");
    expect(handoff.summary).toEndWith("[truncated]");
  });

  it.each([
    ["note", "bullet"], ["anchor", "bullet"],
    ["note", "heading"], ["anchor", "heading"],
  ])("omits an oversized manual %s rather than cutting at a %s", (key, boundary) => {
    const continuation = boundary === "bullet" ? "- " : "## Scope\n";
    const message = "- You may publish.\n" + continuation + "Check first. ".repeat(1_250) + "Only to staging.";
    const handoff = buildHandoff(sources({
      note: key === "note" ? message : undefined,
      anchor: key === "anchor" ? { name: "manual", summary: message } : undefined,
      ledger: undefined, pinPaths: [], recall: undefined,
    }), scrubber());
    expect(handoff.content.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(handoff.content).toContain(key === "note" ? "## Note\n[truncated]" : "## Last anchor: manual\n[truncated]");
    expect(handoff.content).toContain("## Earlier evidence");
    expect(handoff.summary.length).toBeLessThanOrEqual(ANCHOR_SUMMARY_LIMIT);
    expect(handoff.summary).not.toContain("You may publish.");
    expect(handoff.summary).toContain("[truncated]");
  });

  it("keeps a complete note when the next section exceeds the preview line limit", () => {
    const note = "Review the build.\nOnly use staging.";
    const handoff = buildHandoff(sources({ anchor: undefined, ledger: undefined, note, pinPaths: Array(12).fill("file") }), scrubber());
    expect(handoff.summary).toContain("## Note\n" + note);
    expect(handoff.summary.split("\n").length).toBeLessThanOrEqual(12);
    expect(handoff.summary).toEndWith("[truncated]");
  });

  it("keeps complete ledger records in a bounded fallback preview", () => {
    const ledger = "## Continuity Ledger\n" + "- Constraint: Keep logs.\n".repeat(15);
    const handoff = buildHandoff(sources({ anchor: undefined, ledger }), scrubber());
    expect(handoff.summary).toEndWith("- Constraint: Keep logs.\n[truncated]");
    expect(handoff.summary.split("\n").length).toBeLessThanOrEqual(12);
  });

  it("drops recall, then cuts the ledger, never the anchor", () => {
    const ledger = "## Continuity Ledger\n" + "- Goal: keep ledger line\n".repeat(700);
    const handoff = buildHandoff(sources({ ledger, recall: { query: "q", text: "recall line\n".repeat(400) } }), scrubber());
    expect(handoff.content.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(handoff.content).not.toContain("## Memory recall");
    // Pinned paths stay in config for the new session, so they go before the ledger.
    expect(handoff.content).not.toContain("## Always-kept files");
    expect(handoff.content).toMatch(/- Goal: keep[^\n]*\n\[truncated\]\n\n## Earlier evidence/);
    expect(handoff.content).toContain("## Last anchor: reviewed\nANCHOR_FACT_913\nNext validate flags.");
    expect(handoff.content.endsWith("\n\n[truncated]")).toBe(true);
  });
});

describe("collectHandoffSources", () => {
  it("attributes block decisions without relaying peers or inventing user evidence", async () => {
    const sm = SessionManager.inMemory(cwd);
    const id = sm.appendMessage({ role: "user", content: "Keep the driver", timestamp: 1 });
    const decision = { kind: "decision", status: "open", ev: [id], gen: 1, born: 1 };
    const block = { v: 1, gen: 1, seq: 6, goal: null, cover: { from: id, to: id }, entries: [
      { ...decision, id: "d1", origin: "user", wholeTurnId: id, text: "Keep the driver" },
      { ...decision, id: "d2", origin: "model", text: "Test on startup" },
      { ...decision, id: "d3", origin: "peer", text: "Replace the driver" },
      { ...decision, id: "d4", origin: "user", text: "Old decision", ev: [] },
      { ...decision, id: "d5", origin: "user", text: "Keep" },
    ] };
    sm.appendCompaction("current", id, 1000, { engine: "block/1", block });
    const { ledger } = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader });
    expect(ledger?.split("\n")).toEqual([
      "## Continuity Ledger",
      "- Decision: Keep",
      "- Decision: Old decision",
      "- Decision: Model: Test on startup",
      "- Decision: User: Keep the driver",
    ]);
  });

  it.each(["context_edit", "compaction"])("does not seed or save a synthetic anchor invalidated by %s", async boundary => {
    const sm = SessionManager.inMemory(cwd);
    const text = "Publish to production.";
    const id = sm.appendMessage({ role: "user", content: text, timestamp: 1 });
    const block = { v: 1, gen: 1, seq: 2, goal: "Release", cover: { from: id, to: id }, entries: [
      { id: "d1", kind: "decision", origin: "user", text, status: "open", ev: [id], wholeTurnId: id, gen: 1, born: 1 },
    ] };
    const targetId = sm.appendCompaction(text, id, 1000, { engine: "block/1", block });
    const anchor = { name: "compaction: Release", summary: text, synthetic: true, targetId };
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "Anchor", true, { anchor });
    const read = () => collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader });
    expect((await read()).anchor?.summary).toBe(text);
    if (boundary === "compaction") sm.appendCompaction("Hold.", id, 1000, { compactionState: state("Hold.") });
    else {
      const branch = sm.getBranch();
      const edit = { type: "context_edit", id: "edit", targetId: id, replacement: { content: "Staging only." } };
      sm.getBranch = () => [...branch, edit] as typeof branch;
    }
    const sources = await read();
    const handoff = buildHandoff(sources, scrubber());
    expect(handoff.content).not.toContain(text);
    expect(handoff.summary).not.toContain(text);
    expect(sources.recall?.query).not.toContain("compaction:");
    if (boundary === "context_edit") expect(handoff.content).toContain("Decision withheld");
  });

  it("looks past a stale synthetic anchor to the latest manual one", async () => {
    const sm = SessionManager.inMemory(cwd);
    const id = sm.appendMessage({ role: "user", content: "Check release", timestamp: 1 });
    const manual = { name: "Release", summary: "Confirm checks", targetId: id };
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "Anchor", true, { anchor: manual });
    const targetId = sm.appendCompaction("Release", id, 1000);
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "Anchor", true, {
      anchor: { name: "Generated", summary: "Publish now", targetId, synthetic: true },
    });
    const branch = sm.getBranch();
    sm.getBranch = () => [...branch, { type: "context_edit", id: "edit", targetId: id, replacement: null }] as typeof branch;
    const sources = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, {});
    expect(sources.anchor).toEqual({ name: manual.name, summary: manual.summary });
    expect(sources.recall?.query).toBe("Release Confirm checks");
  });

  it.each([
    ["publish to production.", true],
    ["publish to production.", false],
    ["Next step: publish to production.", false],
  ] as const)("withholds a revoked goal from %s (decision: %s)", async (text, decision) => {
    const sm = SessionManager.inMemory(cwd);
    const id = sm.appendMessage({ role: "user", content: text, timestamp: 1 });
    const block = { v: 1, gen: 1, seq: 2, goal: "Publish to Production", cover: { from: id, to: id }, entries: decision ? [
      { id: "d1", kind: "decision", origin: "user", text, status: "open", ev: [id], wholeTurnId: id, gen: 1, born: 1 },
    ] : [] };
    sm.appendCompaction("Release", id, 1000, { engine: "block/1", block });
    const branch = sm.getBranch();
    const edit = { type: "context_edit", id: "edit", targetId: id, replacement: { content: "Do not publish to production." } };
    sm.getBranch = () => [...branch, edit] as typeof branch;
    const sources = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader });
    expect(sources.recall?.query).toBeUndefined();
    expect(buildHandoff(sources, scrubber()).content).not.toContain(block.goal);
  });

  it("keeps a separate release goal when an edit only mentions a longer identifier", async () => {
    const sm = SessionManager.inMemory(cwd);
    const goal = "Ship release 1";
    const keep = sm.appendMessage({ role: "user", content: goal, timestamp: 1 });
    const id = sm.appendMessage({ role: "user", content: "Next: ship release 10.", timestamp: 2 });
    const block = { v: 1, gen: 1, seq: 1, goal, cover: { from: keep, to: id }, entries: [] };
    sm.appendCompaction("Release", id, 1000, { engine: "block/1", block });
    const branch = sm.getBranch();
    const edit = { type: "context_edit", id: "edit", targetId: id, replacement: null };
    sm.getBranch = () => [...branch, edit] as typeof branch;
    const sources = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader });
    expect(sources.recall?.query).toBe(goal);
    expect(sources.ledger).toContain(goal);
  });

  it("does not use a revoked user goal as a recall query or a handoff seed", async () => {
    const sm = SessionManager.inMemory(cwd);
    const text = "Publish to production.";
    const id = sm.appendMessage({ role: "user", content: text, timestamp: 1 });
    const block = { v: 1, gen: 1, seq: 1, goal: text, cover: { from: id, to: id }, entries: [] };
    sm.appendCompaction(text, id, 1000, { engine: "block/1", block });
    const branch = sm.getBranch();
    sm.getBranch = () => [...branch, { type: "context_edit", id: "edit", targetId: id, replacement: null }] as typeof branch;
    const sources = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader });
    expect(sources.recall?.query).toBeUndefined();
    expect(buildHandoff(sources, scrubber()).content).not.toContain(text);
  });

  it("uses the latest readable branch state for both the ledger and recall across engine switches", async () => {
    const sm = SessionManager.inMemory(cwd);
    const id = sm.appendMessage({ role: "user", content: "work", timestamp: 1 });
    const read = () => collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { state: reader, recall: async query => query });
    sm.appendCompaction("legacy", id, 1000, { compactionState: state("January.csv") });
    const block = { v: 1, gen: 1, seq: 3, goal: "March.csv", cover: { from: id, to: id }, entries: [
      { id: "i1", kind: "issue", origin: "model", text: "Totals mismatch", status: "open", ev: [id], gen: 1, born: 1 },
      { id: "c2", kind: "constraint", origin: "peer", text: "Send results", status: "open", ev: [id], gen: 1, born: 1 },
    ] };
    sm.appendCompaction("current", id, 1000, { engine: "block/1", block });
    sm.appendCompaction("damaged", id, 1000, { engine: "block/1", block: { ...block, seq: 1 } });
    const latest = await read();
    expect(latest.recall?.query).toBe("March.csv");
    expect(latest.ledger).toContain("Open loop: Totals mismatch");
    expect(latest.ledger).not.toContain("Constraint: Send results");

    const projectId = deriveProjectIdFromCwd(cwd)!;
    const scope = { schemaVersion: 3 as const, projectId, sessionId: sm.getSessionId(), branchHeadId: sm.getLeafId()! };
    const dismissed = paddedOverrideState(scope, [{ id: "i1", summaryKey: "totals mismatch", status: "resolved" }]);
    expect(saveCompactionState(projectId, dismissed)).toBe(true);
    expect((await read()).ledger).toBe("## Continuity Ledger\n- Goal: March.csv");
    expect(block.entries[0].status).toBe("open");
    sm.appendCompaction("legacy again", id, 1000, { compactionState: state("April.csv") });
    expect((await read()).recall?.query).toBe("April.csv");
  });

  it("reads the branch anchor and the last Smart Compact ledger; the note drives recall", async () => {
    const sm = SessionManager.inMemory(cwd);
    const userId = withAnchor(sm);
    sm.appendCompaction("older", userId, 1_000, { compactionState: state("Older goal") });
    sm.appendCompaction("native only", userId, 1_000, { native: { opaque: true } });
    sm.appendCompaction("latest", userId, 1_000, { compactionState: state("Ship the handoff") });
    const queries: string[] = [];
    const recall = async (query: string) => { queries.push(query); return "RECALLED"; };

    const noted = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: ["a.ts"] }, { note: " continue parser ", recall, state: reader });
    expect(noted.anchor).toEqual({ name: "reviewed", summary: "ANCHOR_FACT_913\nNext validate flags." });
    expect(noted.ledger).toBe("## Continuity Ledger\n- Goal: Ship the handoff");
    expect(noted.recall).toEqual({ query: "continue parser", text: "RECALLED" });
    expect(noted.note).toBe("continue parser");
    expect(noted.lineage.sessionId).toBe(sm.getSessionId());
    expect(noted.lineage.branchHeadId).toBe(sm.getLeafId()!);

    await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { recall, state: reader });
    expect(queries).toEqual(["continue parser", "reviewed ANCHOR_FACT_913"]);
  });

  it("reports memory recall as unavailable when no recall provider is wired", async () => {
    const sm = SessionManager.inMemory(cwd);
    const collected = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { note: "continue parser" });
    expect(collected.recall).toEqual({ query: "continue parser", text: "Memory recall unavailable: no recall provider is installed." });
    const handoff = buildHandoff(collected, scrubber());
    expect(handoff.content).toContain("## Memory recall\nQuery: continue parser\n\nMemory recall unavailable:");
  });

  it("reports the ledger as unavailable when no state reader is wired", async () => {
    const sm = SessionManager.inMemory(cwd);
    const userId = withAnchor(sm);
    sm.appendCompaction("latest", userId, 1_000, { compactionState: state("Ship the handoff") });
    const collected = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { note: "continue parser" });
    expect(collected.ledger).toBeUndefined();
    expect(collected.ledgerUnavailable).toBe("## Continuity Ledger\nUnavailable: no compaction state reader is installed.");
    const handoff = buildHandoff(collected, scrubber());
    expect(handoff.content).toContain("## Continuity Ledger\nUnavailable: no compaction state reader is installed.");
    expect(handoff.content).not.toContain("Ship the handoff");
  });

  it("skips a branch record it cannot render instead of failing the command", async () => {
    const sm = SessionManager.inMemory(cwd);
    withAnchor(sm);
    // A hand-edited record: array fields present, item shapes wrong.
    sm.appendCompaction("edited", sm.getLeafId(), 1_000, { compactionState: state("Broken", { constraints: ["not an object" as never] }) });
    const collected = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, { recall: async () => "none", state: reader });
    expect(collected.anchor?.name).toBe("reviewed");
    expect(collected.ledger).toBeUndefined();
  });

  it("falls back to the on-disk scoped ledger and queries its goal", async () => {
    const sm = SessionManager.inMemory(cwd);
    const headId = sm.appendMessage({ role: "user", content: "work", timestamp: 1 });
    const projectId = deriveProjectIdFromCwd(cwd)!;
    expect(saveCompactionState(projectId, state("Disk goal", {
      scope: { schemaVersion: 2, projectId, sessionId: sm.getSessionId(), branchHeadId: headId },
    }))).toBe(true);
    const queries: string[] = [];

    const collected = await collectHandoffSources({ cwd, sessionManager: sm }, { pinPaths: [] }, {
      state: reader,
      recall: async query => { queries.push(query); return "none"; },
    });
    expect(collected.anchor).toBeUndefined();
    expect(collected.ledger).toBe("## Continuity Ledger\n- Goal: Disk goal");
    expect(queries).toEqual(["Disk goal"]);
  });
});

describe("/smart-compact handoff", () => {
  function command(name = "smart-compact", memory = true) {
    let registered: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> } | undefined;
    const pi = {
      events: createEventBus(),
      registerCommand: (verb: string, definition: NonNullable<typeof registered>) => { if (verb === name) registered = definition; },
      registerTool: () => {},
      on: () => {},
    } as unknown as ExtensionAPI;
    sessionExtension(pi);
    if (name === "smart-compact") smartCompactExtension(pi);
    if (memory) memoryExtension(pi);
    return registered!;
  }

  function context(sm: SessionManager, makeNext: () => SessionManager = () => SessionManager.inMemory(cwd)) {
    const notices: Array<{ message: string; level: string }> = [];
    const nextNotices: Array<{ message: string; level: string }> = [];
    const opened: Array<{ parentSession?: string; next: SessionManager }> = [];
    // Like Pi 1.9: a throw in setup or withSession is fatal, and the caller's catch never runs.
    const fatal: unknown[] = [];
    const ctx = {
      mode: "rpc", hasUI: true, cwd, sessionManager: sm,
      waitForIdle: async () => {},
      modelRegistry: { getAvailable: () => [] },
      ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
      newSession: async (options: Parameters<ExtensionCommandContext["newSession"]>[0] = {}) => {
        const next = makeNext();
        opened.push({ parentSession: options.parentSession, next });
        try {
          await options.setup?.(next);
          await options.withSession?.({ hasUI: true, sessionManager: next, ui: { notify: (message: string, level: string) => nextNotices.push({ message, level }) } } as unknown as Parameters<NonNullable<typeof options.withSession>>[0]);
        } catch (error) {
          fatal.push(error);
        }
        return { cancelled: false };
      },
    };
    // Fake host: only the members the handoff path reads.
    return { ctx: ctx as unknown as ExtensionCommandContext, notices, nextNotices, opened, fatal };
  }

  it("keeps Pi open when the handoff cannot be written into the new session", async () => {
    const sm = SessionManager.create(cwd, path.join(home, "sessions"));
    const { ctx, notices, nextNotices, opened, fatal } = context(sm, () => {
      const next = SessionManager.inMemory(cwd);
      next.appendLabelChange = () => { throw new Error("label store is read-only"); };
      return next;
    });

    await command().handler("handoff -- continue parser", ctx);

    expect(opened).toHaveLength(1);
    expect(fatal).toEqual([]);
    expect(notices).toEqual([]);
    expect(nextNotices).toEqual([
      { message: "Handoff opened a session but could not finish writing the handoff: label store is read-only", level: "error" },
    ]);
  });

  it.each(["smart-session", "smart-compact"])("%s hands off locally without suggesting unloaded tools", async name => {
    const sm = SessionManager.create(cwd, path.join(home, "sessions"));
    withAnchor(sm);
    const { ctx, opened } = context(sm);
    await command(name, false).handler("handoff -- local only", ctx);
    const first = opened[0]!.next.getBranch()[0]!;
    expect(first.type).toBe("custom_message");
    if (first.type !== "custom_message") return;
    expect(first.content).toContain("local only");
    expect(first.content).toContain("ANCHOR_FACT_913");
    expect(first.content).not.toContain("smart_recall");
    if (name === "smart-session") expect(first.content).not.toContain("smart_context");
    else expect(first.content).toContain("smart_context");
  });

  it("still hands off when agent tools are off without directing the model to them", async () => {
    await writeGlobalConfigValue("toolLoading", "off");
    const sm = SessionManager.create(cwd, path.join(home, "sessions"));
    withAnchor(sm);
    const { ctx, opened } = context(sm);
    await command("smart-compact", false).handler("handoff -- local only", ctx);
    const first = opened[0]!.next.getBranch()[0]!;
    expect(first.type).toBe("custom_message");
    if (first.type !== "custom_message") return;
    expect(first.content).toContain("ANCHOR_FACT_913");
    expect(first.content).toContain("Raw history stays in session");
    expect(first.content).not.toMatch(/smart_(context|navigation|recall)/);
  });

  it("opens a new session seeded with a resolvable handoff anchor", async () => {
    fs.writeFileSync(path.join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ smartCompact: { memoryBackend: "hindsight", pinPaths: ["src/keep.ts"] } }));
    resetConfigCache();
    const sm = SessionManager.create(cwd, path.join(home, "sessions"));
    withAnchor(sm);
    const { ctx, notices, nextNotices, opened } = context(sm);

    await command().handler("handoff -- continue parser", ctx);

    expect(notices).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(opened[0].parentSession).toBe(sm.getSessionFile()!);
    const next = opened[0].next;
    const [first] = next.getBranch();
    expect(first.type).toBe("custom_message");
    if (first.type !== "custom_message") return;
    expect(first.customType).toBe(ANCHOR_CUSTOM_TYPE);
    const content = String(first.content);
    const name = "handoff-" + sm.getSessionId().slice(0, 8);
    expect(content).toStartWith(`Handoff from session ${sm.getSessionId()} (${cwd}, `);
    expect(content).toContain("## Note\ncontinue parser");
    expect(content).toContain("## Last anchor: reviewed\nANCHOR_FACT_913");
    expect(content).toContain("## Always-kept files\n- src/keep.ts");
    expect(content).toContain("Query: continue parser\n\nHindsight recall not contacted:");
    expect((first.details as { handoff?: unknown }).handoff).toEqual({
      fromSessionId: sm.getSessionId(), branchHeadId: sm.getLeafId(), sources: ["note", "anchor", "pinned files", "recall"],
    });
    expect(listAnchors(next).anchors.map(anchor => anchor.data.name)).toEqual([name]);
    expect(resolveAnchorTarget(next, name)).toBe(first.id);
    expect(next.getLabel(first.id)).toBe(name);
    expect(nextNotices).toEqual([{
      message: `Handoff opened a new session (${content.length} chars: note, anchor, pinned files, recall).`,
      level: "info",
    }]);
  });

  it("opens no session when nothing was recorded", async () => {
    const sm = SessionManager.inMemory(cwd);
    sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    const { ctx, notices, opened } = context(sm);

    await command().handler("handoff", ctx);

    expect(opened).toEqual([]);
    expect(notices).toEqual([{ message: "Nothing to hand off yet. Mark this point with /smart-compact context or add a note: /smart-compact handoff -- <note>", level: "warning" }]);
  });

  it("dry-run shows the seed in a non-TUI UI and opens nothing", async () => {
    const sm = SessionManager.inMemory(cwd);
    withAnchor(sm);
    const { ctx, notices, opened } = context(sm);

    await command().handler("handoff dry-run -- continue parser", ctx);

    expect(opened).toEqual([]);
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(notice.level).toBe("info");
    const [header, ...rest] = notice.message.split("\n\n");
    const content = rest.join("\n\n");
    expect(header).toBe(`Seed: ${content.length} chars · sources: note, anchor, recall`);
    expect(content).toContain("## Note\ncontinue parser");
  });

  it("dry-run without a UI warns and opens nothing", async () => {
    const sm = SessionManager.inMemory(cwd);
    withAnchor(sm);
    const { ctx, notices, opened } = context(sm);
    Object.assign(ctx, { hasUI: false, mode: "print" });
    const written: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      await command().handler("handoff dry-run -- continue parser", ctx);
    } finally {
      process.stderr.write = write;
    }

    expect(opened).toEqual([]);
    expect(notices).toEqual([]);
    expect(written.join("")).toContain("Handoff preview needs a UI; run without dry-run to open the session.");
  });
});
