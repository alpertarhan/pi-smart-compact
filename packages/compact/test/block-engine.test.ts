import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContinuityBlock, LlmMessage } from "../../shared/src/types.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { extractWithCache } from "../src/app/steps/extract.ts";
import { findBase, runBlockEngine, type EngineOptions } from "../src/engine/run.ts";
import { makeTieredRc } from "./fixtures.ts";
import { isCompactionStateRecord, loadScopedCompactionState, saveCompactionState } from "../src/utils/state.ts";
import { normalizeFactKey } from "../../shared/src/utils/text.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NL = String.fromCharCode(10);
const call = (id: string, name: string, args: Record<string, unknown>) =>
 ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as unknown as LlmMessage;
const result = (id: string, text: string, isError = false, toolName = "bash") =>
 ({ role: "toolResult", toolCallId: id, toolName, isError, content: text }) as unknown as LlmMessage;
const user = (text: string) => ({ role: "user", content: text }) as LlmMessage;
const reply = (text: string, stopReason: "stop" | "length" = "stop") =>
 ({ role: "assistant", content: [{ type: "text", text }], stopReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }) as unknown as AssistantMessage;

/** A session of three closed tool groups: enough for more than one batch at a small band. */
function session(): LlmMessage[] {
 return [
  user("Fix the publish script."),
  call("c1", "bash", { command: "bun test" }), result("c1", "1 fail", true),
  call("c2", "bash", { command: "bun test" }), result("c2", "3 pass 0 fail"),
  call("c3", "write", { path: "CHANGELOG.md", content: "# Changelog" }), result("c3", "ok"),
  user("Never push to main."),
  call("c4", "bash", { command: "ls" }), result("c4", "CHANGELOG.md"),
 ];
}

// The scan numbers literals over the whole window, one per distinct text: L0 "Fix the publish script.",
// L1 "bun test", L2 "CHANGELOG.md", L3 "Never push to main."; the second user message is window index 8.
const mapNote = JSON.stringify({ done: ["ran tests"], decided: [], fixes: [], files: ["CHANGELOG.md"], lits: [{ m: "m8", q: "Never push to main", role: "constraint" }] });
const reducer = JSON.stringify({
 goal: { lit: "L0" },
 ops: [{ op: "add", kind: "constraint", lit: "L3" }, { op: "add", kind: "decision", text: "Use the block engine" }],
 done: [{ t: "Fixed the publish script", s: "observed" }],
 inFlight: [], next: ["Open the PR"],
});

function options(over: Partial<EngineOptions> = {}): EngineOptions {
 return {
  summaryModel: { provider: "openai", id: "gpt-5", contextWindow: 200_000 } as Model<Api>,
  mapModel: { provider: "openai", id: "gpt-5", contextWindow: 200_000 } as Model<Api>,
  maxMaps: 4, budgetTokens: 6_000, batchMaxTokens: 200, navigationEnabled: false,
  pinned: new Set(), anchors: [], focus: null, userNote: null,
  allowRung2: async () => true,
  complete: async () => reply(mapNote),
  ...over,
 };
}

describe("runBlockEngine", () => {
 let home: string;
 const previousHome = process.env.HOME;
 beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "smart-compact-block-")); process.env.HOME = home; });
 afterEach(() => { process.env.HOME = previousHome; fs.rmSync(home, { recursive: true, force: true }); });

 it("first compaction: empty base, gen 1, a block in details and the engine id (cases 1 and 23)", async () => {
  const rc = extractWithCache(makeTieredRc(session()));
  rc.compactionPlan = { keepFrom: 0, compactTokens: 20_000, retainedTokens: 1_000, projectedAfterTokens: 10_000, projectedSavedTokens: 40_000, projectedYield: 0.8, fixedContextTokens: 0, retentionTargetTokens: 1_000, summaryBudgetTokens: 6_000, targetAfterTokens: 45_000, hardBoundaryAdjusted: false, viable: true, reason: "viable", relaxedSoftBoundaries: [] } as unknown as typeof rc.compactionPlan;
  rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ complete: async (_model, body) => /NOTES/.test(body[0].content) ? reply(reducer) : reply(mapNote) }));
  expect(out.counters.rung).toBe(1);
  expect(out.rc.details.engine).toBe("block/1");
  expect(out.rc.details.engineRung).toBe(1);
  expect(out.rc.details.block?.gen).toBe(1);
  expect(out.rc.details.block?.entries.map((entry) => entry.id + ":" + entry.text)).toEqual(["c1:Never push to main.", "d2:Use the block engine"]);
  expect(out.rc.finalSummary).toContain("Never push to main. [c1]");
  expect(out.rc.finalSummary).toContain("1. Open the PR");
  expect(out.rc.method).toBe("eesv");
  expect(out.rc.details.summarySource).toBe("llm");
  expect(out.rc.stage).toBe("stated");
 });

 it("the second run reads gen 1 from the branch and increments by exactly one (case 9)", async () => {
  const first = extractWithCache(makeTieredRc(session()));
  first.compactionPlan = plan(); first.totalTokens = 50_000;
  const one = await runBlockEngine(first, options({ complete: async (_m, body) => /NOTES/.test(body[0].content) ? reply(reducer) : reply(mapNote) }));
  const second = extractWithCache(makeTieredRc([...session(), user("Ship it.")]));
  second.branch = [{ type: "compaction", details: one.rc.details }, ...(second.branch as unknown[])];
  second.compactionPlan = plan(); second.totalTokens = 50_000;
  const two = await runBlockEngine(second, options({ complete: async (_m, body) => /NOTES/.test(body[0].content) ? reply(JSON.stringify({ ops: [], done: [], inFlight: [], next: [] })) : reply(mapNote) }));
  expect(two.rc.details.block?.gen).toBe(2);
  expect(two.rc.details.block?.entries.some((entry) => entry.text === "Never push to main.")).toBe(true);
 });

 it("a legacy rc.1 entry is imported by code before any model call (case 16)", async () => {
  // The shape rc.1 writes (shared/src/types.ts CompactionState); isCompactionStateRecord checks every array.
  const legacy = {
   goal: "Fix the parser", constraints: [{ text: "Never rebase.", origin: "human" }, { text: "Keep diffs small." }, { text: "[x] Shipped the release" }],
   decisions: [{ summary: "Use blocks" }], unresolvedErrors: [{ message: "tsc fails", tool: "bash" }], resolvedErrors: [],
   openLoops: [{ type: "follow-up", status: "open", summary: "Write the docs" }, { type: "bugfix", status: "open", summary: "tsc fails" }],
   criticalContext: [], modifiedFiles: [], readFiles: [], deletedFiles: [], topics: [],
  };
  const rc = extractWithCache(makeTieredRc(session()));
  rc.branch = [{ type: "compaction", details: { compactionState: legacy } }, ...(rc.branch as unknown[])];
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  let saw = "";
  const out = await runBlockEngine(rc, options({ complete: async (_m, body) => { saw = body[0].content; return reply(/NOTES/.test(body[0].content) ? JSON.stringify({ ops: [], done: [], inFlight: [], next: [] }) : mapNote); } }));
  const block = out.rc.details.block!;
  expect(block.goal).toBe("Fix the parser");
  // The completed checklist item is non-live text and is not imported; a bugfix loop duplicates its error.
  expect(block.entries.map((entry) => entry.id + ":" + entry.origin)).toEqual(["c1:user", "c2:model", "i3:observed", "i4:model", "d5:model"]);
  // The reducer's input already held the imported entries.
  expect(saw).toContain("c1 [constraint/user]");
  expect(findBase(rc.branch).legacy).toEqual(legacy as never);
 });

 it("downgrade then upgrade: the base is the block, the newer legacy state lands on top (case 37)", () => {
  const block: ContinuityBlock = { v: 1, gen: 3, seq: 2, goal: "G1", cover: { from: "", to: "" }, entries: [{ id: "c1", kind: "constraint", text: "Keep c1.", status: "open", origin: "user", ev: [], gen: 3, born: 3 }] };
  const branch = [
   { type: "compaction", details: { engine: "block/1", block } },
   { type: "compaction", details: { compactionState: { goal: "G2", constraints: [], decisions: [], unresolvedErrors: [], resolvedErrors: [], openLoops: [], criticalContext: [], modifiedFiles: [], readFiles: [], deletedFiles: [], topics: [] } } },
  ];
  const found = findBase(branch as unknown as readonly unknown[]);
  expect(found.base).toBe(block);
  expect(found.legacy && { goal: found.legacy.goal }).toEqual({ goal: "G2" });
 });

 it("a window of one batch makes exactly one call, the reducer (cases 18 and 31)", async () => {
  const rc = extractWithCache(makeTieredRc([user("Fix the parser."), call("c1", "bash", { command: "bun test" }), result("c1", "3 pass")]));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const prompts: string[] = [];
  const single = JSON.stringify({ goal: { text: "Fix the parser." }, ops: [{ op: "add", kind: "decision", text: "Use the block engine" }], done: [], inFlight: [], next: [] });
  const out = await runBlockEngine(rc, options({ complete: async (_m, body) => { prompts.push(body[0].content); return reply(single); } }));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("m0 ");
  expect(out.rc.details.block?.entries.map((entry) => entry.text)).toEqual(["Use the block engine"]);
  expect(out.rc.details.block?.goal).toBe("Fix the parser.");
  expect(out.counters.mapCalls).toBe(0);
  expect(prompts[0]).not.toContain("[object Object]");
 });

 it("all maps failing marks each batch by its range; the reducer still runs and the facts arrive as o<n> (case 6)", async () => {
  const rc = extractWithCache(makeTieredRc(session()));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const noConstraint = JSON.stringify({ goal: { text: "Fix the publish script." }, ops: [{ op: "add", kind: "decision", text: "Use the block engine" }], done: [], inFlight: [], next: [] });
  const prompts: string[] = [];
  const out = await runBlockEngine(rc, options({ batchMaxTokens: 100, complete: async (_m, body) => { prompts.push(body[0].content); return /NOTES/.test(body[0].content) ? reply(noConstraint) : Promise.reject(new Error("map down")); } }));
  expect(out.counters.mapCalls).toBeGreaterThan(0);
  expect(out.counters.mapFallbacks).toBe(out.counters.mapCalls);
  const reducerPrompt = prompts.find((prompt) => /NOTES/.test(prompt))!;
  // One marker per failed batch, naming its range; the facts of the window still arrive.
  expect(reducerPrompt.match(/ not summarized: map down/g)).toHaveLength(out.counters.mapFallbacks);
  expect(reducerPrompt).toContain("(m0-m");
  expect(reducerPrompt).toContain("o0 closed bash ");
  expect(out.counters.rung).toBe(1);
  expect(out.rc.details.summarySource).toBe("llm");
  expect(out.rc.generationFallbacks).toContain(out.counters.mapFallbacks + " map fallbacks");
 });

 it("reducer failing on both rungs hands off notes only with the marker (case 7)", async () => {
  const rc = extractWithCache(makeTieredRc(session()));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ complete: async (_m, body) => /NOTES/.test(body[0].content) ? Promise.reject(new Error("reducer down")) : reply(mapNote) }));
  expect(out.counters.rung).toBe(3);
  expect(out.rc.finalSummary.startsWith("⚠ Handoff not updated by the model; previous state carried, notes below.")).toBe(true);
  expect(out.rc.details.summarySource).toBe("fallback");
  expect(out.rc.details.block?.entries).toEqual([]);
 });
 it("rung 3 adds nothing to the block and lists the newest 6 user messages unreduced (case 33)", async () => {
  const rc = extractWithCache(makeTieredRc(Array.from({ length: 10 }, (_, index) => user(index < 9 ? "ok continue " + index : "yes"))));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ complete: async () => reply("no json") }));
  expect(out.counters.rung).toBe(3);
  expect(out.rc.details.block?.entries).toEqual([]);
  const tail = out.rc.finalSummary.slice(out.rc.finalSummary.indexOf("### Unreduced notes"));
  expect(tail.match(/user message, not a constraint: /g)).toHaveLength(6);
  for (const shown of ["ok continue 4", "ok continue 8", "yes"]) expect(tail).toContain(shown);
  expect(tail).not.toContain("ok continue 3");
  expect(out.rc.generationFallbacks).toContain("reducer output invalid");
 });

 it("on rung 3 each failed map is listed unreduced by its range, and a failed call is labelled (cases 6 and 7)", async () => {
  const rc = extractWithCache(makeTieredRc(session()));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ batchMaxTokens: 100, complete: async () => Promise.reject(new Error("down")) }));
  expect(out.counters.rung).toBe(3);
  expect(out.rc.generationFallbacks).toContain("reducer failed");
  const tail = out.rc.finalSummary.slice(out.rc.finalSummary.indexOf("### Unreduced notes"));
  expect(tail.match(/ not summarized: down/g)).toHaveLength(out.counters.mapFallbacks);
 });

 it("a truncated reducer output is labelled invalid on the generation fallback (case 7)", async () => {
  const rc = extractWithCache(makeTieredRc([user("Fix the parser.")]));
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ complete: async () => reply('{"ops":[]}', "length") }));
  expect(out.counters.rung).toBe(3);
  expect(out.rc.generationFallbacks).toContain("reducer output invalid");
 });

 it("on rung 3 the previous summary prose is carried, clipped, only when the base is not the newest entry (4.4)", async () => {
  const legacy = { goal: "Fix the parser", constraints: [], decisions: [], unresolvedErrors: [], resolvedErrors: [], openLoops: [], criticalContext: [], modifiedFiles: [], readFiles: [], deletedFiles: [], topics: [] };
  const run = async (branch: unknown[]) => {
   const rc = extractWithCache(makeTieredRc([user("Fix the parser.")]));
   rc.branch = branch;
   Object.assign(rc, { prevContext: "p".repeat(13_000) });
   rc.compactionPlan = plan(); rc.totalTokens = 50_000;
   return runBlockEngine(rc, options({ complete: async () => reply("no json") }));
  };
  const carried = await run([{ type: "compaction", details: { compactionState: legacy } }]);
  expect(carried.counters.rung).toBe(3);
  expect(carried.rc.finalSummary).toMatch(/previous summary clipped, \d+ of 13000 chars/);
  expect(carried.rc.finalSummary.match(/p+/)![0].length).toBeLessThan(12_000);
  const base = { v: 1, gen: 1, seq: 1, goal: null, cover: { from: "", to: "" }, entries: [] } as ContinuityBlock;
  const notCarried = await run([{ type: "compaction", details: { engine: "block/1", block: base } }]);
  expect(notCarried.rc.finalSummary).not.toContain("pppp");
});

 it("reads the base from its own branch; two paths that share a history each read their own (case 2)", async () => {
  const blockOf = (goal: string, gen: number) => ({ v: 1, gen, seq: 1, goal, cover: { from: "", to: "" }, entries: [] });
  const history = extractWithCache(makeTieredRc([user("Fix the parser.")])).branch as unknown[];
  const genOn = async (last: unknown) => {
   const rc = extractWithCache(makeTieredRc([user("Fix the parser.")]));
   rc.branch = [...history, last];
   rc.compactionPlan = plan(); rc.totalTokens = 50_000;
   const out = await runBlockEngine(rc, options({ complete: async () => reply(JSON.stringify({ ops: [], done: [], inFlight: [], next: [] })) }));
   return out.rc.details.block?.gen;
  };
  expect(await genOn({ id: "own", type: "compaction", details: { engine: "block/1", block: blockOf("Own goal", 3) } })).toBe(4);
  // The sibling carries a later timestamp; it is on another path, so it is never a base for this one.
  expect(await genOn({ id: "sibling", type: "compaction", timestamp: "2999-01-01T00:00:00Z", details: { engine: "block/1", block: blockOf("Sibling goal", 9) } })).toBe(10);
 });

 it("writes a padded sidecar holding only the pins, under scope schema 3, which the schema-2 reader skips (case 38)", async () => {
  const base = { v: 1, gen: 1, seq: 2, goal: null, cover: { from: "", to: "" }, entries: [{ id: "i1", kind: "issue", text: "tsc fails", status: "open", origin: "observed", ev: [], gen: 1, born: 1 }] };
  const rc = extractWithCache(makeTieredRc([user("Fix the parser.")]));
  rc.branch = [{ id: "b1", type: "compaction", details: { engine: "block/1", block: base } }, ...(rc.branch as unknown[])];
  Object.assign(rc, { continuityScope: { schemaVersion: 2, projectId: "padded-project", sessionId: "s1", branchHeadId: "h1" } });
  rc.compactionPlan = plan(); rc.totalTokens = 50_000;
  const out = await runBlockEngine(rc, options({ pinned: new Set(["i1", "gone"]), complete: async () => reply(JSON.stringify({ ops: [], done: [], inFlight: [], next: [] })) }));
  const state = out.rc.compactionState!;
  expect(isCompactionStateRecord(state)).toBe(true);
  for (const key of ["constraints", "decisions", "unresolvedErrors", "resolvedErrors", "openLoops", "criticalContext", "modifiedFiles", "readFiles", "deletedFiles", "topics", "nextActions"] as const) expect(state[key]).toEqual([]);
  expect(state.goal).toBeNull();
  // Only the pins of entries that still exist are carried.
  expect(state.loopOverrides).toEqual([{ id: "i1", summaryKey: normalizeFactKey("tsc fails"), pinned: true }]);
  expect(state.scope).toMatchObject({ schemaVersion: 3, projectId: "padded-project", sessionId: "s1", branchHeadId: "h1" });
  expect(saveCompactionState("padded-project", state)).toBe(true);
  // The schema-2 reader of this build, like rc.1 and 10.9.0, skips it.
  expect(loadScopedCompactionState({ projectId: "padded-project", sessionId: "s1", branchHeadId: "h1" }, ["h1"])).toBeNull();
 });

});

function plan() {
 return { keepFrom: 0, compactTokens: 20_000, retainedTokens: 1_000, projectedAfterTokens: 10_000, projectedSavedTokens: 40_000, projectedYield: 0.8, fixedContextTokens: 0, retentionTargetTokens: 1_000, summaryBudgetTokens: 6_000, targetAfterTokens: 45_000, hardBoundaryAdjusted: false, viable: true, reason: "viable", relaxedSoftBoundaries: [] } as unknown as ReturnType<typeof extractWithCache>["compactionPlan"];
}
