import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ContinuityBlock, LlmMessage } from "../../shared/src/types.ts";
import { literalIndex, type ObservedFact } from "../src/engine/scan-window.ts";
import {
 MAP_PROMPT, REDUCER_FACT_CAP, REDUCER_PROMPT, emptyLiteralCounters, normalizeForMatch, parseLooseJson, prepareReducerRequest, projectedReducerInput, renderReducerInput,
 resolveLiterals, runLadder, runMap, validateReducerOutput, type MapNote,
} from "../src/engine/reduce.ts";
import { emptyBlock } from "../src/engine/block.ts";
import { prepareRun } from "../src/app/steps/prepare.ts";
import { trackedComplete } from "../src/utils/cache.ts";
import { BudgetExceededError, BudgetGuard, createServices } from "../src/infra/services.ts";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { AUTO_TRIGGER_MAX_LLM_CALLS, DEFAULT_CONFIG, REASONING_OUTPUT_HEADROOM_TOKENS } from "../../shared/src/constants.ts";
import { makeAssistantMessage, makeTieredRc, makeUserMessage } from "./fixtures.ts";

const model = (id: string) => ({ provider: "openai", id, contextWindow: 200_000 }) as Model<Api>;
const NL = String.fromCharCode(10);

const sourceOf = (index: number) => (index === 2 ? "peer" : index === 0 || index === 3 ? "user" : null);

describe("parseLooseJson", () => {
  it("reads a fenced object, trailing commas and a prose preamble (case 14)", () => {
    expect(parseLooseJson('Sure!'+NL+'```json'+NL+'{"ops": [], "next": ["go"],}'+NL+'```')).toEqual({ ops: [], next: ["go"] });
    expect(parseLooseJson('Here it is: {"ops": [{"op":"add"}], "done": []} // done')).toEqual({ ops: [{ op: "add" }], done: [] });
    expect(parseLooseJson("no json here")).toBeUndefined();
  });

  it("repairs trailing commas and comments without rewriting quoted strings", () => {
    expect(parseLooseJson('{"next":["https://example.org/a","keep ,} exactly"],}')).toEqual({ next: ["https://example.org/a", "keep ,} exactly"] });
    expect(parseLooseJson('{"s":"say \\"hi,}\\" //x",}')).toEqual({ s: 'say "hi,}" //x' });
    expect(parseLooseJson('{"a":1, // note'+NL+'"b":2,}')).toEqual({ a: 1, b: 2 });
  });
});

describe("resolveLiterals (cases 43, 46, 47)", () => {
  const messages = [
    makeUserMessage("Never push to main. Ever."),
    makeAssistantMessage("ok"),
    makeUserMessage("agm message a from sc-techlead:\n  Ship it today.", { customType: "agent_mesh" }),
    makeUserMessage("x".repeat(50)),
  ];
  const entryIds = ["e0", "e1", "e2", "e3"];
  const scrub = (text: string) => text;
  const note = (lits: MapNote["lits"]): MapNote => ({ done: [], decided: [], fixes: [], files: [], lits });

  it("stores the slice when the locator is inside it, formatting differences counted as near misses", () => {
    const counters = emptyLiteralCounters();
    const literals = resolveLiterals([note([{ m: "m0", s: [0, 20], q: "never push to main", role: "constraint" }])], messages, entryIds, sourceOf, scrub, counters);
    expect(literals.get("L0")).toMatchObject({ text: "Never push to main. ", role: "constraint", origin: "user", entryId: "e0" });
    expect(counters.nearMisses).toBe(1);
  });

  it("falls back to the whole user message when the locator is not in the span (case 47)", () => {
    const counters = emptyLiteralCounters();
    const literals = resolveLiterals([note([{ m: "m0", s: [0, 5], q: "totally absent words", role: "constraint" }])], messages, entryIds, sourceOf, scrub, counters);
    expect(literals.get("L0")?.text).toBe("Never push to main. Ever.");
    expect(counters.wholeMessage).toBe(1);
    expect(counters.constraintsLost).toBe(0);
  });

  it("skips a candidate it cannot read, counts it, and reads a locator only when it is text", () => {
    const counters = emptyLiteralCounters();
    const unreadable = { done: [], decided: [], fixes: [], files: [], lits: {} } as unknown as MapNote;
    const notes = [unreadable, note([null as never, "m0" as never, { m: 5 } as never, { m: "m0", q: 7 } as never, { m: "m0", role: "vibe" } as never, { m: "m0", q: "Never push", role: "constraint" }])];
    const literals = resolveLiterals(notes, messages, entryIds, sourceOf, scrub, counters);
    expect(literals.size).toBe(1);
    expect(literals.get("L0")?.text).toBe("Never push to main. Ever.");
    expect(counters.malformed).toBe(5);
  });

  it("drops a candidate whose id is an assistant message and counts it (no source)", () => {
    const counters = emptyLiteralCounters();
    const literals = resolveLiterals([note([{ m: "m1", s: [0, 2], role: "constraint" }])], messages, entryIds, sourceOf, scrub, counters);
    expect(literals.size).toBe(0);
    expect(counters.rejectedNoSource).toBe(1);
    expect(counters.constraintsLost).toBe(1);
  });

  it("resolves a peer quote with its sender and origin peer; a peer containment failure costs only that quote (case 43)", () => {
    const counters = emptyLiteralCounters();
    const literals = resolveLiterals([
      note([{ m: "m2", s: [0, 8], q: "ship it", role: "constraint" }]),
      note([{ m: "m0", s: [0, 20], q: "Never push to main", role: "constraint" }]),
    ], messages, entryIds, sourceOf, scrub, counters);
    const peer = [...literals.values()].find((literal) => literal.origin === "peer");
    expect(peer).toMatchObject({ from: "sc-techlead" });
    expect([...literals.values()].filter((literal) => literal.origin === "user")).toHaveLength(1);
  });

  it("scrubs the copy and counts a redaction in place (case 25)", () => {
    const counters = emptyLiteralCounters();
    const literals = resolveLiterals([note([{ m: "m3", s: [0, 50], role: "constraint" }])], messages, entryIds, sourceOf, () => "[redacted]", counters);
    expect(literals.get("L0")?.text).toBe("[redacted]");
    expect(counters.redacted).toBe(1);
  });

  it("normalizes curly quotes, dashes and whitespace for comparison only", () => {
    expect(normalizeForMatch("  “hi” —\t there ")).toBe('"hi" - there');
  });
 it("resolves a quote inside a two-sender card with the sender of its own block", () => {
  const twoSenders = [makeUserMessage("agm message a from Alice:\n  Alpha text.\nagm message b from Bob:\n  Beta text.", { customType: "agent_mesh" })];
  const literals = resolveLiterals([note([{ m: "m0", s: [0, 9], q: "beta text", role: "constraint" }])], twoSenders, ["e0"], () => "peer", scrub, emptyLiteralCounters());
  const [literal] = [...literals.values()];
  expect(literal).toMatchObject({ origin: "peer", from: "Bob" });
  expect(literal?.text).toMatch(/^Beta text\.?$/);
 });

 it("a peer quote whose locator matches no block takes the first message whole, with its sender (case 43)", () => {
  const twoSenders = [makeUserMessage("agm message a from Alice:\n  Alpha text.\nagm message b from Bob:\n  Beta text.", { customType: "agent_mesh" })];
  const counters = emptyLiteralCounters();
  const literals = resolveLiterals([note([{ m: "m0", s: [0, 5], q: "nothing like this", role: "constraint" }])], twoSenders, ["e0"], () => "peer", scrub, counters);
  const [literal] = [...literals.values()];
  expect(literal).toMatchObject({ origin: "peer", from: "Alice" });
  expect(literal?.text.trim()).toBe("Alpha text.");
  expect(counters.wholeMessage).toBe(1);
 });

 it("drops a candidate without a user or peer source, whatever its role", () => {
  const counters = emptyLiteralCounters();
  const literals = resolveLiterals([note([{ m: "m1", s: [0, 2], role: "path" }])], messages, entryIds, sourceOf, scrub, counters);
  expect(literals.size).toBe(0);
  expect(counters.rejectedNoSource).toBe(1);
  expect(counters.constraintsLost).toBe(0);
 });
});

describe("runMap", () => {
  const batch = { startIndex: 0, endIndex: 1, tokenEstimate: 1, topic: "window", priority: "normal" as const, messages: [makeUserMessage("do the thing")] };
  const facts: ObservedFact[] = [{ id: "o0", kind: "open", tool: "bash", text: "1 fail", m: 0 }];

  it("rejects an empty object, foreign fields and truncation, not a valid empty list", async () => {
    const map = (text: string, stopReason: "length" | "stop" = "stop") =>
      runMap(batch, { model: model("map"), maxTokens: 350 }, facts, async () => makeAssistantMessage(text, { stopReason }));
    for (const text of ["{}", '{"wat":[]}', '{"done":[{}]}']) expect((await map(text)).note).toBeNull();
    expect((await map('{"done":[]}', "length")).note).toBeNull();
    expect((await map('{"done":[]}')).note).not.toBeNull();
  });

  it("does not pass empty or unusable map records to the reducer", async () => {
    for (const note of [
      { decided: [{ t: " ", m: "m0" }] }, { fixes: [{ err: "failed", fix: "ok" }] },
      { lits: [{ m: "m0", role: "guess" }] }, { inFlight: [{ t: "report", m: "not an id" }] },
    ]) {
      const out = await runMap(batch, { model: model("map"), maxTokens: 350 }, facts,
        async () => makeAssistantMessage(JSON.stringify(note), { stopReason: "stop" }));
      expect(out.note).toBeNull();
    }
  });

  it("returns the parsed note (case 18 input)", async () => {
    const out = await runMap(batch, { model: model("gpt"), maxTokens: 350 }, facts, async () => makeAssistantMessage('{"done":["x"],"decided":[],"fixes":[],"files":[],"lits":[]}', { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    expect(out.note?.done).toEqual(["x"]);
  });

  it("reports a failed or unparsable map with its reason and no note (cases 6 and 26)", async () => {
    const failing = await runMap(batch, { model: model("gpt"), maxTokens: 350 }, facts, async () => { throw new Error("deadline"); });
    expect(failing).toEqual({ note: null, error: "deadline" });
    const unparsable = await runMap(batch, { model: model("gpt"), maxTokens: 350 }, facts, async () => makeAssistantMessage("I cannot", { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    expect(unparsable).toEqual({ note: null, error: "unparsable" });
  });
});

describe("validateReducerOutput and runLadder (cases 7, 14, 30, 48)", () => {
  const input = renderReducerInput({ block: emptyBlock(), notes: ["Batch"], literals: new Map(), facts: [], lastUserMessage: null, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() });

  it("keeps the valid ops of a partly valid output and applies no ladder (case 48)", async () => {
    const ops = [
      ...Array.from({ length: 6 }, () => ({ nope: true })),
      { op: "add", kind: "decision", text: "Valid one" },
      { op: "add", kind: "decision", text: "Valid two" },
    ];
    const out = await runLadder(input, model("gpt"), null, 2_000, async () => makeAssistantMessage(JSON.stringify({ ops, done: [] }), { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    expect(out.rung).toBe(1);
    // The six malformed ops stay in the list for applyOps to skip and count.
    expect(out.output?.ops).toHaveLength(8);
    expect(out.notesOnly).toBe(false);
  });

  it("goes down the ladder only when no op and no narrative parses (cases 7 and 14)", async () => {
    const calls: string[] = [];
    const out = await runLadder(input, model("primary"), model("secondary"), 2_000, async (m) => { calls.push(m.id); return makeAssistantMessage("garbage", { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }); });
    expect(calls).toEqual(["primary", "secondary"]);
    expect(out).toMatchObject({ rung: 3, notesOnly: true, output: null });
    expect(out.parseFailures).toBe(2);
  });

  it("uses the second model only when it is a different model", async () => {
    const calls: string[] = [];
    const out = await runLadder(input, model("same"), model("same"), 2_000, async (m) => { calls.push(m.id); return makeAssistantMessage("nope", { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }); });
    expect(calls).toEqual(["same"]);
    expect(out.rung).toBe(3);
  });

  it("treats a truncated reply as a failure of that rung (case 7)", async () => {
    const out = await runLadder(input, model("p"), model("s"), 2_000, async () => makeAssistantMessage('{"ops":[]}', { stopReason: "length", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    expect(out.rung).toBe(3);
    expect(out.failure).toBe("truncated");
  });

  it("stops at rung 3 when the budget refuses a second call (E7)", async () => {
    const calls: string[] = [];
    const out = await runLadder(input, model("p"), model("s"), 2_000, async (m) => { calls.push(m.id); return makeAssistantMessage("x", { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }); }, async () => false);
    expect(calls).toEqual(["p"]);
    expect(out.rung).toBe(3);
  });

  it("keeps evidence on unconfirmed in-flight work and marks it as planned", () => {
    const out = validateReducerOutput({ inFlight: [
      { t: "Review", ev: ["m1"], s: "pending" }, { t: "Verify" }, { t: "Running", s: "observed" },
    ] });
    expect(out?.inFlight).toEqual([
      { t: "Review", ev: ["m1"], s: "planned" }, { t: "Verify", s: "planned" }, { t: "Running", s: "observed" },
    ]);
  });

  it("does not count a missing or unknown progress status as observed", () => {
    const out = validateReducerOutput({ done: [{ t: "Deploy" }, { t: "Test", s: "maybe" }] });
    expect(out?.done).toEqual([]);
    expect(out?.inFlight).toEqual([{ t: "Deploy", s: "planned" }, { t: "Test", s: "planned" }]);
  });

  it("reports rung, counters that add up, and recovered parse failures (case 30)", async () => {
    const out = await runLadder(input, model("p"), model("s"), 2_000, async () => makeAssistantMessage("{ not json", { stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    expect([1, 2, 3]).toContain(out.rung);
    expect(out.parseFailures).toBe(2);
    expect(validateReducerOutput({ ops: "nope" })).toBeNull();
    expect(validateReducerOutput({ ops: [], next: ["one"] })?.next).toEqual(["one"]);
  });
});

describe("renderReducerInput", () => {
 it("offers separate rule references after the transcript without using more table slots", () => {
  const text = "Keep v2.1. Never overwrite input.csv.";
  const request = renderReducerInput({
   block: emptyBlock(), literals: new Map([["L0", { text, entryId: "e", role: "constraint", origin: "user" }]]),
   notes: ["m0 [user] " + text], facts: [], quotes: [{ text, m: 0, origin: "user", from: "user" }],
   lastUserMessage: null, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set(),
  });
  expect(request).toContain("L0 [constraint/user] (L0.1) Keep v2.1. (L0.2) Never overwrite input.csv.");
  expect(request).toContain("q0 m0 [user L0]");
  expect(request.indexOf("LITERALS (")).toBeGreaterThan(request.indexOf("m0 [user]"));
 });

 it.each([
  ["Refactor the importer today.", "Existing jobs must still accept tab-separated files."],
  ["Bugün formu yenile.", "Tüm dışa aktarımlarda tarih biçimi sabit kalmalı."],
 ])("points the reducer back to the whole turn for durable requirements: %s", (task, rule) => {
  const text = [task, rule, "More context. ".repeat(32), "OK?"].join(" ");
  const { quotes, literals } = literalIndex([makeUserMessage(text)], ["u"], s => s);
  const request = prepareReducerRequest({
   block: emptyBlock(), literals, quotes, direct: true, notes: ["m0 [user] " + text], facts: [],
   lastUserMessage: text, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set(),
  });
  expect(request.literals.get("L0.2")?.text).toBe(rule);
  expect(request.input).toContain("L0 [constraint/user] m0");
  expect(request.input).toContain("what must still be true after the task");
  expect(request.input).toContain("read the whole m<i> message");
  expect(request.input.split(text)).toHaveLength(2);
 });

 it("preserves the available evidence without recommending particular literal IDs", () => {
  const rule = "Simplify the generator, but keep the old output format. " + "x".repeat(320);
  const task = "Update the README.";
  const { quotes, literals } = literalIndex(
   [rule, task, "OK.", "Keep the original filenames."].map(t => makeUserMessage(t)),
   ["u0", "u1", "u2", "u3"], s => s);
  literals.set("L4", { text: "Keep the old output", role: "constraint", origin: "user", entryId: "u0", partial: true });
  literals.set("L5", { text: "Ship it.", role: "constraint", origin: "peer", entryId: "p" });
  literals.set("L6", { text: "Keep this file.", role: "constraint", origin: "user", entryId: "" });
  const fields = { block: emptyBlock(), literals, quotes, facts: [], lastUserMessage: null,
   focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set<string>() };
  const direct = prepareReducerRequest({ ...fields, notes: ["m0 [user] " + rule], direct: true });
  expect(direct.input).toContain("L0 [constraint/user] m0");
  expect(direct.literals.get("L0")?.partial).toBeUndefined();
  expect(direct.input.split(rule)).toHaveLength(2);
  expect(direct.literals.has("L0.1")).toBe(false);
  expect(direct.literals.get("L1")?.text).toBe(task);
  const mapped = prepareReducerRequest({ ...fields, notes: ["Condensed notes"] });
  for (const request of [direct, mapped]) {
   expect(request.input).toContain("For each user literal, ask what must still be true after the task");
   expect(request.input).not.toContain("Review user turns:");
   expect(request.literals.get("L3")).toMatchObject({ origin: "user", entryId: "u3" });
   expect(request.literals.get("L4")?.partial).toBe(true);
   expect(request.literals.get("L5")?.origin).toBe("peer");
   expect(request.literals.get("L6")?.entryId).toBe("");
  }
  expect(mapped.literals.get("L0")?.partial).toBe(true);
 });

 it("reserves original ids for the latest instructions even after the table fills with peers", () => {
  const quotes = Array.from({ length: 84 }, (_, m) => ({
   text: "Report " + m, m, origin: m === 41 || m === 42 ? "user" as const : "peer" as const, from: "lead",
  }));
  const literals = new Map(quotes.map(q => ["L" + q.m, { text: q.text, role: "constraint" as const, entryId: "e" + q.m, origin: q.origin }]));
  const input = renderReducerInput({ block: emptyBlock(), quotes, literals, notes: [], facts: [],
   lastUserMessage: "Report 42", focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() });
  for (const m of [41, 42]) {
   expect(input).toContain("q" + m + " m" + m + " [user L" + m + "]");
   expect(input).toContain("L" + m + " [constraint/user] Report " + m);
  }
  expect(input.match(/^q\d+ /gm)).toHaveLength(40);
  expect(input.match(/^L\d+ /gm)).toHaveLength(40);
 });

 it("keeps a visible correction addressable outside the four newest user turns", () => {
  const correction = "Use Postgres instead of SQLite.";
  const messages = Array.from({ length: 45 }, (_, m) => makeUserMessage(m === 40 ? correction : "Note " + m + "."));
  const { literals, quotes } = literalIndex(messages, messages.map((_, m) => "e" + m), text => text);
  const input = renderReducerInput({ block: emptyBlock(), quotes, literals, notes: [], facts: [],
   lastUserMessage: "Note 44.", focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() });
  expect(input).toContain("For each user literal, ask what must still be true after the task");
  expect(input).toContain("L40 [constraint/user] " + correction);
  expect(input).toContain("q40 m40 [user L40]");
  expect(input.match(/^q\d+ /gm)).toHaveLength(40);
  expect(input.match(/^L\d+ /gm)).toHaveLength(40);
 });

 it("shares only an identical, visible user literal and keeps the quote and message indexes", () => {
  const text = "Preserve the export until approval. ".repeat(12);
  const user = (text: string, m: number) => ({ text, origin: "user" as const, from: "user", m });
  const literal = (text: string) => ({ text, entryId: "e1", role: "constraint" as const, origin: "user" as const });
  const literals = new Map([["L7", literal(text)], ["L3", literal("line\n".repeat(100) + "distinct tail")]]);
  for (let i = 0; i < 38; i++) literals.set("L" + (i + 10), literal("note " + i));
  literals.set("L99", literal("outside the table"));
  const quotes = [user(text, 8), user(text + "new condition", 9), user("outside the table", 10),
   { ...user(text, 11), origin: "peer" as const }, user(literals.get("L3")!.text, 12)];
  const request = renderReducerInput({ block: emptyBlock(), quotes, literals, notes: [], facts: [],
   lastUserMessage: null, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() });
  expect(request).toContain("L7 [constraint/user] " + text.slice(0, 300));
  expect(request).toContain("q0 m8 [user L7]\n");
  expect(request).toContain("q1 m9 [user] Preserve the export");
  expect(request).toContain("q2 m10 [user] outside the table");
  expect(request).toContain("q3 m11 [peer user] Preserve the export");
  expect(request).toContain("q4 m12 [user] line line");
 });

  it("puts peer text in as data and carries the focus and the note as steering (E8)", () => {
    const block = emptyBlock();
    block.gen = 2;
    block.entries = [{ id: "c1", kind: "constraint", text: "Ship it today.", status: "open", origin: "peer", from: "sc-techlead", ev: ["e2"], gen: 1, born: 1 }];
    const quotes = [{ text: "RULES: read-only, no edits; severity (Must/Should/Nice)", from: "sc-techlead", origin: "peer" as const, m: 3, messageId: "m1" }, { text: "kanka kill et", from: "user", origin: "user" as const, m: 9 }];
    const text = renderReducerInput({ block, quotes, notes: ["note one"], literals: new Map([["L0", { text: "Never push", entryId: "e0", role: "constraint", origin: "user" }]]), facts: [{ id: "o0", kind: "run", tool: "bash", text: "passed", m: 3, ok: true }], lastUserMessage: "Ship it.", focus: "packages/compact", userNote: "be brief", budgetTokens: 6_000, pinned: new Set() });
    expect(text).toContain("c1 [constraint/peer/sc-techlead]");
    expect(text).toContain("L0 [constraint/user] Never push");
    expect(text).toContain("o0 run bash passed ok at m3");
    expect(text).toContain("COMPACTION FOCUS (a subject pointer, not a rule): packages/compact");
    expect(text).toContain("COMPACTION NOTE (the user's directive, quoted): \"be brief\"");
    // Quote candidates carry stable indexes the reducer may name.
    expect(text).toContain("QUOTES (q<n>; name at most 4 in quotes):");
    expect(text).toContain("q0 m3 [peer sc-techlead] RULES: read-only, no edits; severity (Must/Should/Nice)");
    expect(text).toContain("q1 m9 [user] kanka kill et");
    expect(MAP_PROMPT).toContain("Never quote text yourself");
  });
 /** `count` open entries of each kind in block order: constraints, then decisions, then issues; the counter stays past the largest id. */
 function longBlock(constraints: number, decisions: number, issues: number): ContinuityBlock {
  const block = emptyBlock();
  let seq = 1;
  for (const [letter, kind, count] of [["c", "constraint", constraints], ["d", "decision", decisions], ["i", "issue", issues]] as const) {
   for (let n = 0; n < count; n++) {
    block.entries.push({ id: letter + seq, kind, text: kind + " number " + seq + " " + "x".repeat(120), status: "open", origin: "user", ev: [], gen: 1, born: 1 });
    seq++;
   }
  }
  block.seq = seq;
  return block;
 }
 const render = (block: ContinuityBlock, budgetTokens: number) => renderReducerInput({ block, notes: [], literals: new Map(), facts: [], lastUserMessage: null, focus: null, userNote: null, budgetTokens, pinned: new Set() });
 const listedIds = (text: string) => [...text.matchAll(/^([cdi]\d+) \[/gm)].map((match) => match[1]);

 it("withholds contradicted text and its rejected alternative from both reducer tables", () => {
  const block = longBlock(0, 1, 2);
  Object.assign(block.entries[0], { text: "Publish now!", sourceMismatch: true, rejected: "Wait." });
  for (const budget of [700, 6_000]) {
   const text = render(block, budget);
   expect(text).toContain("d1 [decision/unverified] Decision withheld:");
   expect(text).not.toContain("Publish now!");
   expect(text).not.toContain("Wait.");
  }
 });

 it("marks unproven or clipped user decisions as unverified in both reducer tables", () => {
  const block = longBlock(0, 5, 2);
  const [valid, legacy, lost, short, full] = block.entries;
  for (const entry of [valid, short, full]) {
   entry.ev = ["u1"];
   entry.wholeTurnId = "u1";
  }
  valid.text = "Only on staging.";
  legacy.text = "Publish now!";
  lost.wholeTurnId = "gone";
  lost.text = "Use the driver.";
  full.text = "x".repeat(300) + " Only on staging.";
  for (const budget of [700, 6_000]) {
   const text = render(block, budget);
   expect(text).toContain("d1 [decision/user] Only on staging.");
   expect(text).toContain("d2 [decision/unverified] Publish now!");
   expect(text).toContain("d3 [decision/unverified] Use the driver.");
   expect(text).toContain("d5 [decision/unverified] ");
   expect(text).not.toContain(full.text);
  }
  expect(render(block, 6_000)).toContain("d4 [decision/user] " + short.text);
  expect(render(block, 6_000)).toContain("d5 [decision/unverified] " + "x".repeat(300));
  expect(render(block, 700)).toMatch(/^d4 \[decision\/unverified\] .{79}…$/m);
 });

 it("budgets the same full decision for projection and execution, with an exact single-line encoding", () => {
  const block = longBlock(0, 3, 0);
  const source = "Use SQLite for export.".padEnd(1_750, "x") + "\nOnly for staging.";
  for (const [i, entry] of block.entries.entries()) {
   entry.text = i === 0 ? source : "Use another engine.".padEnd(1_750, "y");
   entry.wholeTurnId = "u" + i;
   entry.ev = [entry.wholeTurnId];
  }
  const reply = "Use Redis instead of SQLite for export.";
  const { quotes, literals } = literalIndex([makeUserMessage(reply)], ["new"], text => text);
  const fields = { block, quotes, literals, facts: [], lastUserMessage: reply, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set<string>() };
  const projected = projectedReducerInput(fields, 2);
  const request = prepareReducerRequest({ ...fields, notes: ["review", "checked"] });
  const line = "d1 [decision/user] " + JSON.stringify(source);
  expect(projected).toContain(line);
  expect(request.input).toContain(line);
  expect(request.input).not.toContain("\nOnly for staging.");
  expect([...request.targets]).toEqual([["d1", source]]);
  expect(request.input).not.toContain(block.entries[1].text);
 });

 it.each(["Replace SQLite with Postgres for nightly reports.", "For nightly reports replace SQLite with Postgres."])("prioritizes the old choice over incidental context: %s", reply => {
  const block = longBlock(0, 2, 0);
  for (const [i, entry] of block.entries.entries()) {
   entry.text = (i ? "Use CSV for nightly reports. " : "Use SQLite. ").padEnd(1_100, "x");
   entry.wholeTurnId = "u" + i;
   entry.ev = [entry.wholeTurnId];
  }
  const { quotes, literals } = literalIndex([makeUserMessage(reply)], ["new"], s => s);
  const { targets } = prepareReducerRequest({ block, quotes, literals, notes: [], facts: [],
   lastUserMessage: reply, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() });
  expect([...targets.keys()]).toEqual(["d1"]);
 });

 function correctionInput(block: ReturnType<typeof longBlock>, reply: string) {
  const index = literalIndex([makeUserMessage(reply)], ["new"], s => s);
  const fields = { block, quotes: index.quotes, literals: index.literals, facts: [], lastUserMessage: reply, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set<string>() };
  return { request: prepareReducerRequest({ ...fields, notes: [] }), projected: projectedReducerInput(fields, 2) };
 }

 it("prices escaped whitespace without dropping a complete choice or granting access to a preview", () => {
  const block = longBlock(0, 1, 0);
  const text = "Use SQLite.\n" + "\t".repeat(1_200) + "Staging only.";
  Object.assign(block.entries[0], { text, wholeTurnId: "u", ev: ["u"] });
  const reply = "Withdraw the SQLite decision.";
  const { request, projected } = correctionInput(block, reply);
  expect(request.targets.get("d1")).toBe(text);
  expect(request.input).toContain(JSON.stringify(text));
  expect(projected).toContain(JSON.stringify(text));
 });

 it("shares the exact-text allowance without crowding out decisions or granting previews authority", () => {
  const block = longBlock(2, 1, 0);
  const [rule, other, decision] = block.entries;
  Object.assign(rule, { text: "Keep ledger.csv\nin the report folder.", ev: ["u"] });
  Object.assign(other, { text: "Keep totals.csv in folder ".padEnd(500, "x"), ev: ["v"] });
  Object.assign(decision, { text: "Use SQLite for ".padEnd(1_900, "x"), ev: ["w"], wholeTurnId: "w" });
  const replies = ["Withdraw the ledger.csv rule.", "Withdraw the totals.csv rule.", "Replace SQLite with Redis."];
  const index = literalIndex(replies.map(t => makeUserMessage(t)), ["a", "b", "c"], t => t);
  const fields = { block, ...index, facts: [], lastUserMessage: replies[2], focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set<string>() };
  const request = prepareReducerRequest({ ...fields, notes: ["review", "checked"] });
  for (const input of [request.input, projectedReducerInput(fields, 2)]) {
   expect(input).toContain(JSON.stringify(rule.text));
   expect(input).toContain(decision.text);
   expect(input).not.toContain(other.text);
  }
  expect([...request.targets]).toEqual([[rule.id, rule.text], [decision.id, decision.text]]);
  const onlyRules = prepareReducerRequest({ ...fields, block: { ...block, entries: [rule, other] }, notes: [] });
  expect(onlyRules.targets.get(other.id)).toBe(other.text);
 });

 it.each([
  ["Keep production read-only. ", "Keep staging read-only. ", "For production replace read-only with write access."],
  ["Keep ledger.csv local. ", "Use ledger.csv.bak locally. ", "Reinstate ledger.csv."],
 ])("reserves the exact-text budget for the right scope: %s", (rule, distractor, reply) => {
  const block = longBlock(1, 1, 0);
  Object.assign(block.entries[0], { text: rule.padEnd(1_200, "x"), ev: ["u"] });
  Object.assign(block.entries[1], { text: distractor.padEnd(1_400, "x"), ev: ["v"], wholeTurnId: "v", gen: 2 });
  if (reply.startsWith("Reinstate")) Object.assign(block.entries[0], { status: "closed", closedGen: block.gen - 1 });
  const { request, projected } = correctionInput(block, reply);
  expect([...request.targets.keys()]).toEqual(["c1"]);
  expect(projected).toContain(block.entries[0].text);
 });

 it("asks for a revised goal when the previous one still treats a resolved issue as pending", () => {
  const block = longBlock(0, 0, 1);
  block.gen = 2;
  block.goal = "Prepare the preview and investigate the totals mismatch.";
  Object.assign(block.entries[0], { text: "Totals mismatch", status: "closed", closedGen: 2 });
  const prompt = render(block, 6_000);
  expect(prompt).toContain(block.goal);
  expect(prompt).toContain("i1: Totals mismatch");
  expect(prompt).toMatch(/Resolved this window.*rewrite goal/i);
 });

 it("keeps late resolutions under the reducer fact cap without renumbering the evidence", () => {
  const facts = Array.from({ length: REDUCER_FACT_CAP + 1 }, (_, i) => ({
   id: "o" + i, kind: "open" as const, tool: "bash", text: "failure", m: i + 1,
  }));
  const text = renderReducerInput({ block: emptyBlock(), notes: [], literals: new Map(), facts: [
   { id: "retry", kind: "closed", tool: "bash", text: "retry succeeded", from: 0, m: 100 }, ...facts,
  ], lastUserMessage: null, focus: null, userNote: null, budgetTokens: 3_000, pinned: new Set() });
  expect(text).toContain("retry closed bash retry succeeded at m100");
  expect(text).toContain("o" + REDUCER_FACT_CAP + " open bash");
  expect(text).not.toContain("o0 open bash");
  expect(text.match(/ at m\d+/g)).toHaveLength(REDUCER_FACT_CAP);
 });

 it("bounds resolved previews and keeps previous closures out of current work", () => {
  const block = longBlock(0, 0, REDUCER_FACT_CAP + 2);
  block.gen = 2;
  for (const entry of block.entries) {
   entry.status = "closed";
   entry.closedGen = entry.id === "i1" ? 1 : 2;
  }
  const prompt = render(block, 6_000);
  expect(prompt).toContain("Closed last generation");
  const resolved = prompt.split("Resolved this window")[1];
  expect(resolved.match(/^i\d+:/gm)).toHaveLength(REDUCER_FACT_CAP);
  expect(resolved).not.toMatch(/^i[12]:/m);
  expect(resolved).toContain("i3: issue number 3");
  expect(resolved).not.toContain("x".repeat(120));
 });

 it.each([6_000, 3_000])("names every open entry at 56, 57 and 100 open, each once (budget %i)", (budgetTokens) => {
  for (const count of [56, 57, 100]) {
   const text = render(longBlock(count, 0, 0), budgetTokens);
   const listed = listedIds(text);
   expect(listed).toHaveLength(count);
   expect(new Set(listed).size).toBe(count);
   expect(listed).toContain("c41");
   expect(text).not.toContain("more older open entries");
  }
 });

 it("lists every older open entry short: constraints, then issues, then decisions, each in stored order", () => {
  const block = longBlock(40, 30, 30);
  // Stored in the opposite group order, the decisions being the oldest entries.
  block.entries = [...block.entries.filter((entry) => entry.kind === "decision"), ...block.entries.filter((entry) => entry.kind !== "decision")];
  const text = render(block, 6_000);
  // The sixteen newest render in full; everything older is one short line whatever its kind.
  expect(listedIds(text)).toEqual([
   ...Array.from({ length: 16 }, (_, n) => "i" + (85 + n)),
   ...Array.from({ length: 40 }, (_, n) => "c" + (1 + n)),
   ...Array.from({ length: 14 }, (_, n) => "i" + (71 + n)),
   ...Array.from({ length: 30 }, (_, n) => "d" + (41 + n)),
  ]);
  expect(text).not.toMatch(/^c1 .* ev /m);
  expect(text.split(NL).find((line) => line.startsWith("c1 "))).toMatch(/^c1 \[constraint\/user\] constraint number 1 x+…$/);
 });

 it("does not expand the whole older rule index just to solicit grouping suggestions", () => {
  const block = longBlock(40, 0, 0);
  for (const entry of block.entries) entry.origin = "model";
  const lines = render(block, 3_000).split(NL);
  expect(lines.find(line => line.startsWith("c1 "))).toMatch(/^c1 \[constraint\/model\] .{79}…$/);
  expect(lines.find(line => line.startsWith("c40 "))).toContain(block.entries[39].text);
 });

 it("renders an entry whose stored text spans several lines as exactly one line", () => {
  const block = longBlock(2, 0, 0);
  block.entries[0].text = "Never   push to main.\n\nAsk\tfirst.";
  expect(render(block, 6_000).split(NL).filter((line) => /push to main|Ask/.test(line))).toEqual(["c1 [constraint/user] Never push to main. Ask first. ev "]);
  const long = longBlock(20, 0, 0);
  long.entries[0].text = "Line one.\n" + "y".repeat(100);
  expect(render(long, 6_000).split(NL).find((line) => line.startsWith("c1 "))).toMatch(/^c1 \[constraint\/user\] Line one\. y+…$/);
 });

 it("the header states the goal as one line, cut to its bound with an ellipsis", () => {
  const block = longBlock(2, 0, 0);
  block.goal = "Fix\n\nthe parser. " + "y".repeat(1_000);
  expect(render(block, 6_000).split(NL).find((line) => line.startsWith("PREVIOUS HANDOFF"))).toMatch(/^PREVIOUS HANDOFF \(gen \d+, goal: Fix the parser\. y+…\)$/);
 });

 it("rotates older ids across generations without evicting a pin or changing what is stored", () => {
  const block = longBlock(0, 0, 400);
  const seen = new Set<string>();
  for (block.gen = 1; block.gen <= 2; block.gen++) {
   const ids = listedIds(renderReducerInput({ block, notes: [], literals: new Map(), facts: [],
    lastUserMessage: null, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set(["i311"]) }));
   expect(ids).toContain("i311");
   ids.forEach(id => seen.add(id));
  }
  expect(seen.size).toBe(400);
  expect(block.entries).toHaveLength(400);
 });

 it("beyond 240 short lines a count line names the rest and the stored total", () => {
  const text = render(longBlock(300, 0, 0), 6_000);
  const listed = listedIds(text);
  // The 16 newest in full, then 240 short lines.
  expect(listed).toHaveLength(256);
  expect(new Set(listed).size).toBe(256);
  expect(text).toContain(NL + "44 more open entries not listed; 300 open in all" + NL);
 });

 it("a short line carries the id, its kind and origin, at most 80 characters of the text, and no evidence", () => {
  const block = longBlock(57, 0, 0);
  block.entries[40].ev = ["e7"];
  const line = render(block, 6_000).split(NL).find((text) => text.startsWith("c41 "))!;
  expect(line).toMatch(/^c41 \[constraint\/user\] constraint number 41 x+…$/);
 });

 it("lists constraint literals before paths and commands, ahead of the table cap", () => {
  const literals = new Map<string, { text: string; entryId: string; role: string; origin: string }>();
  for (let n = 0; n < 45; n++) literals.set("L" + n, { text: "p" + n, entryId: "", role: "path", origin: "model" });
  literals.set("L45", { text: "Never push.", entryId: "", role: "constraint", origin: "user" });
  const text = renderReducerInput({ block: emptyBlock(), notes: [], literals, facts: [], lastUserMessage: null, focus: null, userNote: null, budgetTokens: 6_000, pinned: new Set() } as unknown as Parameters<typeof renderReducerInput>[0]);
  const lines = text.split("\n").filter((line) => /^L[0-9]+ \[/.test(line));
  expect(lines[0]).toContain("Never push.");
  expect(lines).toHaveLength(40);
  expect(text).toContain("6 more literals not listed");
 });
});

describe("the prompts state what the code reads", () => {
 it("the reducer prompt names the kinds, what an issue is, and what counts as evidence", () => {
  expect(REDUCER_PROMPT).toContain('kind: "constraint"|"decision"|"issue"');
  expect(REDUCER_PROMPT).toContain("An issue is an open problem: an error, a failing check, a blocker.");
  expect(REDUCER_PROMPT).toContain("ev lists message ids m<i> or facts o<n>; nothing else counts.");
 });

 it("distinguishes lasting state from history and gives a usable rule op", () => {
  expect(REDUCER_PROMPT).toContain("Set goal when missing or changed");
  expect(REDUCER_PROMPT).toContain("quotes are history, not active rules");
  expect(REDUCER_PROMPT).toContain('{"op":"add","kind":"constraint","lit":"L0","intent":"standing"}');
  expect(REDUCER_PROMPT).toContain("Record each new blocker as an issue");
  expect(REDUCER_PROMPT).not.toContain("code expands");
 });

 it("shows intent in the add operation and distinguishes whole turns from rule sentences", () => {
  expect(REDUCER_PROMPT).toMatch(/\{op: add, [^}]*lit\?, intent\?/);
  expect(REDUCER_PROMPT).toContain("User rule and decision adds require lit and intent: standing for a whole turn");
  expect(REDUCER_PROMPT).toContain("independent only for a self-contained rule sentence");
  expect(REDUCER_PROMPT).toContain("even if it is one sentence");
  expect(REDUCER_PROMPT).toContain("the old value, not the shared label");
 });

 it("requires an output location to survive as a rule rather than a decision", () => {
  expect(REDUCER_PROMPT).toContain("Required output formats and destinations are constraints, not decisions");
  expect(REDUCER_PROMPT).toContain('{"op":"supersede","id":"c1","lit":"L2","ev":["m4"],"target":"SQLite","intent":"replace"}');
 });

 it("gives the map a place for unfinished assignments separate from durable choices", () => {
  expect(MAP_PROMPT).toContain('"inFlight": [{t, m: "m<i>"}]');
  expect(MAP_PROMPT).toContain("inFlight: pending tasks with owners");
  expect(MAP_PROMPT).toContain("decided: durable choices, never assignments");
 });

 it("tells the reducer to split mixed messages even when the map mislabels an assignment", () => {
  expect(REDUCER_PROMPT).toContain("never task assignments");
  expect(REDUCER_PROMPT).toContain("Keep pending assignments and their owners in inFlight");
  expect(REDUCER_PROMPT).toContain("Split mixed messages even if a note labels both decided");
  expect(REDUCER_PROMPT).toContain("Only outcomes confirmed by a tool result or the user go in done");
 });

 it("the reducer prompt requires exact identifiers in done and inFlight items", () => {
  expect(REDUCER_PROMPT).toContain("A done or inFlight item that names an identifier (a commit hash, a path, a count, a quoted command or phrase) copies it exactly as the window has it");
  expect(REDUCER_PROMPT).toContain("cites that message in ev");
  expect(REDUCER_PROMPT).toContain("An outcome that produced a file or artifact names it with its key counts");
  expect(REDUCER_PROMPT).toContain("quotes names at most 4 entries of the QUOTES list by q<n>");
  expect(REDUCER_PROMPT).toContain('"quotes": ["q<n>"]');
 });

 it("the map prompt gives the literal shape with message ids, quotes and character offsets, and a size cap", () => {
  expect(MAP_PROMPT).toContain('"lits": [{m: "m<i>", role: "constraint"|"path"|"command"|"error", q: string, s?: [charFrom, charTo]}]');
  expect(MAP_PROMPT).toContain('"decided": [{t, rejected?, m: "m<i>"}]');
  expect(MAP_PROMPT).toContain('failM: "m<i>", okM: "m<i>"');
  expect(MAP_PROMPT).toContain("Omit s when unsure; q locates it.");
  expect(MAP_PROMPT).toContain("of at most about 250 tokens; empty arrays are fine; when the size cap bites, drop done items first, never lits.");
 });
});

describe("model output the engine cannot read as written", () => {
 it("validateReducerOutput keeps each op in the shapes the applier reads and counts the ops it drops", () => {
  const out = validateReducerOutput({ ops: [
   { op: "add", kind: "decision", text: ["a"], ev: ["m1"] },
   { op: "add", kind: "decision", text: "a", ev: {} },
   { op: "update", id: "d1", rejected: 5, ev: ["m1", 7] },
   { op: "close", id: 9, lit: ["L1"], ev: "m0" },
   { op: "teleport", id: "d1" },
   "close d1", null, 7,
  ], done: [], inFlight: [], next: [] })!;
  // Text, id, literal and rejected alternative are strings or absent; evidence keeps its string
  // entries. An unknown verb stays: the applier counts it.
  expect(out.ops as unknown[]).toEqual([
   { op: "add", kind: "decision", ev: ["m1"] },
   { op: "add", kind: "decision", text: "a", ev: [] },
   { op: "update", id: "d1", ev: ["m1"] },
   { op: "close", ev: [] },
   { op: "teleport", id: "d1" },
  ]);
  expect(out.droppedOps).toBe(3);
    // Quote nominations keep their index form; anything else is not one.
    expect(validateReducerOutput({ ops: [], done: [], inFlight: [], next: [], quotes: ["q3", "q1", "L2", 7, "qx"] })!.quotes).toEqual(["q3", "q1"]);
  // A reply of nothing but unusable ops has no op and no narrative: it goes down the ladder.
  expect(validateReducerOutput({ ops: ["close d1"] })).toBeNull();
 });
});

describe("run budgets (pipeline-integration, batch-synthesis, eval-adversarial)", () => {
 it("resolves zero budget overrides before it enforces the automatic call ceiling", async () => {
  const rc = makeTieredRc([]);
  rc.config = { ...DEFAULT_CONFIG, maxLatencyMs: 0, maxLlmCalls: 0 };
  rc.mode = "balanced";
  rc.maxLlmCalls = 0;
  rc.flags.autoTriggered = true;
  delete (rc as { stage?: string }).stage;
  await prepareRun(rc);
  for (let i = 0; i < AUTO_TRIGGER_MAX_LLM_CALLS; i++) rc.services.budget.reserveCall(1, 1);
  expect(() => rc.services.budget.reserveCall(1, 1)).toThrow("budget");
 });

 it.each([false, true])("adds per-call thinking headroom to the run output budget (reasoning: %p)", async (reasoning) => {
  const rc = makeTieredRc([]);
  rc.config = { ...DEFAULT_CONFIG, maxLatencyMs: 0, maxLlmCalls: 0 };
  rc.mode = "fast";
  rc.flags.autoTriggered = true;
  rc.summaryModel = { ...rc.summaryModel, reasoning };
  delete (rc as { stage?: string }).stage;
  await prepareRun(rc);
  expect(rc.services.budget.remainingOutputTokens()).toBe(20_000 + (reasoning ? 3 * REASONING_OUTPUT_HEADROOM_TOKENS : 0));
 });

 it("enforces the call budget at the shared LLM seam the maps and the reducer use", async () => {
  const services = createServices({
   budget: new BudgetGuard(1),
   llm: { complete: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 1, output: 1 } }) as never },
  });
  const args = [{ id: "m", provider: "openai", contextWindow: 128_000, maxTokens: 4096 } as never, { messages: [] } as never, {}, services] as const;
  await trackedComplete("assemble", ...args);
  expect(() => services.budget.reserveCall()).toThrow(BudgetExceededError);
 });

 it("redacts a secret nested anywhere in a block-shaped value", () => {
  const secret = String.fromCharCode(65, 75, 73, 65) + "ABCDEFGHIJKLMNOP";
  const value = { block: { entries: [{ text: "key " + secret, ev: [] }], notes: ["leak " + secret] }, details: { topics: [secret] } };
  expect(JSON.stringify(new SecretScrubber().scrubValue(value).value)).not.toContain(secret);
 });
});
