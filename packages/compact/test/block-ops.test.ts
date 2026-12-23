import { describe, expect, it } from "bun:test";
import { appendRecent, applyOps, boundGoal, emptyBlock, fitBlock, goalBound, importLegacyState, isBlockRecord, quotableLiterals, selectQuotes, type EvidenceContext } from "../src/engine/block.ts";
import { REDUCER_PROMPT, validateReducerOutput } from "../src/engine/reduce.ts";
import { findBase } from "../src/engine/plan.ts";
import type { BlockEntry, ContinuityBlock } from "../../shared/src/types.ts";
import type { BlockLiteral, BlockOp, ReducerOutput } from "../src/engine/types.ts";

/** m0 … m5 are on the branch; m2 is a tool result; m4 and m5 are user messages. */
function ctx(over: Partial<EvidenceContext> = {}): EvidenceContext {
 const literals = new Map<string, BlockLiteral>([
  ["L1", { text: "Never push to main.", role: "constraint", entryId: "e1", origin: "user" }],
  ["L2", { text: "Always push to main.", role: "constraint", entryId: "e4", origin: "user" }],
  ["L10", { text: "I withdraw the ban on pushes to main.", role: "constraint", entryId: "e4", origin: "user" }],
  ["L11", { text: "I withdraw the release request.", role: "constraint", entryId: "e4", origin: "user" }],
  ["L3", { text: "Ship the release today.", role: "constraint", entryId: "e2", origin: "peer", from: "sc-techlead" }],
  ["L4", { text: "Ship the release today.", role: "constraint", entryId: "e3", origin: "peer", from: "someone-else" }],
  ["L5", { text: "Ask the lead first.", role: "constraint", entryId: "e5", origin: "user" }],
  ["L6", { text: "Keep diffs under 300 lines.", role: "constraint", entryId: "e1", origin: "user" }],
  ["L7", { text: "Report at review-ready.", role: "constraint", entryId: "e2", origin: "peer", from: "sc-techlead", messageId: "92a0dec0aff638d7" }],
 ]);
 return {
  entryIds: ["e0", "e1", "e2", "e3", "e4", "e5"],
  isUser: (index) => index === 1 || index === 4 || index === 5,
  supportsCompletion: index => index === 2 || index === 1 || index === 4 || index === 5,
  peerSender: (index) => (index === 2 ? "sc-techlead" : index === 3 ? "someone-else" : null),
  isErrorResult: (index) => index === 2 && false,
  failedResults: new Set(),
  resultSignatures: new Map(),
  openFailures: new Map(),
  latestUserTurn: new Map(),
  ambiguousUserText: new Set(),
  factMessages: new Map(over.facts?.map(fact => [fact.id, fact.m])),
  resolvedFailures: new Map(),
  facts: [],
  literals, targets: new Map(),
  scrub: (text) => text,
  ...over,
 };
}

function run(block: ContinuityBlock, ops: BlockOp[], context = ctx(), rest: Partial<ReducerOutput> = {}) {
 const targets = new Map(block.entries.filter(e => e.origin === "user").map(e => [e.id, e.sourceMismatch ? null : e.text]));
 return applyOps(block, { ops, done: [], inFlight: [], next: [], ...rest }, { ...context, targets }).counters;
}

const withdraw = { lit: "L10", intent: "withdraw", target: "main", ev: ["m4"] };
const replace = { lit: "L2", intent: "replace", target: "main", ev: ["m4"] };

function seeded(): ContinuityBlock {
 const block = emptyBlock();
 block.gen = 3;
 block.seq = 4;
 block.entries = [
  { id: "c1", kind: "constraint", text: "Never push to main.", status: "open", origin: "user", ev: ["e0"], gen: 2, born: 2 },
  { id: "c2", kind: "constraint", text: "Ship the release today.", status: "open", origin: "peer", from: "sc-techlead", ev: ["e0"], gen: 2, born: 2 },
  { id: "i3", kind: "issue", text: "Parser fails on nested lists.", status: "open", origin: "model", ev: ["e0"], gen: 2, born: 2 },
 ];
 return block;
}

const ids = (block: ContinuityBlock) => block.entries.map((entry) => entry.id + ":" + entry.status);

describe("applyOps: add", () => {
  it("assigns ids by code from the sequence, one letter per kind", () => {
    const block = seeded();
    const counters = run(block, [
      { op: "add", kind: "constraint", lit: "L6", intent: "standing" },
      { op: "add", kind: "decision", text: "Use name-only signatures.", rejected: "hash the code" },
      { op: "add", kind: "issue", text: "tsc fails in src/b.ts", ev: ["m2", "m99"] },
    ]);
    expect(counters.opsApplied).toBe(3);
    expect(block.seq).toBe(7);
    const added = block.entries.slice(3);
    expect(added.map((entry) => entry.id)).toEqual(["c4", "d5", "i6"]);
    expect(added[1].rejected).toBe("hash the code");
    expect(added[1].origin).toBe("model");
    // An evidence index outside the window is dropped; the op stands.
    expect(added[2].ev).toEqual(["e2"]);
  });

  it("rejects a constraint that is model text (H2) and counts it", () => {
    const block = seeded();
    const counters = run(block, [{ op: "add", kind: "constraint", text: "Never rebase." }]);
    expect(counters.textOnlyConstraintOpsRejected).toBe(1);
    expect(counters.opsRejected).toBe(1);
    expect(block.entries).toHaveLength(3);
  });

  it("never stores a prefix as a rule or changes the prior rule when a replacement is too long", () => {
    const block = seeded();
    const before = structuredClone(block);
    const exact = "Process the export. ".padEnd(2_000, "x");
    const literal = { text: exact + " Except private records.", entryId: "e4", role: "constraint", origin: "user" } as const;
    const context = ctx({ literals: new Map([["L0", literal]]) });
    const result = run(block, [
      { op: "add", kind: "constraint", lit: "L0", intent: "standing" },
      { op: "update", id: "c1", lit: "L0" },
      { op: "supersede", id: "c1", lit: "L0", ev: ["m4"] },
    ], context);
    expect(result).toMatchObject({ opsRejected: 3, opsApplied: 0 });
    expect(block.entries).toEqual(before.entries);
    expect(block.seq).toBe(before.seq);
    expect(block.notes).toEqual([expect.stringMatching(/2000.*not applied/)]);
    expect(block.notes?.join("")).not.toContain("Process the export");

    const atLimit = { ...context, scrub: (text: string) => text.replace(" Except private records.", "") };
    expect(run(block, [{ op: "add", kind: "constraint", lit: "L0", intent: "standing" }], atLimit).opsApplied).toBe(1);
    expect(block.entries.at(-1)?.text).toBe(exact);
  });

  it("a command cannot replace a rule even with a later user citation", () => {
    const block = seeded();
    const literals = new Map(ctx().literals);
    literals.set("L8", { text: "bun test", entryId: "e2", role: "command", origin: "model" });
    const counts = run(block, [{ op: "supersede", id: "c1", lit: "L8", ev: ["m4"] }], ctx({ literals }));
    expect(counts.opsRejected).toBe(1);
    expect(block.entries[0].status).toBe("open");
  });

  it("keeps a live user quote out of display grouping when it repeats an imported model rule", () => {
    const block = importLegacyState(emptyBlock(), {
      goal: null, constraints: [{ text: "Never push to main." }], decisions: [], unresolvedErrors: [], openLoops: [],
    });
    block.gen++;
    run(block, [{ op: "add", kind: "constraint", lit: "L1", intent: "standing" }]);
    expect(block.entries).toHaveLength(1);
    expect(block.entries[0]).toMatchObject({ origin: "user", gen: 1, ev: ["e1"], text: "Never push to main." });
  });

  it("keeps a repeated decision's identity and evidence without swallowing a different alternative", () => {
    const block = { ...emptyBlock(), gen: 1 };
    const choice = { op: "add", kind: "decision", text: "Use separate packages", rejected: "Bundle everything" } as const;
    run(block, [{ ...choice, ev: ["m1"] }]);
    block.gen++;
    run(block, [
      { ...choice, ev: ["m4"] },
      { ...choice, rejected: "Require a global install", ev: ["m5"] },
    ]);
    expect(block.entries).toHaveLength(2);
    expect(block.entries[0]).toMatchObject({ id: "d1", born: 1, gen: 2, rejected: "Bundle everything", ev: ["e1", "e4"] });
    expect(block.entries[1]).toMatchObject({ id: "d2", rejected: "Require a global install" });
  });

  it("keeps both source ids for a repeated literal decision without explicit citations", () => {
    const block = emptyBlock();
    const context = ctx();
    const literals = new Map(context.literals);
    literals.set("L8", { ...literals.get("L6")!, entryId: "e4" });
    run(block, [{ op: "add", kind: "decision", lit: "L6", intent: "standing" }, { op: "add", kind: "decision", lit: "L8", intent: "standing" }], { ...context, literals });
    expect(block.entries.map(entry => entry.ev)).toEqual([["e1", "e4"]]);
  });

  it.each([299, 300, 301, 1_999, 2_000])("keeps the complete %i-character user decision with its source", length => {
    const block = emptyBlock();
    const context = ctx();
    const condition = " Only on staging.";
    const text = "Use SQLite for ".padEnd(length - condition.length, "x") + condition;
    const literals = new Map(context.literals);
    literals.set("L8", { text, role: "constraint", origin: "user", entryId: "e1" });
    const counts = run(block, [{ op: "add", kind: "decision", lit: "L8", intent: "standing" }], { ...context, literals });
    expect(counts).toMatchObject({ opsApplied: 1, opsRejected: 0 });
    expect(block.entries).toMatchObject([{ kind: "decision", origin: "user", text, wholeTurnId: "e1", ev: ["e1"] }]);
  });

  it("keeps a user decision whole or omits it without replacing the prior choice", () => {
    const block = emptyBlock();
    const literals = new Map(ctx().literals);
    const exact = "Approve the export ".padEnd(2_000, "x");
    literals.set("L8", { text: exact, role: "constraint", origin: "user", entryId: "e1" });
    literals.set("L9", { text: exact + " for staging only.", role: "constraint", origin: "user", entryId: "e4" });
    literals.set("L10", { text: exact + "!", role: "constraint", origin: "user", entryId: "e5" });
    const counts = run(block, [
      { op: "add", kind: "decision", lit: "L8", intent: "standing" },
      { op: "add", kind: "decision", lit: "L9", intent: "standing" },
      { op: "add", kind: "decision", lit: "L10", intent: "standing" },
      { op: "update", id: "d1", lit: "L9" },
      { op: "supersede", id: "d1", lit: "L9", ev: ["m4"] },
    ], ctx({ literals }));
    expect(counts).toMatchObject({ opsApplied: 1, opsRejected: 4 });
    expect(block.entries).toEqual([expect.objectContaining({ status: "open", text: exact, ev: ["e1"] })]);
    expect(block.notes).toEqual([expect.stringMatching(/Decision.*2000.*not applied/)]);
  });

  it("ignores a duplicate of an open constraint", () => {
    const block = seeded();
    const counters = run(block, [{ op: "add", kind: "constraint", lit: "L1", intent: "standing" }]);
    expect(counters.opsApplied).toBe(0);
    expect(block.entries).toHaveLength(3);
  });
});

describe("applyOps: update, close, supersede", () => {
  it("rejects an unknown id and notes it (case 3)", () => {
    const block = seeded();
    const counters = run(block, [{ op: "close", id: "c9", ev: ["m4"] }]);
    expect(counters.opsRejected).toBe(1);
    // Rejections live in the counters; the handoff shows the session, not the reducer.
    expect(block.notes ?? []).toEqual([]);
  });

  it("lets the last valid op win for text and a close beat an update (case 3)", () => {
    const block = seeded();
    run(block, [
      { op: "update", id: "c1", lit: "L1", rejected: "first" },
      { op: "update", id: "c1", lit: "L1", rejected: "second" },
      { op: "close", id: "c1", ...withdraw },
      { op: "update", id: "c1", lit: "L1", rejected: "third" },
    ]);
    const c1 = block.entries[0];
    expect(c1.status).toBe("closed");
    expect(c1.rejected).toBe("second");
  });

  it("a rule's literal and its latest repetition outrank an earlier close or rewrite", () => {
    for (const repeat of [false, true]) {
      const block = emptyBlock();
      run(block, [
        { op: "add", kind: "constraint", lit: "L5", intent: "standing" },
        ...(repeat ? [{ op: "add" as const, kind: "constraint" as const, lit: "L5", intent: "standing", ev: ["m5"] }] : []),
        { op: "update", id: "c1", lit: "L1", ev: ["m1"] },
        { op: "close", id: "c1", ev: ["m4"] },
      ]);
      expect(block.entries[0]).toMatchObject({ text: "Ask the lead first.", status: "open", ev: ["e5"] });
    }
  });

  it("a close cannot turn a superseded rule into a reopenable one", () => {
    const block = seeded();
    run(block, [
      { op: "supersede", id: "c1", ...replace },
      { op: "close", id: "c1", ev: ["m5"] },
    ]);
    block.gen++;
    run(block, [{ op: "reopen", id: "c1", ev: ["m5"] }]);
    expect(block.entries[0]).toMatchObject({ status: "superseded", by: "c4" });
  });

  it("rejects a close without evidence and keeps the entry open (H3, case 4)", () => {
    const block = seeded();
    const counters = run(block, [{ op: "close", id: "i3", ev: [] }, { op: "close", id: "i3", ev: ["m99"] }]);
    expect(counters.closeOpsRejectedNoEvidence).toBe(2);
    expect(block.entries[2].status).toBe("open");
  });

  it("requires a real citation after the latest open error of this issue only", () => {
    const block = seeded();
    block.entries[2].sig = "test";
    const context = ctx({
      entryIds: ["e0", "e1", "e2", null, "e4", "e5"],
      facts: [
        { id: "o0", kind: "open", tool: "bash", sig: "test", text: "fail", m: 0 },
        { id: "o1", kind: "open", tool: "bash", sig: "test", text: "fail again", m: 2 },
        { id: "o2", kind: "open", tool: "bash", sig: "lint", text: "lint failed", m: 5 },
      ],
    });
    const close = (ev: string[]) => run(block, [{ op: "close", id: "i3", ev }], context);
    expect(close(["m1", "m3"]).opsRejected).toBe(1);
    expect(close(["o1"]).opsRejected).toBe(1);
    expect(close(["m1", "m4"]).opsApplied).toBe(1);
    expect(block.entries[2].status).toBe("closed");
  });

  it("requires the same issue citation to be current, on the branch and not failed", () => {
    const block = seeded();
    block.entries[2].sig = "test";
    const context = ctx({
      entryIds: ["e0", "e1", "e2", null, "e4", "e5"],
      failedResults: new Set([2, 4]),
      facts: [
        { id: "o0", kind: "open", tool: "bash", sig: "test", text: "fail", m: 2 },
        { id: "o1", kind: "open", tool: "bash", sig: "lint", text: "lint failed", m: 4 },
      ],
    });
    const close = (ev: string[]) => run(block, [{ op: "close", id: "i3", ev }], context);
    expect(close(["m1", "m3", "o1"]).opsRejected).toBe(1);
    expect(block.entries[2].ev).toEqual(["e0"]);
    expect(close(["o1", "m5"]).opsApplied).toBe(1);
    expect(run(seeded(), [{ op: "supersede", id: "i3", text: "Lint failed", ev: ["o1"] }], context).opsApplied).toBe(1);
  });

  it("does not turn a failure into a decision that retires the issue", () => {
    const block = seeded();
    const replace = (ref: string) => run(block,
      [{ op: "supersede", id: "i3", kind: "decision", text: "Retire the parser", ev: [ref] }],
      ctx({ failedResults: new Set([2]) }));
    expect(replace("m2").opsRejected).toBe(1);
    expect(ids(block)).toEqual(["c1:open", "c2:open", "i3:open"]);
    expect(replace("m5").opsApplied).toBe(1);
  });

  it("uses evidence order, not op order, for a repeated unsigned issue and its closure", () => {
    for (const closeFirst of [true, false]) {
      for (const newer of [true, false]) {
        const block = seeded();
        const issue = block.entries[2];
        const ops: BlockOp[] = [
          { op: "close", id: issue.id, ev: ["m2"] },
          { op: "add", kind: "issue", text: issue.text, ev: [newer ? "m4" : "m1"] },
        ];
        run(block, closeFirst ? ops : ops.reverse());
        expect(block.entries.filter(entry => entry.kind === "issue" && entry.status === "open")).toHaveLength(newer ? 1 : 0);
      }
    }
  });

  it("closes an issue on any evidence in the window and appends it", () => {
    const block = seeded();
    const counters = run(block, [{ op: "close", id: "i3", ev: ["m2"] }]);
    expect(counters.opsApplied).toBe(1);
    expect(block.entries[2]).toMatchObject({ status: "closed", closedGen: 3, gen: 3, ev: ["e0", "e2"] });
  });

  it("closes a constraint only on a later user message; tool or assistant evidence never releases it (H4, case 10)", () => {
    const block = seeded();
    const rejected = run(block, [{ op: "close", id: "c1", ev: ["m0"] }]);
    expect(rejected.supersedeOpsRejected).toBe(1);
    expect(block.entries[0].status).toBe("open");
    // m0 is the constraint's own evidence, not later: still rejected.
    run(block, [{ op: "close", id: "c1", ev: ["m0"] }]);
    expect(block.entries[0].status).toBe("open");
    run(block, [{ op: "close", id: "c1", ...withdraw }]);
    expect(block.entries[0].status).toBe("closed");
  });

  it("supersedes a constraint with a new id and marks the old one by it", () => {
    const block = seeded();
    const counters = run(block, [{ op: "supersede", id: "c1", ...replace }]);
    expect(counters.opsApplied).toBe(1);
    expect(block.entries[0]).toMatchObject({ status: "superseded", by: "c4" });
    expect(block.entries.at(-1)).toMatchObject({ id: "c4", kind: "constraint", text: "Always push to main.", origin: "user", status: "open", ev: ["e4"] });
  });

  it("supersede without evidence is rejected (H3)", () => {
    const block = seeded();
    const counters = run(block, [{ op: "supersede", id: "c1", lit: "L2", ev: [] }]);
    expect(counters.closeOpsRejectedNoEvidence).toBe(1);
    expect(block.entries[0].status).toBe("open");
  });

  it("skips an update on a closed entry and counts it as structural, not a reject", () => {
    const block = seeded();
    block.entries[0].status = "closed";
    const counters = run(block, [{ op: "update", id: "c1", text: "x" }]);
    expect(counters).toMatchObject({ opsSkipped: 1, opsRejected: 0 });
    expect(block.entries[0].text).toBe("Never push to main.");
  });

  it("treats a second close as a no-op", () => {
    const block = seeded();
    const counters = run(block, [{ op: "close", id: "i3", ev: ["m2"] }, { op: "close", id: "i3", ev: ["m2"] }]);
    expect(counters.opsApplied).toBe(1);
    expect(counters.opsRejected).toBe(0);
  });
});

describe("applyOps: authority between origins (H5, case 42, 44)", () => {
  it("asks the reducer to cite the user's own reversal rather than paraphrase a replacement", () => {
    expect(REDUCER_PROMPT).toContain("Change a user decision only on a later user instruction; use its literal in lit for a replacement.");
  });

  it("only a later user can end a user decision, not a peer, assistant or tool result", () => {
    const context = ctx({
      peerSender: index => index === 3 ? "reviewer" : null,
      facts: [{ id: "o0", kind: "closed", tool: "bash", text: "passed", m: 2 }],
    });
    const block = emptyBlock();
    run(block, [{ op: "add", kind: "decision", lit: "L1", intent: "standing" }], context);
    const counts = run(block, [
      { op: "close", id: "d1", ev: ["m1", "o0"] },
      { op: "close", id: "d1", ev: ["m3"] },
      { op: "supersede", id: "d1", lit: "L2", ev: ["m0", "m3"] },
    ], context);
    expect(counts).toMatchObject({ opsRejected: 3, peerAuthorityOpsRejected: 2 });
    expect(ids(block)).toEqual(["d1:open"]);
    expect(run(block, [{ op: "close", id: "d1", ...withdraw }], context).opsApplied).toBe(1);
    expect(ids(block)).toEqual(["d1:closed"]);
  });

  it("does not let a model citation date a user decision after its correction", () => {
    const block = emptyBlock();
    const context = ctx({ isUser: i => i === 1 || i === 4 });
    run(block, [{ op: "add", kind: "decision", lit: "L1", intent: "standing", ev: ["m5"] }], context);
    expect(block.entries[0].ev).toEqual(["e1"]);
    block.entries[0].ev.push("e5"); // Older blocks kept non-user citations.
    run(block, [{ op: "supersede", id: "d1", ...replace }], context);
    expect(ids(block)).toEqual(["d1:superseded", "d2:open"]);
  });

  it("preserves the rejected alternative on an uncited rewrite and drops it on explicit replacement", () => {
    const block = emptyBlock();
    const literals = new Map(ctx().literals);
    literals.set("L8", { text: "Use SQLite.", role: "constraint", entryId: "e1", origin: "user" });
    literals.set("L9", { text: "Replace SQLite with Postgres.", role: "constraint", entryId: "e4", origin: "user" });
    const context = ctx({ literals });
    run(block, [{ op: "add", kind: "decision", lit: "L8", intent: "standing", rejected: "Postgres" }], context);
    expect(run(block, [{ op: "update", id: "d1", lit: "L9" }], context).opsRejected).toBe(1);
    expect(block.entries[0]).toMatchObject({ text: "Use SQLite.", rejected: "Postgres", status: "open" });
    run(block, [{ op: "supersede", id: "d1", lit: "L9", ev: ["m4"], intent: "replace", target: "SQLite" }], context);
    expect(block.entries.map(e => e.status)).toEqual(["superseded", "open"]);
    expect(block.entries[1].text).toBe("Replace SQLite with Postgres.");
    expect(block.entries[1].rejected).toBeUndefined();
  });

  it.each(["update", "add"])("clears a stale decision's source mismatch on a verified %s", op => {
    const block = emptyBlock();
    run(block, [{ op: "add", kind: "decision", lit: "L2", intent: "standing" }]);
    block.entries[0].ev = ["e0"];
    delete block.entries[0].wholeTurnId;
    block.entries[0].sourceMismatch = true;
    run(block, [op === "add" ? { op, kind: "decision", lit: "L2", intent: "standing" } : { op: "update", id: "d1", lit: "L2" }]);
    const entry = block.entries[0];
    expect(entry.wholeTurnId).toBe("e4");
    expect(entry.sourceMismatch).toBeUndefined();
  });

  it("does not restore a lost user source from a model's evidence-only update", () => {
    const block = emptyBlock();
    run(block, [{ op: "add", kind: "decision", lit: "L1", intent: "standing" }]);
    block.entries[0].ev = [];
    const counts = run(block, [{ op: "update", id: "d1", ev: ["m0"] }]);
    expect(block.entries[0].ev).toEqual([]);
    expect(counts).toMatchObject({ opsRejected: 1, userDecisionOpsRejected: 1 });
  });

  it("requires a fresh user literal to rewrite a user decision even with a later user citation", () => {
    const block = emptyBlock();
    run(block, [{ op: "add", kind: "decision", lit: "L2", intent: "standing" }]);
    const before = structuredClone(block);
    const literals = new Map(ctx().literals);
    literals.set("L8", { text: "git push", role: "command", entryId: "e5", origin: "user" });
    const counts = run(block, [
      { op: "add", kind: "decision", lit: "L8", intent: "standing" },
      { op: "update", id: "d1", rejected: "Use a release branch.", ev: ["m0"] },
      { op: "update", id: "d1", lit: "L1", ev: ["m5"] },
      { op: "update", id: "d1", lit: "L8", ev: ["m5"] },
      { op: "supersede", id: "d1", lit: "L1", ev: ["m5"] },
      { op: "supersede", id: "d1", lit: "L8", ev: ["m5"] },
      { op: "supersede", id: "d1", kind: "issue", lit: "L3", ev: ["m5"] },
      { op: "supersede", id: "d1", text: "Use a release branch.", ev: ["m5"] },
    ], ctx({ literals }));
    expect(counts.opsRejected).toBe(8);
    expect(block).toEqual(before);
    expect(run(block, [{ op: "update", id: "d1", lit: "L5" }]).opsRejected).toBe(1);
    expect(block).toEqual(before);
    literals.set("L9", { text: "Ask the lead before pushing to main instead.", role: "constraint", entryId: "e5", origin: "user" });
    expect(run(block, [{ op: "supersede", id: "d1", lit: "L9", intent: "replace", target: "main", ev: ["m5"] }], ctx({ literals })).opsApplied).toBe(1);
    expect(block.entries[1]).toMatchObject({ text: "Ask the lead before pushing to main instead.", ev: ["e5"] });
  });

  it("still accepts a passing result to close a user-reported issue", () => {
    const block = emptyBlock();
    const literals = new Map(ctx().literals);
    literals.set("L8", { text: "The tests fail.", role: "error", origin: "user", entryId: "e1" });
    const counts = run(block, [
      { op: "add", kind: "issue", lit: "L8" },
      { op: "close", id: "i1", ev: ["o0"] },
    ], ctx({ literals, facts: [{ id: "o0", kind: "closed", tool: "bash", text: "passed", m: 2 }] }));
    expect(counts.opsApplied).toBe(2);
    expect(ids(block)).toEqual(["i1:closed"]);
  });

  it("does not turn a peer request into a decision by inheriting its text", () => {
    const block = seeded();
    const counts = run(block, [{ op: "supersede", id: "c2", kind: "decision", ev: ["m2"] }]);
    expect(counts.opsRejected).toBe(1);
    expect(block.entries[1].status).toBe("open");
  });

  it("lets a later user message close or supersede a peer constraint", () => {
    const block = seeded();
    run(block, [{ op: "close", id: "c2", ev: ["m4"] }]);
    expect(block.entries[1].status).toBe("open");
    run(block, [{ op: "close", id: "c2", ev: ["m4"], lit: "L11", target: "release", intent: "withdraw" }]);
    expect(block.entries[1].status).toBe("closed");
    const other = seeded();
    run(other, [{ op: "supersede", id: "c2", lit: "L5", ev: ["m4"] }]);
    expect(other.entries[1].status).toBe("superseded");
    expect(other.entries.at(-1)?.origin).toBe("user");
  });

  it("lets a peer constraint be closed only by the same sender, never by another sender", () => {
    const block = seeded();
    const counters = run(block, [{ op: "close", id: "c2", ev: ["m3"] }]);
    expect(counters).toMatchObject({ supersedeOpsRejected: 1, originChangeOpsRejected: 0, peerAuthorityOpsRejected: 1 });
    expect(block.entries[1].status).toBe("open");
    run(block, [{ op: "close", id: "c2", ev: ["m2"] }]);
    expect(block.entries[1].status).toBe("closed");
  });

  it("never lets peer evidence act on a user constraint, whatever the sender claims (case 44)", () => {
    const block = seeded();
    const counters = run(block, [
      { op: "close", id: "c1", ev: ["m2"] },
      { op: "supersede", id: "c1", lit: "L3", ev: ["m2"] },
    ]);
    expect(counters.peerAuthorityOpsRejected).toBe(2);
    expect(block.entries[0].status).toBe("open");
  });

  it("skips an update that would change the origin of an entry", () => {
    const block = seeded();
    const counters = run(block, [{ op: "update", id: "c1", lit: "L3" }, { op: "update", id: "c2", lit: "L4" }]);
    expect(counters.originChangeOpsRejected).toBe(2);
    expect(block.entries[0]).toMatchObject({ origin: "user", text: "Never push to main." });
    expect(block.entries[1]).toMatchObject({ origin: "peer", from: "sc-techlead" });
  });

  it("copies the origin from the literal; the op cannot set one", () => {
    const block = seeded();
    run(block, [{ op: "add", kind: "constraint", lit: "L7" }]);
    expect(block.entries.at(-1)).toMatchObject({ origin: "peer", from: "sc-techlead" });
  });

  // L3 opens at e2 (the peer card). m1 is an earlier user turn, m2 the opening card itself, m4 a later user turn.
  it.each([
    ["m1", "open"],
    ["m2", "open"],
    ["m4", "closed"],
  ] as const)("a literal-only peer add is not closed by earlier or same-card evidence (%s -> %s)", (ref, expected) => {
    const block = emptyBlock();
    block.gen = 1;
    const counters = run(block, [
      { op: "add", kind: "constraint", lit: "L3" },
      { op: "close", id: "c1", ev: [ref], lit: "L11", target: "release", intent: "withdraw" },
    ]);
    expect(block.entries[0]).toMatchObject({ origin: "peer", from: "sc-techlead", status: expected });
    expect(counters.opsApplied).toBe(expected === "closed" ? 2 : 1);
    if (expected === "open") {
      expect(counters.opsRejected).toBe(1);
      expect(block.entries[0].ev).toEqual([]);
    }
  });
});

describe("applyOps: evidence range and the op cap", () => {
  it("drops evidence ids outside the compacted range (case 28)", () => {
    const block = seeded();
    run(block, [{ op: "add", kind: "issue", text: "x", ev: ["m0", "m5", "m6"] }]);
    expect(block.entries.at(-1)?.ev).toEqual(["e0", "e5"]);
  });

  it("applies the first 40 ops and counts the rest as valid ops discarded (case 48)", () => {
    const block = seeded();
    const ops: BlockOp[] = Array.from({ length: 45 }, (_, n) => ({ op: "add", kind: "decision", text: "Decision " + n }));
    const counters = run(block, ops);
    expect(counters.opsApplied).toBe(40);
    expect(counters.validOpsDiscarded).toBe(5);
    expect(block.notes?.at(-1)).toBe("ops over cap: 5 valid ops not applied");
  });

  it("counts an unknown op kind as invalid and applies the rest (case 48)", () => {
    const block = seeded();
    const counters = run(block, [
      { op: "nope" } as unknown as BlockOp,
      { op: "add", kind: "decision", text: "Valid" },
    ]);
    expect(counters).toMatchObject({ opsInvalid: 1, opsApplied: 1, validOpsDiscarded: 0 });
  });
});

describe("applyOps: reopen (B5, case 35)", () => {
  function withTombstone(closedGen: number, status: "closed" | "superseded" = "closed"): ContinuityBlock {
    const block = seeded();
    Object.assign(block.entries[2], { status, closedGen });
    return block;
  }

  it("does not reopen a closed model decision that quotes a host summary", () => {
    const block = seeded();
    const text = "The conversation history before this point was compacted. <summary>Old goal</summary>";
    block.entries.push({ id: "d4", kind: "decision", origin: "model", text, status: "closed", ev: [], gen: 2, born: 1, closedGen: 2 });
    const counters = run(block, [{ op: "reopen", id: "d4", ev: ["m5"] }]);
    expect(counters.reopenOpsRejected).toBe(1);
    expect(block.entries[3]).toMatchObject({ status: "closed", text });
  });

  it("reopens an issue of the previous generation on an error result of this window", () => {
    const block = withTombstone(2);
    const counters = run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2 }));
    expect(counters.opsApplied).toBe(1);
    expect(block.entries[2]).toMatchObject({ status: "open", ev: ["e0", "e2"] });
    expect(block.entries[2].closedGen).toBeUndefined();
    expect(block.notes).toContain("reopened i3");
  });

  it("rejects a reopen without an error result", () => {
    const block = withTombstone(2);
    const counters = run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }]);
    expect(counters.reopenOpsRejected).toBe(1);
    expect(block.entries[2].status).toBe("closed");
  });

  /** An issue that carries a signature and was closed last generation on its own passing run. */
  function signed(): ContinuityBlock {
   const block = withTombstone(2);
   Object.assign(block.entries[2], { sig: "execute bash bun test", ev: ["e0", "e1"] });
   return block;
  }
  const failingAt = (sig: string, m = 2): EvidenceContext["facts"][number] => ({ id: "o" + m, kind: "open", tool: "bash", text: "1 fail", sig, m });
  /** A closed fact: its m is the successful retry (m5), its from the error (m2). */
  const resolvedAt = (sig: string): EvidenceContext["facts"][number] => ({ id: "o7", kind: "closed", tool: "bash", text: "1 fail", sig, from: 2, m: 5 });

  it("keeps an issue with a signature closed when the cited error is another problem's", () => {
   const block = signed();
   const counters = run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts: [failingAt("execute bash bun run build")] }));
   expect(counters).toMatchObject({ opsApplied: 0, opsRejected: 1, reopenOpsRejected: 1 });
   expect(block.entries[2]).toMatchObject({ status: "closed", closedGen: 2, ev: ["e0", "e1"] });
   expect(block.notes ?? []).not.toContain("reopened i3");
   // An untyped error cited beside the other problem's does not rescue it.
   const mixed = signed();
   run(mixed, [{ op: "reopen", id: "i3", ev: ["m0", "m2"] }], ctx({ isErrorResult: (index) => index <= 2, facts: [failingAt("execute bash bun run build"), { ...failingAt("", 0), sig: undefined }] }));
   expect(mixed.entries[2].status).toBe("closed");
  });

  it("reads the error behind a cited index from the fact that names it, also once a later run resolved it", () => {
   const other = signed();
   run(other, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts: [resolvedAt("execute bash bun run build")] }));
   expect(other.entries[2].status).toBe("closed");
   const own = signed();
   run(own, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts: [resolvedAt("execute bash bun test")] }));
   expect(own.entries[2].status).toBe("closed");
   const again = signed();
   run(again, [{ op: "reopen", id: "i3", ev: ["m6"] }], ctx({
    entryIds: [...ctx().entryIds, "e6"], isErrorResult: index => index === 2 || index === 6,
    facts: [resolvedAt("execute bash bun test"), failingAt("execute bash bun test", 6)],
   }));
   expect(again.entries[2].status).toBe("open");
   // Evidence by fact id still resolves to the message carrying the fact, the retry, as before.
   const byId = signed();
   const counters = run(byId, [{ op: "reopen", id: "i3", ev: ["o7"] }], ctx({ isErrorResult: (index) => index === 2, facts: [resolvedAt("execute bash bun test")] }));
   expect(counters.reopenOpsRejected).toBe(1);
   expect(byId.entries[2].status).toBe("closed");
  });

  it("reopens it only when a cited error carries the issue's full signature: the tool prefix and another free-form class are another problem", () => {
   for (const sig of ["execute bash bun test", "free\0bash\0exit 1"]) {
    const block = signed();
    Object.assign(block.entries[2], { sig });
    run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts: [failingAt(sig)] }));
    expect(block.entries[2].status).toBe("open");
   }
   for (const [entrySig, factSig] of [["free\0bash", "free\0bash\0exit 1"], ["free\0bash\0exit 1", "free\0bash"], ["free\0bash\0exit 1", "free\0bash\0timeout"]]) {
    const block = signed();
    Object.assign(block.entries[2], { sig: entrySig });
    run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts: [failingAt(factSig)] }));
    expect(block.entries[2].status).toBe("closed");
   }
   // Another problem's error cited beside its own does not hold the reopen back.
   const beside = signed();
   run(beside, [{ op: "reopen", id: "i3", ev: ["m0", "m2"] }], ctx({ isErrorResult: (index) => index <= 2, facts: [failingAt("execute bash bun test", 0), failingAt("execute bash bun run build")] }));
   expect(beside.entries[2]).toMatchObject({ status: "open", ev: ["e0", "e1", "e2"] });
  });

  it("counts only the cited error results: a passing run's signature is no error, and an orphan error keeps the untyped rule", () => {
   // The shapes the scan emits: a passing run at m1, an open error at m3, an error without a signature at m4.
   const scan = [
    { id: "o0", kind: "run", tool: "bash", sig: "execute bash bun test", text: "passed", m: 1, ok: true },
    { id: "o1", kind: "open", tool: "bash", sig: "execute bash bun run build", text: "build failed", m: 3 },
    { id: "o2", kind: "open", tool: "unknown", sig: undefined, text: "spawn failed", m: 4 },
   ] as EvidenceContext["facts"];
   const isErrorResult = (index: number) => index === 3 || index === 4;
   // Its own passing run cited beside another problem's error is not its error.
   const own = signed();
   const refused = run(own, [{ op: "reopen", id: "i3", ev: ["m3", "m1"] }], ctx({ isErrorResult, facts: scan }));
   expect(refused).toMatchObject({ opsApplied: 0, reopenOpsRejected: 1 });
   expect(own.entries[2]).toMatchObject({ status: "closed", ev: ["e0", "e1"] });
   // A cited error nobody typed says nothing, whatever passing run is cited beside it.
   const untyped = signed();
   Object.assign(untyped.entries[2], { sig: "execute bash bun lint" });
   const allowed = run(untyped, [{ op: "reopen", id: "i3", ev: ["m4", "m1"] }], ctx({ isErrorResult, facts: scan }));
   expect(allowed).toMatchObject({ opsApplied: 1, reopenOpsRejected: 0 });
   expect(untyped.entries[2].status).toBe("open");
  });
  it("an error the scan could not type still reopens it: nothing says that error is another problem's", () => {
   for (const facts of [[], [{ ...failingAt("", 2), sig: undefined }]]) {
    const block = signed();
    const counters = run(block, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2, facts }));
    expect(counters.opsApplied).toBe(1);
    expect(block.entries[2].status).toBe("open");
   }
  });
  it("rejects a tombstone two generations old and a superseded entry", () => {
    const old = withTombstone(1);
    run(old, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2 }));
    expect(old.entries[2].status).toBe("closed");
    const gone = withTombstone(2, "superseded");
    run(gone, [{ op: "reopen", id: "i3", ev: ["m2"] }], ctx({ isErrorResult: (index) => index === 2 }));
    expect(gone.entries[2].status).toBe("superseded");
  });

  it("allows re-adding the same text as a new entry", () => {
    const block = withTombstone(2);
    run(block, [{ op: "add", kind: "issue", text: "Parser fails on nested lists." }]);
    expect(block.entries.at(-1)).toMatchObject({ id: "i4", status: "open" });
  });
});

describe("fitBlock", () => {
  const entry = (id: string, kind: BlockEntry["kind"], over: Partial<BlockEntry> = {}): BlockEntry =>
    ({ id, kind, text: id, status: "open", origin: "model", ev: [], gen: 3, born: 3, ...over });

  it("removes a tombstone once closedGen < gen and keeps one closed this generation", () => {
    const block = emptyBlock();
    block.gen = 5;
    block.entries = [
      entry("i1", "issue", { status: "closed", closedGen: 3 }),
      entry("i2", "issue", { status: "closed", closedGen: 4 }),
      entry("i3", "issue", { status: "closed", closedGen: 5 }),
      entry("c4", "constraint", { status: "superseded", closedGen: 5 }),
    ];
    fitBlock(block);
    expect(ids(block)).toEqual(["i3:closed", "c4:superseded"]);
    expect(block.notes).toContain("Dropped: 2 tombstones older than a generation");
  });

  it("does not evict a refreshed decision when another decision fills the last slot", () => {
    const block = { ...emptyBlock(), gen: 1 };
    run(block, Array.from({ length: 30 }, (_, n) => ({ op: "add", kind: "decision", text: "Choice " + n })));
    block.gen++;
    run(block, [
      { op: "add", kind: "decision", text: "Choice 0", ev: ["m4"] },
      { op: "add", kind: "decision", text: "A new choice" },
    ]);
    fitBlock(block);
    expect(block.entries).toHaveLength(30);
    expect(block.entries.find(entry => entry.id === "d1")?.ev).toEqual(["e4"]);
    expect(block.entries.some(entry => entry.id === "d2")).toBe(false);
  });

  it("keeps every open constraint and issue, even the 100th, and drops only the oldest decisions beyond 30 (case 20)", () => {
    const block = emptyBlock();
    block.gen = 5;
    block.entries = [
      ...Array.from({ length: 100 }, (_, n) => entry("c" + (n + 1), "constraint", { born: n })),
      ...Array.from({ length: 100 }, (_, n) => entry("i" + (n + 1), "issue", { born: n })),
      ...Array.from({ length: 35 }, (_, n) => entry("d" + (n + 1), "decision", { born: n })),
    ];
    expect(fitBlock(block)).toBe(5);
    expect(block.entries.filter((entry) => entry.kind === "constraint")).toHaveLength(100);
    expect(block.entries.filter((entry) => entry.kind === "issue")).toHaveLength(100);
    const decisions = block.entries.filter((entry) => entry.kind === "decision");
    expect(decisions).toHaveLength(30);
    expect(decisions[0].id).toBe("d6");
    expect(block.notes).toContain("Dropped: 5 oldest decisions beyond 30");
  });
});

describe("applyOps: review findings", () => {
  it("H4 needs one cited message that is both later than the entry's evidence and authoritative", () => {
    // c1's last evidence is m4; m1 is an earlier user message and m5 a later non-user one.
    const block = seeded();
    block.entries[0].ev = ["e4"];
    const oneUserMessage = ctx({ isUser: (index) => index === 1 });
    const counters = run(block, [{ op: "close", id: "c1", ev: ["m1", "m5"] }], oneUserMessage);
    expect(block.entries[0].status).toBe("open");
    expect(counters).toMatchObject({ opsApplied: 0, supersedeOpsRejected: 1, opsRejected: 1 });
    const later = seeded();
    run(later, [{ op: "close", id: "c1", ...withdraw, ev: ["m4", "m2"] }]);
    expect(later.entries[0].status).toBe("open");
    run(later, [{ op: "close", id: "c1", ...withdraw }]);
    expect(later.entries[0].status).toBe("closed");
  });

  it("H2 holds for a supersede: a constraint that replaces another is a contained quote, never model text", () => {
    const block = seeded();
    const counters = run(block, [{ op: "supersede", id: "c2", text: "use pnpm", ev: ["m4"] }]);
    expect(block.entries.map((entry) => entry.id + ":" + entry.status + ":" + entry.origin)).toEqual(["c1:open:user", "c2:open:peer", "i3:open:model"]);
    expect(counters).toMatchObject({ textOnlyConstraintOpsRejected: 1, opsRejected: 1, opsApplied: 0 });
  });

  it("an unknown kind is an invalid op and stores nothing", () => {
    const block = seeded();
    const counters = run(block, [{ op: "add", kind: "error", text: "boom" } as unknown as BlockOp]);
    expect(counters.opsInvalid).toBe(1);
    expect(block.entries).toHaveLength(3);
    expect(block.seq).toBe(4);
  });

  it("a peer that quotes the user verbatim stays a peer entry (case 42)", () => {
    const block = seeded();
    const literals = new Map(ctx().literals as Map<string, BlockLiteral>);
    literals.set("L9", { text: "Ask the lead first.", role: "constraint", entryId: "e6", origin: "peer", from: "someone-else" });
    const counters = run(block, [{ op: "add", kind: "constraint", lit: "L9", ev: ["m3"] }], ctx({ literals }));
    expect(block.entries.at(-1)).toMatchObject({ origin: "peer", from: "someone-else", text: "Ask the lead first." });
    expect(counters.opsApplied).toBe(1);
  });

  it("the user's own words outrank a peer's copy of them: the twin becomes a user constraint and the op is a counted no-op", () => {
    const block = seeded();
    const literals = new Map(ctx().literals as Map<string, BlockLiteral>);
    literals.set("L8", { text: "Ship the release today.", role: "constraint", entryId: "e5", origin: "user" });
    const counters = run(block, [{ op: "add", kind: "constraint", lit: "L8", intent: "standing", ev: ["m5"] }], ctx({ literals }));
    expect(block.entries).toHaveLength(3);
    expect(block.entries[1]).toMatchObject({ id: "c2", origin: "user", ev: ["e0", "e5"] });
    expect(block.entries[1].from).toBeUndefined();
    expect(counters).toMatchObject({ opsSkipped: 1, opsApplied: 0 });
  });
});

describe("issue signatures, as reviewed", () => {
 const fact = { id: "o0", kind: "open", tool: "bash", text: "1 fail", sig: "execute bash bun test", m: 2 } as EvidenceContext["facts"][number];
 const opening = (ev: string[]): BlockOp => ({ op: "add", kind: "issue", text: "bun test fails", ev });

 it("an issue copies the signature of a failing fact its evidence cites by the result message", () => {
  const cited = seeded();
  run(cited, [opening(["m2"])], ctx({ facts: [fact] }));
  expect(cited.entries.at(-1)?.sig).toBe("execute bash bun test");
 });

 it("citing the call instead leaves the issue without a signature: only a reducer op can close it", () => {
  const uncited = seeded();
  run(uncited, [opening(["m1"])], ctx({ facts: [fact] }));
  expect(uncited.entries.at(-1)?.sig).toBeUndefined();
 });

 it("a fact can close an issue, not supply a user withdrawal", () => {
  const block = seeded();
  const counters = run(block, [
   { op: "close", id: "c1", ...withdraw, ev: ["o0"] },
   { op: "close", id: "i3", ev: ["o0"] },
  ], ctx({ facts: [{ ...fact, kind: "closed", m: 2 }] }));
  expect(counters).toMatchObject({ opsApplied: 1, opsRejected: 1 });
  expect(block.entries[2].ev).toEqual(["e0", "e2"]);
  expect(ids(block)).toEqual(["c1:open", "c2:open", "i3:closed"]);
 });

 it("an issue added again with the signature of an open issue refreshes that entry instead of adding a twin", () => {
  const block = seeded();
  const counters = run(block, [{ op: "add", kind: "issue", text: "bun test fails", ev: ["m2"] }, { op: "add", kind: "issue", text: "bun test fails on the new file", ev: ["m2", "m4"] }], ctx({ facts: [fact] }));
  expect(counters.opsApplied).toBe(1);
  expect(counters.opsSkipped).toBe(1);
  expect(block.entries.slice(3)).toEqual([{ id: "i4", kind: "issue", text: "bun test fails on the new file", status: "open", origin: "model", ev: ["e2", "e4"], sig: "execute bash bun test", gen: 3, born: 3 }]);
 });

 it("an issue refreshed by a later add is dated to this generation and keeps the one it was born in", () => {
  const block = seeded();
  block.entries.push({ id: "i4", kind: "issue", text: "bun test fails", status: "open", origin: "model", sig: "execute bash bun test", ev: ["e2"], gen: 2, born: 2 });
  block.seq = 5;
  run(block, [{ op: "add", kind: "issue", text: "bun test fails again", ev: ["m2"] }], ctx({ facts: [fact] }));
  expect(block.entries.at(-1)).toMatchObject({ id: "i4", text: "bun test fails again", gen: 3, born: 2 });
 });

 it("a peer entry carries the id of the message it quotes, and drops it with the sender when the user's own words replace it", () => {
  const block = seeded();
  const context = { ...ctx(), literals: new Map([...ctx().literals, ["L9", { text: "Report at review-ready.", entryId: "e4", role: "constraint", origin: "user" }]]) };
  run(block, [{ op: "add", kind: "constraint", lit: "L7" }], context);
  expect(block.entries.at(-1)).toMatchObject({ origin: "peer", from: "sc-techlead", messageId: "92a0dec0aff638d7" });
  run(block, [{ op: "add", kind: "constraint", lit: "L9", intent: "standing" }], context);
  expect(block.entries.at(-1)).toMatchObject({ origin: "user" });
  expect(block.entries.at(-1)).not.toHaveProperty("from");
  expect(block.entries.at(-1)).not.toHaveProperty("messageId");
 });

 it("a stored peer entry may carry its message id; anything but a string makes the block unreadable", () => {
  const block = seeded();
  block.entries[1]!.messageId = "92a0dec0aff638d7";
  expect(isBlockRecord(JSON.parse(JSON.stringify(block)))).toBe(true);
  block.entries[1]!.messageId = 7 as unknown as string;
  expect(isBlockRecord(block)).toBe(false);
 });

 it("a goal imported from the earlier version is one line and bounded, tighter on a small budget", () => {
  const legacy = { goal: "Ship   it.\n\nNow. " + "G".repeat(5_000), constraints: [], decisions: [], unresolvedErrors: [], openLoops: [] };
  const whole = "Ship it. Now. " + "G".repeat(5_000);
  expect(importLegacyState(emptyBlock(), legacy).goal).toBe(whole.slice(0, goalBound()));
  expect(importLegacyState(emptyBlock(), legacy, 3_000).goal).toBe(whole.slice(0, goalBound(3_000)));
 });

 it("the bound is 1,200 characters, and a sixteenth of the budget in characters where that is smaller", () => {
  expect(goalBound(Number.POSITIVE_INFINITY)).toBe(1_200);
  expect(goalBound(7_500)).toBe(1_200);
  expect(goalBound(7_499)).toBe(1_199);
  // The smallest profile budget: 480 characters, where it was 240.
  expect(goalBound(3_000)).toBe(480);
  expect(boundGoal("G".repeat(2_000), 3_000)).toBe("G".repeat(480));
  expect(boundGoal("G".repeat(2_000))).toHaveLength(1_200);
 });

 it("an issue imported from the earlier version has no signature: after the upgrade only a reducer op closes it", () => {
  const block = importLegacyState(emptyBlock(), { goal: null, constraints: [], decisions: [], unresolvedErrors: [{ message: "tsc fails", tool: "bash" }], openLoops: [] });
  expect(block.entries.filter((entry) => entry.kind === "issue").map((entry) => [entry.text, entry.sig])).toEqual([["bash: tsc fails", undefined]]);
 });
});

describe("legacy import origins (constraint-origin, spec 15.6)", () => {
 const legacy = (constraints: Array<{ text: string; origin?: unknown }>) => importLegacyState(emptyBlock(), { goal: null, constraints: constraints as never, decisions: [], unresolvedErrors: [], openLoops: [] });

 it("imports origin human as user; no origin and every unknown or forged value as model, never a user quote", () => {
  const block = legacy([
   { text: "Never rebase.", origin: "human" },
   { text: "Keep diffs small." },
   { text: "Run the linter.", origin: "user" },
   { text: "Ship on Friday.", origin: "peer" },
   { text: "Never amend.", origin: "HUMAN" },
   { text: "Always squash.", origin: { forged: true } },
  ]);
  expect(block.entries.map((entry) => [entry.text, entry.origin])).toEqual([
   ["Never rebase.", "user"], ["Keep diffs small.", "model"], ["Run the linter.", "model"],
   ["Ship on Friday.", "model"], ["Never amend.", "model"], ["Always squash.", "model"],
  ]);
 });

 it("skips non-live constraint text instead of importing it as a rule", () => {
  const block = legacy([{ text: "[x] Shipped the release", origin: "human" }, { text: "- **Working on a.ts** [high]: must use tabs" }, { text: "Never rebase.", origin: "human" }]);
  expect(block.entries.map((entry) => entry.text)).toEqual(["Never rebase."]);
 });
});

describe("isBlockRecord", () => {
 const entry = (over: Record<string, unknown> = {}) => ({ id: "c1", kind: "constraint", text: "Keep this.", status: "open", origin: "user", ev: [], gen: 1, born: 1, ...over });
 const block = (over: Record<string, unknown> = {}) => ({ ...emptyBlock(), seq: 2, entries: [entry()], ...over });
 const unreadable: Record<string, unknown> = {
  "an empty object": {},
  "another version": block({ v: 2 }),
  "a generation that is not an integer": block({ gen: 1.5 }),
  "an id counter that is not an integer": block({ seq: "2" }),
  "a goal that is neither text nor null": block({ goal: 7 }),
  "a cover that is not a pair of entry ids": block({ cover: { from: "", to: 4 } }),
  "entries that are not an array": block({ entries: "c1" }),
  "an entry that is not an object": block({ entries: [null] }),
  "an entry without an id": block({ entries: [entry({ id: undefined })] }),
  "an unknown kind": block({ entries: [entry({ kind: "note" })] }),
  "an unknown status": block({ entries: [entry({ status: "done" })] }),
  "an unknown origin": block({ entries: [entry({ origin: "tool" })] }),
  "text that is not a string": block({ entries: [entry({ text: 5 })] }),
  "evidence that is not a list of strings": block({ entries: [entry({ ev: ["e1", 2] })] }),
  "a birth that is not an integer": block({ entries: [entry({ born: "1" })] }),
  "a signature that is not a string": block({ entries: [entry({ sig: 7 })] }),
  "a rejected alternative that is not a string": block({ entries: [entry({ rejected: ["x"] })] }),
  "a closing generation that is not an integer": block({ entries: [entry({ status: "closed", closedGen: "1" })] }),
  "notes that are not a list of strings": block({ notes: "Dropped: 1" }),
  "a history that is not an array": block({ recent: "gen 1: done" }),
  "a duplicate id": block({ seq: 3, entries: [entry(), entry()] }),
  "an id counter that would reuse an id": block({ seq: 1 }),
  "an id counter that would reuse the largest id": block({ seq: 10, entries: [entry({ id: "d10" })] }),
 };

 it.each(Object.entries(unreadable))("refuses %s", (_label, value) => {
  expect(isBlockRecord(value)).toBe(false);
 });

 it("reads an empty block, closed and peer entries, fields left undefined by a run, a counter past the largest id, and fields it does not know", () => {
  expect(isBlockRecord(emptyBlock())).toBe(true);
  const closed = entry({ status: "closed", closedGen: 1, gen: 2 });
  const peer = { id: "i10", kind: "issue", text: "bash: tsc fails", status: "open", origin: "peer", from: "sc-techlead", ev: ["e3"], gen: 1, born: 1, sig: "bash tsc", extra: "kept" };
  expect(isBlockRecord({ ...block({ seq: 11, entries: [closed, peer] }), goal: "Ship it", notes: ["Dropped: 1"], extra: { kept: true } })).toBe(true);
  expect(isBlockRecord(block({ entries: [entry({ closedGen: undefined, by: undefined })] }))).toBe(true);
  // A block written before the history existed is one with no history.
  expect(isBlockRecord({ ...block(), recent: [{ kind: "said", text: "Ship it.", gen: 1, from: "sc-techlead", messageId: "m1" }, { kind: "done", text: "Fixed", gen: 1 }] })).toBe(true);
  expect(block().recent).toBeUndefined();
 });
});

describe("applyOps on output with shapes it cannot use", () => {
 it("nothing in an op throws: an op the applier cannot use is skipped and counted", () => {
  const block = seeded();
  const counters = run(block, [
   { op: "add", kind: "decision", text: ["a"], ev: ["m1"] },
   { op: "update", id: "c1", rejected: 5, ev: { m: 1 } },
   { op: "close", id: "i3", ev: {} },
   "close c1", null,
  ] as unknown as BlockOp[], ctx(), { droppedOps: 2 });
  // A malformed update must not even refresh a user entry's generation.
  expect(counters).toMatchObject({ opsInvalid: 4, opsRejected: 3, opsApplied: 0 });
  expect(block.entries[0].gen).toBe(2);
  expect(block.entries.find((entry) => entry.id === "c1")?.rejected).toBeUndefined();
  expect(block.entries.find((entry) => entry.id === "i3")?.status).toBe("open");
 });
});

describe("an entry is stored only under one of the engine's kinds", () => {
 /** The branch after one generation: the base A, then the block the generation wrote, as the session file holds it. */
 const branchAfter = (written: ContinuityBlock) => {
  const stored = JSON.parse(JSON.stringify(written)) as ContinuityBlock;
  const branch = [{ type: "compaction", id: "A", details: { engine: "block/1", block: seeded() } }, { type: "compaction", id: "B", details: { engine: "block/1", block: stored } }];
  return { stored, branch };
 };
 const ids = (block: ContinuityBlock) => block.entries.map((entry) => entry.id + ":" + entry.kind + ":" + entry.status);

 it.each([
  ["an add without a kind", { op: "add", text: "no kind here", ev: ["m1"] }],
  ["an add with a kind off the object's prototype", { op: "add", kind: "toString", text: "proto kind", ev: ["m1"] }],
  ["a supersede with a kind off the object's prototype", { op: "supersede", id: "c1", kind: "constructor", text: "x", ev: ["m1"] }],
 ] as const)("%s is invalid and stores nothing: the next generation still reads the block", (_label, raw) => {
  const block = seeded();
  const out = validateReducerOutput({ ops: [raw], done: [], inFlight: [], next: [] })!;
  expect(run(block, out.ops)).toMatchObject({ opsInvalid: 1, opsApplied: 0 });
  expect(ids(block)).toEqual(["c1:constraint:open", "c2:constraint:open", "i3:issue:open"]);
  const { stored, branch } = branchAfter(block);
  expect(isBlockRecord(stored)).toBe(true);
  expect(findBase(branch).baseEntryId).toBe("B");
 });

 it("a decision or an issue is superseded on later evidence alone; only a constraint or a peer entry needs authority over it", () => {
  const block = seeded();
  block.entries.push(
   { id: "d4", kind: "decision", text: "Use name-only signatures.", status: "open", origin: "model", ev: ["e1"], gen: 2, born: 2 },
   { id: "i5", kind: "issue", text: "Parser fails on nested lists.", status: "open", origin: "model", sig: "run bun test", ev: ["e1"], gen: 2, born: 2 },
  );
  block.seq = 6;
  // m3 is a peer's later message, with no authority over either entry.
  const counters = run(block, [
   { op: "supersede", id: "d4", text: "Use content hashes.", ev: ["m3"] },
   { op: "supersede", id: "i5", text: "Parser fails on nested lists in v2.", ev: ["m3"] },
  ]);
  expect(counters.supersedeOpsRejected).toBe(0);
  expect(counters.opsApplied).toBe(2);
  expect(ids(block)).toEqual(["c1:constraint:open", "c2:constraint:open", "i3:issue:open", "d4:decision:superseded", "i5:issue:superseded", "d6:decision:open", "i7:issue:open"]);
 });

 it("uses the replacement issue's own failed command and never inherits an unrelated one", () => {
  const block = seeded();
  block.entries[2].sig = "bun test";
  run(block, [{ op: "supersede", id: "i3", text: "Build failed", ev: ["m2"] }], ctx({
   facts: [{ kind: "open", id: "o2", tool: "bash", m: 2, sig: "bun run build", text: "compile error" }],
  }));
  expect(block.entries.at(-1)?.sig).toBe("bun run build");
 });

 it("a supersede without a kind keeps the entry's kind", () => {
  const block = seeded();
  expect(run(block, [{ op: "supersede", id: "c1", ...replace }])).toMatchObject({ opsApplied: 1, opsInvalid: 0 });
  expect(block.entries.find((entry) => entry.id === "c1")).toMatchObject({ status: "superseded" });
  expect(block.entries.at(-1)).toMatchObject({ kind: "constraint", status: "open" });
  const { stored, branch } = branchAfter(block);
  expect(isBlockRecord(stored)).toBe(true);
  expect(findBase(branch).baseEntryId).toBe("B");
 });

 it("whatever the reducer writes, the next generation reads: seeded op lists survive the round trip", () => {
  let seed = 11;
  const next = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
  const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
  const verbs = ["add", "update", "close", "reopen", "supersede", "teleport", 5, undefined];
  const kinds = ["constraint", "decision", "issue", "toString", "constructor", "__proto__", "", 7, undefined];
  // L7 is the peer literal that carries a message id.
  const values = [undefined, "", "c1", "d9", 3, "L1", "L3", "L7", "L99", "Keep this.", "x".repeat(400), ["a"], {}];
  const evidences = [undefined, [], ["m1"], ["m1", 7], {}, "m2"];
  for (let round = 0; round < 300; round++) {
   const ops: unknown[] = Array.from({ length: next(6) }, () => ({ op: pick(verbs), kind: pick(kinds), id: pick(values), lit: pick(values), text: pick(values), rejected: pick(values), ev: pick(evidences) }));
   // The first round always holds the two ops that showed the hole.
   if (round === 0) ops.push({ op: "add", text: "no kind here", ev: ["m1"] }, { op: "add", kind: "toString", text: "proto kind", ev: ["m1"] });
   const out = validateReducerOutput({ ops, done: [], inFlight: [], next: [] });
   const block = { ...structuredClone(seeded()), gen: 3 };
   if (out) run(block, out.ops);
   const { stored, branch } = branchAfter(block);
   expect(isBlockRecord(stored)).toBe(true);
   expect(findBase(branch).baseEntryId).toBe("B");
  }
 });
});

describe("recent history", () => {
 const quote = (text: string, from = "sc-techlead", messageId?: string) => ({ text, from, origin: "peer" as const, m: 0, messageId });
 const outcome = (t: string) => ({ t, s: "observed" as const });
 const none = { ops: [], done: [], inFlight: [], next: [] };
 const sourced = (block: ContinuityBlock) => (block.recent ?? []).map((item) => item.text + " " + item.by);
 const lines = (block: ContinuityBlock) => (block.recent ?? []).map((item) => item.kind + " " + item.gen + (item.from ? " " + item.from : "") + ": " + item.text);

 it("keeps four quotes and three outcomes of a generation, quotes first, with sender and generation", () => {
  const block = emptyBlock();
  block.gen = 5;
  appendRecent(block, { ops: [], done: [outcome("a"), { t: "b", s: "planned" }, outcome("c"), outcome("d\non two lines")], inFlight: [], next: [] },
   [quote("first", "alice", "m1"), quote("second", "bob", "m2"), quote("third", "alice", "m3"), quote("fourth", "carol", "m4"), quote("fifth", "user")]);
  // The oldest quote of the five is the one left out.
  expect(lines(block)).toEqual(["said 5 bob: second", "said 5 alice: third", "said 5 carol: fourth", "said 5 user: fifth", "done 5: b", "done 5: c", "done 5: d on two lines"]);
  expect(block.recent?.[0]).toEqual({ kind: "said", text: "second", gen: 5, from: "bob", origin: "peer", by: "filled", messageId: "m2" });
 });

 it("a quote is one line of at most 400 characters, and a message already quoted is not quoted twice", () => {
  const block = emptyBlock();
  block.gen = 2;
  appendRecent(block, none, [quote("x".repeat(900)), quote("again by id", "sc-techlead", "m9")]);
  block.gen = 3;
  appendRecent(block, none, [quote("again by id", "sc-techlead", "m9"), quote("x".repeat(900), "user"), quote("new", "sc-techlead", "m10")]);
  expect(block.recent?.map((item) => item.gen + ":" + item.text.slice(0, 10))).toEqual(["2:" + "x".repeat(10), "2:again by i", "3:new"]);
  expect(block.recent?.[0].text).toHaveLength(400);
 });

 it("the newest two generations keep their bucket; an older one keeps two outcomes clipped to 120 chars and its quote with the most literals as head plus literals", () => {
  const block = emptyBlock();
  block.gen = 1;
  // The hashes sit past the 160-char head; only the appended literals can carry them.
  const task = "TASK from sc-techlead: review memory checkpoint 2, then report back on the thread with the verdict list. " + "detail ".repeat(14) + "range 00a76fc..b927b7e";
  appendRecent(block, { ops: [], done: [outcome("first " + "x".repeat(200)), outcome("second"), outcome("third")], inFlight: [], next: [] },
   [quote("no identifiers here at all, just prose that goes on for a while and says nothing quotable"), quote(task, "sc-techlead", "m1")]);
  block.gen = 2;
  fitBlock(block);
  expect(block.recent).toHaveLength(5);
  block.gen = 3;
  fitBlock(block);
  expect(lines(block)).toEqual(["said 1 sc-techlead: " + task.slice(0, 160) + " [… " + (task.length - 160) + " chars] 00a76fc b927b7e", "done 1: second", "done 1: third"]);
  // Compressing again at a later generation changes nothing.
  block.gen = 4;
  fitBlock(block);
  expect(lines(block)[0]).toContain("[… " + (task.length - 160) + " chars] 00a76fc b927b7e");
 });

 it("keeps each aged outcome's identifiers with its own task across compactions", () => {
  const block = emptyBlock();
  block.gen = 1;
  const first = "Parser fix: ".padEnd(116, "x") + " a3b5c7d after review.";
  const second = "Cache fix: ".padEnd(125, "y") + " f8e6d4c in cache.ts";
  appendRecent(block, { ...none, done: [outcome(first), outcome(second)] }, []);
  for (const gen of [1, 2, 3, 4]) {
   block.gen = gen;
   fitBlock(block);
   const [parser, cache] = block.recent!;
   if (gen <= 2) {
    expect(parser.text).toBe(first);
    expect(cache.text).toBe(second);
   } else {
    expect(parser.text.length).toBeLessThanOrEqual(120);
    expect(cache.text.length).toBeLessThanOrEqual(120);
   }
   expect(parser.text).toStartWith("Parser fix:");
   expect(quotableLiterals(parser.text)).toEqual(["a3b5c7d"]);
   expect(cache.text).toStartWith("Cache fix:");
   expect(quotableLiterals(cache.text)).toEqual(["f8e6d4c", "cache.ts"]);
  }
 });

 it("distinguishes a commit and a filename from longer references with the same prefix", () => {
  const block = emptyBlock();
  block.gen = 1;
  const text = "Fixed cache.tsx at b76ea493; " + "checked the report ".repeat(6) + "then cache.ts at b76ea49";
  appendRecent(block, { ...none, done: [outcome(text)] }, []);
  block.gen = 3;
  fitBlock(block);
  expect(quotableLiterals(block.recent![0].text)).toEqual(["cache.tsx", "b76ea493", "cache.ts", "b76ea49"]);
 });

 it("does not count a filename cut at the boundary as a shorter file named later", () => {
  const block = emptyBlock();
  block.gen = 1;
  const text = "Reviewed ".padEnd(111, "x") + " cache.tsx before fixing cache.ts";
  appendRecent(block, { ...none, done: [outcome(text)] }, []);
  block.gen = 3;
  fitBlock(block);
  const line = block.recent![0].text;
  expect(quotableLiterals(line)).toEqual(["cache.tsx", "cache.ts"]);
  expect(line.length).toBeLessThanOrEqual(120);
 });

 it("does not turn a repeated filename into a different file when the head ends inside it", () => {
  const block = emptyBlock();
  block.gen = 1;
  const text = "Fixed cache.tsx and " + "checked ".repeat(11) + "abc cache.tsx after review.";
  appendRecent(block, { ...none, done: [outcome(text)] }, []);
  block.gen = 3;
  fitBlock(block);
  expect(quotableLiterals(block.recent![0].text)).toEqual(["cache.tsx"]);
 });

 it("does not invent a shorter extension when the whole path exceeds the line budget", () => {
  const block = emptyBlock();
  block.gen = 1;
  const long = "src/" + "x".repeat(112) + ".tsx.map";
  appendRecent(block, { ...none, done: [outcome(long)] }, []);
  block.gen = 3;
  fitBlock(block);
  const line = block.recent![0].text;
  expect(line).toStartWith("src/");
  expect(line).toEndWith("…");
  expect(line.length).toBeLessThanOrEqual(120);
  expect(quotableLiterals(line)).toEqual([]);
 });

 it("does not duplicate identifiers or exceed the aged line budget for a long path", () => {
  const block = emptyBlock();
  block.gen = 1;
  const pair = "Fixed a1b2c3d then " + "reviewed the patch ".repeat(6) + "at b2c3d4e";
  const long = "Wrote docs/" + "nested/".repeat(18) + "report.md";
  appendRecent(block, { ...none, done: [outcome(pair), outcome(long)] }, []);
  block.gen = 3;
  fitBlock(block);
  const [fix, file] = block.recent!;
  expect(fix.text.match(/a1b2c3d/g)).toHaveLength(1);
  expect(fix.text).toContain("b2c3d4e");
  expect(file.text.length).toBeLessThanOrEqual(120);
  expect(file.text).toEndWith("…");
 });

 it("keeps the original omission count when an aged quote has no identifiers", () => {
  const block = emptyBlock();
  block.gen = 1;
  appendRecent(block, none, [quote("x".repeat(400))]);
  for (const gen of [3, 4]) {
   block.gen = gen;
   fitBlock(block);
   expect(block.recent![0].text).toBe("x".repeat(160) + " [… 240 chars]");
  }
 });

 it("between quotes with as many literals the newest is kept, and a quote shorter than the head is left whole", () => {
  const block = emptyBlock();
  block.gen = 1;
  appendRecent(block, none, [quote("short quote"), quote("see a1b2c3d here", "alice", "m1"), quote("see e4f5a6b there", "bob", "m2")]);
  block.gen = 3;
  fitBlock(block);
  expect(lines(block)).toEqual(["said 1 bob: see e4f5a6b there"]);
  block.gen = 2;
  appendRecent(block, none, [quote("short quote")]);
  block.gen = 4;
  fitBlock(block);
  expect(lines(block)).toEqual(["said 1 bob: see e4f5a6b there", "said 2 sc-techlead: short quote"]);
 });

 it("over 1,500 tokens the oldest quotes go first and the outcomes last", () => {
  const block = emptyBlock();
  for (let gen = 1; gen <= 8; gen++) {
   block.gen = gen;
   appendRecent(block, { ops: [], done: [outcome("outcome " + gen + " " + "y".repeat(96))], inFlight: [], next: [] },
    Array.from({ length: 4 }, (_, k) => quote(("quote " + gen + "." + k + " ").padEnd(400, "q"), "peer" + k, "m" + gen + "." + k)));
   fitBlock(block);
  }
  const kinds = lines(block).map((line) => line.split(":")[0]);
  for (let gen = 1; gen <= 8; gen++) expect(kinds).toContain("done " + gen);
  const quoted = (block.recent ?? []).filter((item) => item.kind === "said").map((item) => item.gen);
  expect(Math.min(...quoted)).toBeGreaterThan(1);
  expect(quoted).toEqual([...quoted].sort((a, b) => a - b));
 });

 it("quotable literals are commit hashes and file references, once each, in order of appearance", () => {
  expect(quotableLiterals("review 00a76fc..b927b7e in packages/compact/src/engine/block.ts, see PLAN-STEPS.md and 00a76fc again; not added, effaced, 1.2.3, e.g. this"))
   .toEqual(["00a76fc", "b927b7e", "packages/compact/src/engine/block.ts", "PLAN-STEPS.md"]);
 });
 it("a nominated quote is kept wherever it sits; the other slots go to the quotes with the most identifiers, the newest first among equals", () => {
  const said = [
   quote("RULES: read-only, no edits; severity (Must/Should/Nice)", "sc-techlead", "m1"),
   quote("message two", "bob", "m2"),
   quote("see 00a76fc and PLAN-STEPS.md", "alice", "m3"),
   quote("message four", "carol", "m4"),
   quote("message five", "dave", "m5"),
   quote("message six", "erin", "m6"),
  ];
  const picked = selectQuotes(said, [0]);
  // Stored in window order: the nominated one, the one with identifiers, then the newest two of the rest.
  expect(picked.map((item) => item.text.slice(0, 12) + " " + item.by)).toEqual(["RULES: read- nominated", "see 00a76fc  filled", "message five filled", "message six filled"]);
  // An index off the list, or named twice, changes nothing.
  expect(selectQuotes(said, [0, 0, 9, -1]).map((item) => item.text)).toEqual(picked.map((item) => item.text));
  const block = emptyBlock();
  block.gen = 7;
  appendRecent(block, none, said, [0]);
  expect((block.recent ?? []).map((item) => item.by)).toEqual(["nominated", "filled", "filled", "filled"]);
 });

 it("the outcomes kept are the ones with the most identifiers, the newest first among equals, in their original order", () => {
  const block = emptyBlock();
  block.gen = 2;
  appendRecent(block, { ops: [], done: [outcome("Wrote PLAN-STEPS.md (90 steps, Held table)"), outcome("second"), outcome("third"), outcome("fourth")], inFlight: [], next: [] }, []);
  expect(sourced(block)).toEqual(["Wrote PLAN-STEPS.md (90 steps, Held table) outcome", "third outcome", "fourth outcome"]);
 });

 it("aging keeps an older generation's most informative outcomes, not its last ones", () => {
  const block = emptyBlock();
  block.gen = 1;
  appendRecent(block, { ops: [], done: [outcome("Wrote PLAN-STEPS.md (90 steps, Held table)"), outcome("Ran the tests"), outcome("all good")], inFlight: [], next: [] }, []);
  block.gen = 3;
  fitBlock(block);
  expect(sourced(block)).toEqual(["Wrote PLAN-STEPS.md (90 steps, Held table) outcome", "all good outcome"]);
 });

 it("a file the generation modified that no outcome names is added as an outcome of its own: the newest three at most, once, oldest first", () => {
  const block = emptyBlock();
  block.gen = 4;
  appendRecent(block, { ops: [], done: [outcome("Wrote report-sc-reviewer.md with 9 findings")], inFlight: [], next: [] }, [], [],
   ["/work/newest.ts", "/work/PLAN-STEPS.md", "/work/report-sc-reviewer.md", "/work/oldest.ts"]);
  expect(sourced(block)).toEqual(["Wrote report-sc-reviewer.md with 9 findings outcome", "Wrote /work/PLAN-STEPS.md file", "Wrote /work/newest.ts file"]);
 });

});
