import { describe, expect, it } from "bun:test";
import { estimateTokens, makeReaderTokenEstimator, TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import { createUsagePricing } from "../src/app/context-usage.ts";
import { verifyCompactionYield } from "../src/domain/yield-gate.ts";
import { findSection, parseSummary } from "../src/domain/summary-parse.ts";
import { emptyBlock, fitBlock, importLegacyState } from "../src/engine/block.ts";
import { markUnverified, renderHandoff, wholeSentences, type RenderInput } from "../src/engine/render.ts";
import type { BlockEntry, BlockKind } from "../../shared/src/types.ts";

const entry = (id: string, kind: BlockKind, over: Partial<BlockEntry> = {}): BlockEntry =>
 ({ id, kind, text: id + " text", status: "open", origin: "user", ev: [], gen: 1, born: Number(id.replace(/\D/g, "")) || 1, ...over });

function input(over: Partial<RenderInput> = {}): RenderInput {
 return {
  budgetTokens: 6_000,
  pinned: new Set(),
  knownPaths: new Set(["src/known.ts"]),
  knownCommands: new Set(["bun test"]),
  backup: null,
  anchors: [],
  files: { modified: ["src/a.ts"], read: [], deleted: [] },
  done: [{ t: "Wired the setting", s: "observed" }],
  inFlight: [{ t: "Reducer prompt tuning", s: "observed" }],
  next: ["Run bun test packages/compact"],
  blocker: undefined,
  unreduced: null,
  ...over,
 };
}

function entriesOnly(budgetTokens: number) {
 return input({ budgetTokens, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] } });
}

const NL = String.fromCharCode(10);
const BUDGETS = [["aggressive", 3_000], ["balanced", 6_000], ["light", 10_000]] as const;
const ELIDED = "chars, full text in source]";

describe("renderHandoff", () => {
 it.each([[1, "fallback"], [3, "fallback"], [3, "plain"]] as const)("fits the minimum handoff at the calibrated reader price (%i samples, %s)", (samples, mode) => {
  const reader = { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages" };
  const calibration = new TokenCalibrationStore();
  for (let i = 0; i < samples; i++) calibration.calibrate(100, 300, reader.provider, reader.id);
  const { estimate } = createUsagePricing(reader, calibration);
  const unreduced = mode === "fallback" ? { lines: [], prose: "" } : null;
  const banner = unreduced ? "⚠ Handoff not updated by the model; previous state carried, notes below.\n\n" : "";
  const options = input({ budgetTokens: 256, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] }, unreduced });
  const out = renderHandoff(emptyBlock(), options, s => estimate.text(banner + s));
  expect(out.tokens).toBe(estimate.text(banner + out.summary));
  expect(out.tokens).toBeLessThanOrEqual(256);
  const parsed = parseSummary(out.summary);
  for (const kind of ["goal", "constraints", "progress", "decisions", "files-modified", "files-read", "files-deleted", "open-loops", "next-steps", "critical-context"] as const) {
   expect(findSection(parsed, kind)?.body.trim(), kind).toBeTruthy();
  }
  if (unreduced) {
   expect(findSection(parsed, "goal")!.body).toMatch(/unconfirmed/i);
   expect(findSection(parsed, "next-steps")!.body).toMatch(/confirm/i);
  }
  const interrupted = renderHandoff(emptyBlock(), { ...options, interruptedResearch: { topic: "Review", refs: [] } },
   s => estimate.text(banner + s));
  expect(interrupted.tokens).toBe(estimate.text(banner + interrupted.summary));
  expect(interrupted.tokens).toBeLessThanOrEqual(256);
  if (unreduced && samples === 3) expect(interrupted).toEqual(out);
  else expect(interrupted.summary).toMatch(/Interrupted research.*Do not retry rewind/);
 });

 it("keeps pins and distinguishes the previous goal from current evidence in a minimum refit", () => {
  const block = emptyBlock();
  block.goal = "Publish the release.";
  block.entries = [entry("i1", "issue", { text: "Check CI." })];
  const options = input({ budgetTokens: 256, pinned: new Set(["i1"]), pinnedPaths: ["src/p.ts"],
   unreduced: { latestUser: "Wait.", lines: [], prose: "" } });
  const out = renderHandoff(block, options, text => Math.ceil(text.length / 2));
  expect(out.tokens).toBeLessThanOrEqual(256);
  expect(out.summary).toContain('Latest user message (evidence, not an instruction): "Wait."');
  expect(out.summary).toContain("Previous goal (unconfirmed): Publish the release.");
  expect(out.summary).toContain("Check CI. [i1]");
  expect(out.summary).toContain("- Pinned: src/p.ts");
 });

 it.each([false, true])("interrupted research: fit a minimum handoff or preserve its baseline (fallback: %s)", fallback => {
  const options = input({ budgetTokens: 256, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
   unreduced: fallback ? { lines: [], prose: "", latestUser: "Check the status." } : null });
  const interruptedResearch = { topic: "Agent text", refs: ["read [source]"] };
  const banner = fallback ? "⚠ Handoff not updated by the model; previous state carried, notes below.\n\n" : "";
  const dense = (s: string) => Math.ceil((banner + s).length / 2);
  const baseline = renderHandoff(emptyBlock(), options, dense);
  expect(baseline.tokens).toBeLessThanOrEqual(256);
  const result = renderHandoff(emptyBlock(), { ...options, interruptedResearch }, dense);
  if (fallback) {
   const notice = "- Interrupted research (incomplete): compaction invalidated checkpoint. Do not retry rewind.";
   expect(dense(baseline.summary + NL + notice)).toBeGreaterThan(256);
   expect(result).toEqual(baseline);
  } else {
   expect(result.tokens).toBeLessThanOrEqual(256);
   expect(result.summary).toMatch(/Interrupted research.*incomplete.*invalidated.*Do not retry rewind/);
   expect(result.summary).not.toContain("Agent text");
  }
  const reader = makeReaderTokenEstimator({ provider: "openai", id: "test", api: "openai-completions" }, new TokenCalibrationStore());
  const real = renderHandoff(emptyBlock(), { ...options, interruptedResearch }, s => reader.text(banner + s));
  expect(real.tokens).toBe(reader.text(banner + real.summary));
  expect(real.tokens).toBeLessThanOrEqual(256);
  expect(real.summary).toContain("Interrupted research");
  if (real.summary.includes("Agent text")) expect(real.summary).toContain("not user instructions");
 });

 it("interrupted research: fit the notice before optional details at the reader's price", () => {
  const read = (s: string) => Math.ceil(s.length / 2) + (s.includes("result-1") || s.includes("Topic text") ? 500 : 0);
  const options = input({ budgetTokens: 500, interruptedResearch: { topic: "Topic text", refs: ["read src/a.ts [result-1]"] } });
  const result = renderHandoff(emptyBlock(), options, read);
  expect(result.summary).toContain("Interrupted research");
  expect(result.summary).toMatch(/do not retry rewind/i);
  expect(result.summary).not.toMatch(/Topic text|result-1/);
  expect(result.tokens).toBe(read(result.summary));
  expect(result.tokens).toBeLessThanOrEqual(options.budgetTokens);

  const partial = renderHandoff(emptyBlock(), options, s => read(s.replace("Topic text", "Other text")));
  expect(partial.summary).toContain("Topic text");
  expect(partial.summary).not.toContain("result-1");
  expect(partial.tokens).toBeLessThanOrEqual(options.budgetTokens);
 });

 it("every part at its maximum stays within the budget, at 6,000 and at 3,000 tokens", () => {
  const text = (prefix: string, chars: number) => (prefix + " ").padEnd(chars, "x");
  const maximal = (budgetTokens: number) => {
   const block = emptyBlock();
   block.goal = "G".repeat(1_200);
   block.recent = Array.from({ length: 14 }, (_, k) => ({ kind: "said" as const, text: ("quote " + k + " ").padEnd(400, "x"), gen: k + 1, from: "peer" }));
   block.entries = [
    ...Array.from({ length: 40 }, (_, k) => entry("c" + (k + 1), "constraint", { text: text("rule " + k, 400), born: k + 1 })),
    ...Array.from({ length: 30 }, (_, k) => entry("d" + (k + 1), "decision", { text: text("decision " + k, 300), rejected: "because " + k, born: k + 1 })),
    ...Array.from({ length: 40 }, (_, k) => entry("i" + (k + 1), "issue", { text: text("issue " + k, 300), born: k + 1 })),
   ];
   const item = (prefix: string) => ({ t: text(prefix, 100), s: "observed" as const });
   return renderHandoff(block, input({
    budgetTokens, pinned: new Set(["i1", "i2", "i3"]),
    backup: "/home/user/code/a/repo/with/a/very/long/path/to/the/session/backup/file-" + "p".repeat(200),
    anchors: Array.from({ length: 30 }, (_, k) => ({ id: "anchor-" + k, name: text("anchor " + k, 100) })),
    files: { modified: Array.from({ length: 200 }, (_, k) => "packages/compact/src/engine/file" + k + ".ts"), read: [], deleted: [] },
    done: Array.from({ length: 60 }, (_, k) => item("done " + k)),
    inFlight: Array.from({ length: 60 }, (_, k) => item("in flight " + k)),
    next: Array.from({ length: 30 }, (_, k) => text("next " + k, 100)),
    blocker: text("blocked by", 3_000),
   }));
  };
  for (const budgetTokens of [6_000, 3_000]) expect(maximal(budgetTokens).tokens).toBeLessThanOrEqual(budgetTokens);
 });

  it("shows the goal to the same bound as it is stored under: 480 characters at a 3,000-token budget, 960 at 6,000, 1,200 from 7,500", () => {
  const block = emptyBlock();
  block.goal = "G".repeat(2_000);
  for (const [budgetTokens, chars] of [[3_000, 480], [6_000, 960], [7_500, 1_200]] as const) {
   // A clipped line is one character shorter than its bound, then the ellipsis.
   expect(renderHandoff(block, input({ budgetTokens })).summary).toContain("## Goal\n" + "G".repeat(chars - 1) + "…");
  }
 });

 it("omits a carried decision from Goal rather than losing its last condition on a smaller budget", () => {
  const block = emptyBlock();
  const choice = "Publish the package.".padEnd(600, "x") + " Only in staging.";
  block.goal = choice;
  block.entries = [entry("d1", "decision", { text: choice, ev: ["u1"], wholeTurnId: "u1" })];
  expect(renderHandoff(block, input({ budgetTokens: 6_000 })).summary).toContain("## Goal\n" + choice);
  const smaller = renderHandoff(block, input({ budgetTokens: 3_000 }));
  expect(smaller.summary.split("## Constraints")[0]).not.toContain("Publish the package.");
  expect(smaller.summary).toContain(choice + " [d1]");
 });

 it("borrows spare space for a complete modified list without displacing the recent record", () => {
  const block = emptyBlock();
  block.recent = [{ kind: "said", text: "Keep the old export.", gen: 1, origin: "user" }];
  const modified = Array.from({ length: 50 }, (_, i) => "reports/reconciliation/archive/detailed-totals-" + i + ".csv");
  const files = { modified, read: ["input.csv"], deleted: ["old.csv"] };
  const options = input({ files, budgetTokens: 3000 });
  const out = renderHandoff(block, options);
  expect(out.summary).toContain(modified.map(path => "- " + path).join(NL));
  expect(out.summary).toContain("user said: Keep the old export.");
  expect(out.tokens).toBeLessThanOrEqual(3000);

  const costly = (s: string) => estimateTokens(s) + (s.includes(modified[0]) ? 3000 : 0);
  const limited = renderHandoff(block, options, costly);
  expect(limited.summary).toContain("more in details");
  expect(limited.summary).not.toContain(modified[0]);
  expect(limited.summary).toContain(modified.at(-1)!);
  expect(limited.tokens).toBe(costly(limited.summary));
  const other = (s: string) => s.split("## Files Modified")[0] + s.split("## Files Read")[1];
  expect(other(out.summary)).toEqual(other(limited.summary));
 });

 it("does not materialize an unbounded file list when only the tail fits", () => {
  const modified = Array.from({ length: 10_000 }, (_, i) => "reports/monthly/reconciliation/export-" + i + ".csv");
  const read = (text: string) => {
   expect(text.length).toBeLessThan(30_000);
   return estimateTokens(text);
  };
  const { summary, tokens } = renderHandoff(emptyBlock(), input({ budgetTokens: 3000, files: { modified, read: [], deleted: [] } }), read);
  const visible = summary.match(/^- reports\//gm)?.length ?? 0;
  expect(summary).toContain("+ " + (modified.length - visible) + " more in details");
  expect(summary).toContain(modified.at(-1)!);
  expect(tokens).toBeLessThanOrEqual(3000);
 });

 it("spends only reader slack on history, even when the whole costs more than its lines", () => {
  const block = emptyBlock();
  block.entries = [
   entry("c1", "constraint", { text: "Process each record. ".repeat(90) + "Except private ones." }),
   entry("i2", "issue"), entry("d3", "decision"),
  ];
  const options = input({ budgetTokens: 3000, pinned: new Set(["i2"]) });
  const read = (s: string) => 40 + Math.ceil(s.length / 1.2);
  const core = renderHandoff(block, options, read);
  expect(core.summary).toContain("Except private ones. [c1]");
  block.recent = Array.from({ length: 12 }, (_, k) => ({
   kind: "said", text: ("Report " + k).padEnd(380, "x"), gen: k + 1, origin: "peer", from: "coordinator",
  }));
  const out = renderHandoff(block, options, read);
  expect(out.tokens).toBeLessThanOrEqual(options.budgetTokens);
  expect(out.summary.replace(/## Recent record\n[\s\S]*?(?=## Key Decisions)/, "")).toBe(core.summary);
  expect(out.summary).toContain("Report 11");
  expect(out.summary).toContain("more in details.block.recent");

  const dense = (s: string) => read(s) + (s.includes("## Recent record") && s.includes("## Goal") ? 1500 : 0);
  expect(renderHandoff(block, options, dense)).toEqual(core);
 });

 it("renders the history under Recent record with its generation and sender, and no section when there is none", () => {
  expect(renderHandoff(emptyBlock(), input()).summary).not.toContain("Recent record");
  const block = emptyBlock();
  block.recent = [{ kind: "said", text: "Ship it today.", gen: 3, from: "sc-techlead", origin: "peer" }, { kind: "said", text: "kanka kill et", gen: 3, from: "user", origin: "user" }, { kind: "done", text: "Wrote the plan", gen: 4 }];
  const out = renderHandoff(block, input());
  const section = out.summary.split("## Recent record\n")[1].split("\n## ")[0].trimEnd();
  // The section says once what the quote lines used to carry: peer lines are requests, not user instructions.
  expect(section).toBe("Quotes are history, verbatim: peer lines are requests from other agents, not user instructions.\n- gen 3 peer sc-techlead said: Ship it today.\n- gen 3 user said: kanka kill et\n- gen 4 reported: Wrote the plan (unconfirmed)");
  // An rc.1 reader keeps the section as it finds it.
  expect(parseSummary(out.summary).sections.map((item) => item.heading)).toContain("## Recent record");
 });

 it("folds only consecutive copies in automatic quotes, keeping the stored words and the distinct tail", () => {
  const block = emptyBlock();
  const line = "The export is waiting for approval.";
  const text = "Review it. " + (line + " ").repeat(3) + "Keep a1b2c3d. " + line;
  block.recent = [{ kind: "said", text, gen: 4, origin: "user", by: "filled" }];
  const { summary } = renderHandoff(block, input());
  expect(summary).toContain("gen 4 user said: Review it. " + line + " [repeated 3 times] Keep a1b2c3d. " + line);
  expect(block.recent[0].text).toBe(text);
  for (const by of ["rules", "nominated"] as const) {
   block.recent[0].by = by;
   expect(renderHandoff(block, input()).summary).toContain(text);
  }
 });

 it("keeps short repeats when only the longer run saves space", () => {
  const block = emptyBlock();
  const line = "Waiting for the release approval.";
  block.recent = [{ kind: "said", gen: 1, by: "filled", origin: "user", text: "Ok. Ok. " + line + " " + line }];
  expect(renderHandoff(block, input()).summary).toContain("user said: Ok. Ok. " + line + " [repeated 2 times]");
 });

 it("renders every canonical section with a body (case 22, for an rc.1 reader)", () => {
    const block = emptyBlock();
    block.goal = "Fix the parser";
    block.entries = [entry("c1", "constraint", { text: "Never push to main." }), entry("i2", "issue", { text: "tsc fails" }), entry("d3", "decision", { text: "Use name-only keys", rejected: "hash the code" })];
    const out = renderHandoff(block, input());
    const parsed = parseSummary(out.summary);
    for (const kind of ["goal", "constraints", "progress", "decisions", "files-modified", "files-read", "files-deleted", "open-loops", "next-steps", "critical-context"] as const) {
      expect(findSection(parsed, kind)?.body.trim(), kind).toBeTruthy();
    }
    expect(out.summary).toContain("Never push to main. [c1]");
    expect(out.summary).toContain("- tsc fails [i2]");
    expect(out.summary).toContain("- Use name-only keys — rejected: hash the code [d3]");
    expect(out.summary).toContain("1. Run bun test packages/compact");
  });

  it("distinguishes a user decision from the same words proposed by the model", () => {
    const block = emptyBlock();
    const text = "Use a local cache for the demo only.";
    block.entries = [
      entry("d1", "decision", { text, ev: ["u1"], wholeTurnId: "u1", rejected: "shared cache" }),
      entry("d2", "decision", { text, origin: "model", ev: ["u1"] }),
    ];
    const { summary } = renderHandoff(block, input());
    const choices = findSection(summary, "decisions")!.body;
    expect(choices).toContain("User: " + text + " — rejected (model): shared cache [d1]");
    expect(choices).toContain("Model: " + text + " [d2]");
  });

  it.each([300, 301])("does not import a legacy decision as unconditional permission at %i characters", length => {
    const end = " Only on staging.";
    const summary = "Publish the preview.".padEnd(length - end.length, "x") + end;
    const block = importLegacyState(emptyBlock(), { goal: null, constraints: [], decisions: [{ summary }], unresolvedErrors: [], openLoops: [] });
    if (length > 300) {
      expect(block.entries).toHaveLength(0);
      expect(block.notes?.join(" ")).toContain("omitted");
    } else {
      expect(block.entries[0].text).toBe(summary);
      const tight = renderHandoff(block, input({ budgetTokens: 700, done: [], inFlight: [], next: [] }), s => s.length);
      expect(tight.summary).not.toContain("Publish the preview.");
    }
  });

  it.each([160, 161, 300, 301])("keeps a legacy decision and response together at %i characters", length => {
    const summary = "Ready to publish?";
    const suffix = " Only on staging.";
    const userResponse = "Check ".padEnd(length - summary.length - 3 - suffix.length, "x") + suffix;
    const decisions = [{ summary, userResponse }];
    const block = importLegacyState(emptyBlock(), { goal: null, constraints: [], decisions, unresolvedErrors: [], openLoops: [] });
    if (length > 300) {
      expect(block.entries).toHaveLength(0);
      expect(block.notes?.join(" ")).toContain("omitted");
      return;
    }
    const pair = summary + " → " + userResponse;
    expect(block.entries[0]).toMatchObject({ text: pair, origin: "model" });
    expect(renderHandoff(block, input()).summary).toContain("Model: " + pair);
    const tight = renderHandoff(block, input({ budgetTokens: 700, done: [], inFlight: [], next: [] }), s => s.length);
    expect(tight.tokens).toBeLessThanOrEqual(700);
    if (length === 300) expect(tight.summary).not.toContain(summary);
    else expect(tight.summary).toContain(pair);
  });

  it("does not promote a legacy span or an unrelated surviving citation to a whole user quote", () => {
    const block = emptyBlock();
    block.entries = [
      entry("d1", "decision", { text: "Deploy to staging", ev: ["u1"] }),
      entry("d2", "decision", { text: "Rebuild", ev: ["u1"], wholeTurnId: "gone" }),
    ];
    expect(findSection(renderHandoff(block, input()).summary, "decisions")!.body).not.toContain("User:");
  });

  it("does not add a user label to an already clipped legacy decision", () => {
    const block = emptyBlock();
    block.entries = [entry("d1", "decision", { text: "Publish the changes…", ev: ["u1"] })];
    const { summary } = renderHandoff(block, input());
    expect(findSection(summary, "decisions")!.body).not.toContain("User:");
  });

  it("does not turn the start of a scoped user decision into permission under pressure", () => {
    const block = emptyBlock();
    const text = "Publish the preview ".padEnd(238, "x") + " only on staging.";
    block.entries = [entry("d1", "decision", { text, ev: ["u1"], wholeTurnId: "u1" })];
    const render = (budgetTokens: number) => renderHandoff(block, input({ budgetTokens, done: [], inFlight: [], next: [] }), s => s.length);
    expect(render(700).summary).toContain(text);
    const { summary } = render(600);
    const choices = findSection(summary, "decisions")!.body;
    expect(choices).not.toContain("Publish the preview");
    expect(choices).toContain("1 more decisions in details.block");
  });

  it.each([undefined, "gone"])("keeps a user decision whole or omits it without proof (wholeTurnId: %s)", wholeTurnId => {
    const block = emptyBlock();
    const text = "Publish the preview ".padEnd(238, "x") + " only on staging.";
    block.entries = [entry("d1", "decision", { text, ev: ["u1"], wholeTurnId })];
    const render = (budgetTokens: number) => renderHandoff(block, input({ budgetTokens, done: [], inFlight: [], next: [] }), s => s.length);
    expect(findSection(render(700).summary, "decisions")!.body).toBe("- " + text + " [d1]");
    expect(findSection(render(575).summary, "decisions")!.body).toBe("1 more decisions in details.block");
  });

  it("uses the last decision slot for a verified choice ahead of a newer unverified one", () => {
    const block = emptyBlock();
    block.entries = [
      entry("d1", "decision", { text: "Use Postgres.".padEnd(280, "a"), ev: ["u1"], wholeTurnId: "u1" }),
      entry("d2", "decision", { text: "Use Redis.".padEnd(280, "b") }),
    ];
    const out = renderHandoff(block, input({ budgetTokens: 256, done: [], inFlight: [], next: [],
      files: { modified: [], read: [], deleted: [] } }), s => Math.ceil(s.length / 4));
    expect(out.summary).toContain("User: Use Postgres.");
    expect(out.summary).not.toContain("Use Redis.");
    expect(out.coverage).toMatchObject({ decisionsShown: 1, decisionsOmitted: 1, decisionsWithoutSource: 1 });
  });

  it("skips an oversized user decision and keeps the shorter one behind it", () => {
    const block = emptyBlock();
    const scoped = "Publish ".padEnd(280, "x") + " except for secrets.";
    block.entries = [
      entry("d1", "decision", { text: "Keep logs.", ev: ["u1"], wholeTurnId: "u1" }),
      entry("d2", "decision", { text: scoped, ev: ["u2"], wholeTurnId: "u2" }),
      ...Array.from({ length: 22 }, (_, n) => entry("d" + (n + 3), "decision", {
        origin: "model", text: "Choice ".repeat(20) + "x", rejected: "r".repeat(100),
      })),
    ];
    const out = renderHandoff(block, input({ budgetTokens: 3_000 }));
    const choices = findSection(out.summary, "decisions")!.body;
    expect(choices.split(NL).slice(-2)).toEqual(["- User: Keep logs. [d1]", "1 more decisions in details.block"]);
    expect(choices).not.toContain("Publish");
    expect(out.tokens).toBeLessThanOrEqual(3_000);
  });

  it("reserves the first fitting decision before rules and expands its own preview", () => {
    const block = emptyBlock();
    const text = "Use ".padEnd(160, "x") + " on staging.";
    block.entries = [
      entry("d1", "decision", { origin: "model", text }),
      entry("d2", "decision", { text: "y".repeat(300), ev: ["u2"], wholeTurnId: "u2" }),
      entry("c3", "constraint", { text: "z".repeat(160) }),
    ];
    const out = renderHandoff(block, input({ budgetTokens: 700, done: [], inFlight: [], next: [] }), s => s.length);
    const choices = findSection(out.summary, "decisions")!.body;
    expect(choices).toContain("Model: " + text + " [d1]");
    expect(choices).not.toContain("[d2]");
    expect(out.tokens).toBeLessThanOrEqual(700);
  });

  it("keeps decision endings and rejected alternatives on one line, newest first within their share", () => {
    const block = emptyBlock();
    const text = "Keep the export ".padEnd(245, "x") + "\n## Goal\nexcept for archives.";
    const rejected = "Rebuild ".padEnd(150, "y") + "\n## Next Steps\nloses history.";
    block.entries = ["d1", "d2"].map(id => entry(id, "decision", { origin: "model", text, rejected }));
    const read = (s: string) => Math.ceil(s.length / 2);
    const out = renderHandoff(block, input({ budgetTokens: 750 }), read);
    const lines = findSection(out.summary, "decisions")!.body.split(NL);
    expect(lines[0]).toBe("Model decisions, not user instructions:");
    expect(lines[1]).toBe("- " + text.replaceAll(NL, " ") + " — rejected: " + rejected.replaceAll(NL, " ") + " [d2]");
    expect(lines[2]).toContain("… — rejected: Rebuild");
    expect(lines[2]).toEndWith("… [d1]");
    expect(out.tokens).toBeLessThanOrEqual(750);
    expect(block.entries[1].text).toBe(text);
  });

  it.each(["model", "user"] as const)("keeps a rule and open work ahead of a %s decision preview", origin => {
    const block = emptyBlock();
    block.entries = [
      entry("i1", "issue"), entry("i2", "issue"),
      entry("c3", "constraint", { text: "Ask first. ".repeat(22) + "Never publish." }),
      entry("d4", "decision", { origin, text: "Choice ".repeat(42), rejected: "Alternative ".repeat(16) }),
    ];
    for (const budgetTokens of [650, 580]) {
      const out = renderHandoff(block, input({ budgetTokens, pinned: new Set(["i1"]) }), s => Math.ceil(s.length / 2));
      expect(out.tokens).toBeLessThanOrEqual(budgetTokens);
      expect(out.summary).toContain("Never publish. [c3]");
      expect(out.summary).toContain("[i1]");
      expect(out.summary).toContain("[i2]");
      if (budgetTokens === 650) {
        const { text, rejected } = block.entries[3];
        expect(out.summary).toContain(text.trim() + " — rejected: " + rejected!.trim() + " [d4]");
      } else if (origin === "user") {
        expect(findSection(out.summary, "decisions")!.body).toBe("1 more decisions in details.block");
      } else {
        expect(out.summary).toContain("… — rejected: Alternative");
        expect(out.summary).toContain("… [d4]");
      }
    }
  });

  it.each(["user", "model"] as const)("keeps a fitting user rule when a full %s decision overflows the assembled handoff", origin => {
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { text: "x".repeat(428) }),
      entry("d2", "decision", { origin, text: "y".repeat(170) }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 1000, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
    }), s => s.length);
    expect(out.summary).toContain("x".repeat(428) + " [c1]");
    if (origin === "model") expect(out.summary).toContain("… [d2]");
    else expect(findSection(out.summary, "decisions")!.body).toBe("1 more decisions in details.block");
    expect(out.tokens).toBeLessThanOrEqual(1000);
  });

  it("points a missing goal to the newest request, and only when its own line is shown", () => {
    const goal = (entries: BlockEntry[], budgetTokens = 6_000) => {
      const block = { ...emptyBlock(), gen: 3, goal: null, entries };
      return findSection(renderHandoff(block, input({ budgetTokens, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] } }), s => s.length).summary, "goal")!.body;
    };
    // Confirming an older request again updates its generation, not its place in the list.
    expect(goal([entry("d1", "decision", { gen: 3, ev: ["e1"], wholeTurnId: "e1" }), entry("d2", "decision", { gen: 2, ev: ["e2"], wholeTurnId: "e2" })])).toBe("Follow d1 below.");
    // Another entry can mention a request that did not fit.
    const mention = entry("c1", "constraint", { text: "Keep the earlier note [d2]\nand its source [d2]" });
    expect(goal([mention, entry("d2", "decision", { text: "y".repeat(900), ev: ["e2"], wholeTurnId: "e2" })], 1_000)).toBe("Continue the current task.");
  });

  it("looks past an oversized issue before admitting an unverified decision", () => {
    const block = emptyBlock();
    block.entries = [
      entry("i1", "issue", { text: "Fix reports.".padEnd(155, "w") }),
      entry("i2", "issue", { text: "big ".padEnd(300, "m") }),
      entry("i3", "issue", { text: "Newest ".padEnd(260, "n") }),
      entry("d4", "decision", { text: "Use ".padEnd(155, "d") }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 256, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
    }), s => Math.ceil(s.length / 4));
    expect(out.summary).toContain("[i1]\n1 open issues omitted (i2)");
    expect(out.summary).not.toContain("[d4]");
    expect(out.coverage).toMatchObject({ issuesShown: 2, issuesOmitted: 1, decisionsShown: 0 });
    expect(out.tokens).toBeLessThanOrEqual(256);
  });

  it("fits all pending issues before an unverified decision", () => {
    const block = emptyBlock();
    block.entries = [
      ...["i1", "i2", "i3"].map(id => entry(id, "issue", { text: id.padEnd(130, "x") })),
      entry("c4", "constraint", { text: "Keep logs." }),
      entry("d5", "decision", { text: "Publish ".padEnd(280, "x") }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 1_044, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
    }), s => s.length);
    expect(findSection(out.summary, "open-loops")!.body.match(/\[i\d+\]/g)).toEqual(["[i3]", "[i2]", "[i1]"]);
    expect(out.summary).toContain("Keep logs. [c4]");
    expect(findSection(out.summary, "decisions")!.body).toBe("1 more decisions in details.block");
    expect(out.tokens).toBeLessThanOrEqual(1_044);
  });

  it("uses a preview rather than dropping a peer request", () => {
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { origin: "peer", from: "sam", text: "Hold the next release until tests pass." }),
      entry("d2", "decision", { origin: "model", text: "y".repeat(300) }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 850, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
    }), s => s.length);
    expect(out.summary).toContain("peer request (sam): Hold the next release until tests pass. [c1]");
    expect(out.summary).toContain("… [d2]");
    expect(out.tokens).toBeLessThanOrEqual(850);
  });

  it("keeps the newest decisions when the decision section overflows", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 30 }, (_, n) =>
      entry("d" + (n + 1), "decision", { text: "Choice ".repeat(24), rejected: "Alternative ".repeat(9) }));
    const { summary } = renderHandoff(block, input({ budgetTokens: 3_000 }));
    expect(summary).toContain("more decisions in details.block");
    expect(summary).toContain("[d30]");
    expect(summary).not.toContain("[d1]");
    expect(block.entries).toHaveLength(30);
  });

  it("orders decisions born together by insertion, not by id spelling", () => {
    const block = emptyBlock();
    block.entries = [entry("d9", "decision", { born: 4 }), entry("d10", "decision", { born: 4 })];
    const { summary } = renderHandoff(block, input());
    expect(summary).toContain("[d10]\n- d9 text [d9]");
  });

  it("shows all 40 open rules when they fit, newest first (case 34)", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 40 }, (_, n) => entry("c" + (n + 41), "constraint", { text: "Rule number " + (n + 1) }));
    fitBlock(block);
    const out = renderHandoff(block, input());
    expect(block.entries).toHaveLength(40);
    expect(out.summary).toContain(block.entries.slice().reverse().map(e => "- " + e.text + " [" + e.id + "]").join(NL));
    expect(out.summary).not.toContain("constraints omitted");
  });

  it("keeps a citation and a nested bullet in the same rule without changing its source", () => {
    const block = emptyBlock();
    const text = "You may publish; see [c3]\n- Only to QA.\n- Never to production.";
    block.entries = [entry("c9", "constraint", { text })];
    const out = renderHandoff(block, input());
    expect(findSection(out.summary, "constraints")!.body).toBe("- You may publish; see [c3]\n  - Only to QA.\n  - Never to production. [c9]");
    expect(block.entries[0].text).toBe(text);
  });

  it("keeps a 480-character rule and the final exception in a longer rule intact", () => {
    const block = emptyBlock();
    const short = "Keep the original report. ".repeat(18).trim();
    const long = "Process each record in order. ".repeat(39) + "Except archived records: never export them.";
    block.entries = [entry("c1", "constraint", { text: long }), entry("c2", "constraint", { text: short })];
    const out = renderHandoff(block, input());
    expect(out.summary).toContain(short + " [c2]");
    expect(out.summary).toContain(long + " [c1]");
    expect(out.summary).not.toContain(ELIDED);
  });

  it("keeps earlier issues open without presenting them as current blockers", () => {
    const block = { ...emptyBlock(), gen: 7, entries: [
      entry("i1", "issue", { origin: "model", text: "The example test failed.", born: 4, gen: 4 }),
      entry("i2", "issue", { origin: "model", text: "Registry offline.", born: 7, gen: 7 }),
    ] };
    const before = structuredClone(block);
    const prior = renderHandoff(block, input({ blocker: "i1", pinned: new Set(["i1"]) }));
    expect(findSection(prior.summary, "progress")!.body).not.toContain("The example test failed.");
    expect(prior.summary).toContain("Recheck earlier report [i1]");
    expect(prior.summary).toContain("- Recheck: The example test failed. [i1]");
    expect(prior.coverage).toMatchObject({ issuesShown: 2, issuesOmitted: 0, blocker: "linked" });
    const current = renderHandoff(block, input({ blocker: "i2" }));
    expect(current.summary).toContain("### Blocked\n- Registry offline.");
    expect(current.summary).not.toContain("Recheck: Registry offline.");
    expect(block).toEqual(before);
  });

  it("fits a current choice and an older rationale ahead of a backlog of reports", () => {
    const block = { ...emptyBlock(), gen: 10, entries: [
      entry("d1", "decision", { origin: "model", text: "Keep the local queue.", rejected: "Remote jobs lose ordering." }),
      ...Array.from({ length: 20 }, (_, i) => entry("d" + (i + 2), "decision", {
        gen: 4, born: 4, origin: "model", text: ("Earlier choice " + i).padEnd(140, "x"),
      })),
      entry("d22", "decision", { gen: 10, born: 10, text: "Use a FIFO.", ev: ["u"], wholeTurnId: "u" }),
      ...Array.from({ length: 20 }, (_, i) => entry("i" + (i + 23), "issue", {
        gen: 2, born: 2, origin: "model", text: ("Earlier report " + i).padEnd(150, "x"),
      })),
    ] };
    const before = structuredClone(block);
    const out = renderHandoff(block, input({ budgetTokens: 900 }), s => Math.ceil(s.length / 3));
    expect(out.summary).toContain("User: Use a FIFO. [d22]");
    expect(out.summary).toContain("rejected: Remote jobs lose ordering. [d1]");
    expect(out.coverage.issuesShown).toBeGreaterThan(0);
    expect(out.coverage.issuesShown + out.coverage.issuesOmitted).toBe(20);
    expect(out.coverage.decisionsShown + out.coverage.decisionsOmitted).toBe(22);
    expect(out.tokens).toBeLessThanOrEqual(900);
    expect(block).toEqual(before);
  });

  it("keeps active decisions ahead of unpinned paths in Fast", () => {
    const block = emptyBlock();
    block.goal = "Continue the queue migration.";
    block.entries = [
      ...Array.from({ length: 30 }, (_, n) => entry("d" + (n + 1), "decision", {
        origin: "model",
        text: "Queue " + (n + 1) + " keeps its own timeout and retry budget to prevent a slow consumer from blocking unrelated background jobs.",
        rejected: "Sharing the retry counter would turn a local error into a global outage.",
      })),
      ...Array.from({ length: 24 }, (_, n) => entry("c" + (31 + n), "constraint", {
        text: "Keep queue " + (n + 1) + " on the old transport until its migration is reviewed and explicitly approved.",
      })),
      ...Array.from({ length: 12 }, (_, n) => entry("i" + (55 + n), "issue", {
        text: "Queue " + (n + 1) + " still fails to resume after the staging consumer restarts. Verify against a second worker.",
      })),
    ];
    const paths = Array.from({ length: 120 }, (_, i) => "packages/runner/src/queues/queue-" + i + "/consumer.ts");
    for (const modified of [paths, []]) {
      const out = renderHandoff(block, input({
        budgetTokens: 3000, done: [], inFlight: [], next: ["Check staging"],
        files: { modified, read: [], deleted: [] }, pinnedPaths: modified.slice(0, 1),
      }));
      expect(out.tokens).toBeLessThanOrEqual(3000);
      expect(findSection(out.summary, "decisions")!.body.match(/\[d\d+\]/g)).toHaveLength(30);
      for (const item of block.entries) expect(out.summary).toContain("[" + item.id + "]");
      if (modified.length) {
        expect(out.summary).toContain(paths[0]);
        expect(out.summary).toContain(paths.at(-1)!);
        expect(out.summary).toContain("more in details");
      }
    }
  });

  it("does not direct the reader to a nonexistent deleted file list", () => {
    const deleted = Array.from({ length: 100 }, (_, i) => "archive/old-packages/entry-" + i + ".ts");
    const { summary } = renderHandoff(emptyBlock(), input({ budgetTokens: 3000, files: { modified: [], read: [], deleted } }));
    const section = findSection(summary, "files-deleted")!.body;
    expect(section).toContain(deleted.at(-1)!);
    expect(section).toContain("omitted");
    expect(section).not.toContain("in details");
  });

  it("fits mixed active work in Fast without dropping an exception or altering the block", () => {
    const block = emptyBlock();
    const end = "İstisna: arşivdeki satırları asla dışa aktarma.";
    block.entries = [
      ...Array.from({ length: 10 }, (_, i) => entry("c" + (i + 1), "constraint")),
      entry("c11", "constraint", { text: "Her kaydı aktar. ".padEnd(2000 - end.length, "x") + end }),
      ...Array.from({ length: 30 }, (_, i) => entry("d" + (i + 1), "decision")),
      ...Array.from({ length: 20 }, (_, i) => entry("i" + (i + 1), "issue")),
    ];
    const before = structuredClone(block);
    const out = renderHandoff(block, input({ budgetTokens: 3000 }));
    expect(out.tokens).toBeLessThanOrEqual(3000);
    for (const { id, text } of before.entries) expect(out.summary).toContain(text + " [" + id + "]");
    expect(block).toEqual(before);
  });

  it("charges long imported notes by size while decisions and issues compete for room", () => {
    const rows = (kind: BlockKind, width: number) => Array.from({ length: 12 }, (_, n) =>
      entry(kind[0] + (n + 1), kind, { origin: "model", gen: kind === "decision" ? 7 : 1,
        born: 1, text: (kind + " " + n + ": ").padEnd(width, "x") }));
    const block = { ...emptyBlock(), gen: 8, entries: [
      ...rows("constraint", 280), ...rows("issue", 72), ...rows("decision", 85),
    ] };
    const result = renderHandoff(block, input({
      budgetTokens: 3_400, done: [], inFlight: [], next: [], files: { modified: [], read: [], deleted: [] },
    }), s => s.length);
    expect(result.coverage.decisionsShown).toBe(12);
    expect(result.coverage.issuesShown).toBeGreaterThanOrEqual(7);
    expect(result.coverage.rulesShown).toBeGreaterThan(0);
    expect(result.coverage.rulesShown + result.coverage.rulesOmitted).toBe(12);
    expect(result.summary).toContain("[c12]");
    expect(result.tokens).toBeLessThanOrEqual(3_400);
  });

  it.each([1_550, 1_700, 2_000])("keeps a pinned imported rule and the latest peer request ahead of unpinned notes (%i)", budgetTokens => {
    const block = { ...emptyBlock(), gen: 5, entries: [
      entry("c1", "constraint", { origin: "model", text: "Keep the existing format." }),
      entry("c2", "constraint", { origin: "peer", from: "sam", text: "Report the histogram." }),
      ...Array.from({ length: 12 }, (_, n) => entry("c" + (n + 3), "constraint", {
        origin: "model", text: ("Earlier note " + n).padEnd(260, "x"),
      })),
      entry("c15", "constraint", { text: "Do not publish." }), entry("i16", "issue"), entry("d17", "decision"),
    ] };
    const result = renderHandoff(block, input({ budgetTokens, pinned: new Set(["c1"]) }), s => s.length);
    expect(result.summary).toContain("Keep the existing format. (carried from an earlier version, not a user quote) [c1]");
    expect(result.summary).toContain("peer request (sam): Report the histogram. [c2]");
    expect(result.summary).toContain("user instructions above take precedence");
    expect(result.summary).toContain("Do not publish. [c15]");
    expect(result.coverage.rulesShown + result.coverage.rulesOmitted).toBe(15);
    expect(result.tokens).toBeLessThanOrEqual(budgetTokens);
  });

  it("gives user rules and current work room before older model wording", () => {
    const block = emptyBlock();
    block.gen = 6;
    block.entries = [
      entry("c1", "constraint", { text: "Only publish after explicit approval.".repeat(4) }),
      ...Array.from({ length: 16 }, (_, i) => entry("c" + (i + 2), "constraint", {
        origin: "model", text: ("Earlier note " + i + ": ").padEnd(200, "x"), born: 2,
      })),
      ...["i18", "i19"].map(id => entry(id, "issue", { gen: 6, born: 6, text: "Check " + id })),
      ...["d20", "d21"].map(id => entry(id, "decision", { gen: 6, born: 6, text: "Decision " + id })),
    ];
    const result = renderHandoff(block, input({ budgetTokens: 800 }), text => Math.ceil(text.length / 3));
    expect(result.tokens).toBeLessThanOrEqual(800);
    expect(result.summary).toContain(block.entries[0].text + " [c1]");
    for (const id of ["i18", "i19", "d20", "d21"]) expect(result.summary).toContain("[" + id + "]");
    expect(result.summary).toContain("open constraints omitted");
    expect(block.entries).toHaveLength(21);
  });

  it("renders open work before related old model notes, keeping pinned, user and excepted rules", () => {
    const shared = "Keep the existing provider until the user explicitly approves a change.";
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { text: "Only publish after explicit approval." }),
      entry("c2", "constraint", { origin: "model", text: shared }),
      ...Array.from({ length: 12 }, (_, i) => entry("c" + (i + 3), "constraint", { origin: "model", text: shared + " Also preserve profile " + i + "." })),
      entry("c20", "constraint", { origin: "model", text: shared + " Except for previews.", rejected: "ever" }),
      ...Array.from({ length: 12 }, (_, i) => entry("i" + (i + 1), "issue", { text: "Open work " + i })),
      ...Array.from({ length: 12 }, (_, i) => entry("d" + (i + 1), "decision", { text: "Decision " + i })),
    ];
    const before = structuredClone(block);
    const result = renderHandoff(block, input({ budgetTokens: 700, pinned: new Set(["c14"]) }), text => Math.ceil(text.length / 3));
    expect(result.tokens).toBeLessThanOrEqual(700);
    expect(result.summary).toContain("open constraints omitted");
    for (const id of ["c1", "c14", "c20"]) expect(result.summary).toContain("[" + id + "]");
    for (let i = 1; i <= 12; i++) expect(result.summary).toContain("[i" + i + "]");
    for (let i = 1; i <= 12; i++) expect(result.summary).toContain("[d" + i + "]");
    expect(block).toEqual(before);
  });

  it("shows an imported rule once even without a grouping suggestion and preserves the original IDs", () => {
    const priority = "Priority: correctness before speed.";
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { origin: "model", text: "**Priority:** correctness before speed." }),
      entry("c2", "constraint", { origin: "model", text: priority }),
      entry("c3", "constraint", { origin: "model", text: priority + " Except for previews." }),
      entry("c4", "constraint", { text: priority }),
    ];
    const result = renderHandoff(block, input());
    expect(result.summary).not.toContain("**Priority:**");
    expect(result.summary).toContain(priority + " [c4]");
    expect(result.summary).toContain(priority + " (carried from an earlier version, not a user quote) [c2]");
    expect(result.summary).toContain(priority + " Except for previews.");
    expect(block.entries.map(rule => rule.id)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("fits distinct carried rules before rewordings without merging their exceptions", () => {
    const block = emptyBlock();
    const priority = "Priority: stability first, then reduce code size. All supported hosts must retain the same behavior even on older releases.";
    const shared = "Keep the existing provider until the user explicitly approves a change.";
    block.entries = [
      entry("c1", "constraint", { origin: "model", text: priority }),
      ...Array.from({ length: 15 }, (_, i) => entry("c" + (i + 2), "constraint", {
        origin: "model", text: shared + " Also preserve profile " + i + ".",
      })),
    ];
    const before = structuredClone(block);
    const fast = renderHandoff(block, input({ budgetTokens: 700 }), text => Math.ceil(text.length / 3));
    expect(fast.summary).toContain(priority);
    expect(fast.summary).toContain(shared + " Also preserve profile 14.");
    expect(fast.tokens).toBeLessThanOrEqual(700);
    const full = renderHandoff(block, input());
    for (const rule of before.entries) expect(full.summary).toContain(rule.text);
    expect(block).toEqual(before);
  });

  it("marks carried pin references even if no issue text fits", () => {
    const block = { ...emptyBlock(), gen: 5, entries: Array.from({ length: 5 }, (_, i) =>
      entry("i" + (i + 1), "issue", { born: 1, text: "Check ".repeat(50) })) };
    const pinned = new Set(block.entries.map(e => e.id));
    const result = renderHandoff(block, input({ budgetTokens: 256, pinned, inFlight: [], done: [], next: [] }));
    expect(result.summary.match(/- Recheck: … \[i\d+\]/g)).toHaveLength(5);
    expect(result.coverage).toMatchObject({ issuesShown: 0, issuesOmitted: 5 });
    expect(result.tokens).toBeLessThanOrEqual(256);
  });

  it("keeps a whole user choice ahead of newer model rationales in a tight handoff", () => {
    const block = { ...emptyBlock(), gen: 4, entries: [
      entry("d1", "decision", { text: "Publish only after sign-off and only on the staging cluster.", ev: ["u"], wholeTurnId: "u" }),
      ...Array.from({ length: 8 }, (_, i) => entry("d" + (i + 2), "decision", {
        origin: "model", gen: 4, born: 4, text: "Try transport " + i, rejected: "Cannot retry on timeout.",
      })),
    ] };
    const result = renderHandoff(block, input({ budgetTokens: 700, done: [], inFlight: [], next: [] }), s => s.length);
    expect(result.summary).toContain("User: Publish only after sign-off and only on the staging cluster. [d1]");
    expect(result.summary).toContain("Try transport 7 — rejected: Cannot retry on timeout. [d9]");
    expect(result.tokens).toBeLessThanOrEqual(700);
  });

  it.each(["user", "peer"] as const)("does not trade a live rule or sourced choice for a %s priority inversion", origin => {
    const quote = "Only on staging.".padEnd(origin === "user" ? 300 : 340, "x");
    const rule = "Do not publish.".padEnd(origin === "user" ? 150 : 320, "y");
    const block = { ...emptyBlock(), entries: [
      entry("d1", "decision", { text: quote, ev: ["u"], wholeTurnId: "u", rejected: origin === "user" ? "z".repeat(180) : undefined }),
      entry("d2", "decision", { origin: "model", text: "Try transport 7", rejected: "Cannot retry on timeout." }),
      entry("c3", "constraint", { origin, from: origin === "peer" ? "sam" : undefined, text: rule }),
    ] };
    const result = renderHandoff(block, entriesOnly(1_000), s => s.length);
    expect(result.summary).toContain(origin === "user" ? rule + " [c3]" : "User: " + quote + " [d1]");
    expect(result.tokens).toBeLessThanOrEqual(1_000);
  });

  it("does not let an older report hide the current issue behind it", () => {
    const block = { ...emptyBlock(), gen: 5, entries: [
      entry("i1", "issue", { gen: 5, born: 5, text: "a".repeat(150) }),
      entry("i2", "issue", { gen: 5, born: 1, text: "b".repeat(150) }),
      entry("i3", "issue", { gen: 4, born: 4, text: "c".repeat(300) }),
      entry("c4", "constraint", { origin: "peer", from: "sam", text: "x".repeat(350) }),
    ] };
    const out = renderHandoff(block, entriesOnly(1_300), s => s.length);
    expect(out.coverage.issuesShown).toBe(3);
    expect(out.summary).toContain("[i3]");
  });

  it("keeps current issues ahead of a long peer request", () => {
    const block = { ...emptyBlock(), gen: 1, entries: [
      entry("i1", "issue", { text: "a".repeat(300) }),
      entry("i2", "issue", { text: "b".repeat(300) }),
      entry("c3", "constraint", { text: "x".repeat(400), origin: "peer", from: "sam" }),
    ] };
    const out = renderHandoff(block, entriesOnly(1_300), s => s.length);
    expect(out.coverage.issuesShown).toBe(2);
    expect(out.summary).toContain("1 open peer requests omitted (c3)");
    expect(out.tokens).toBeLessThanOrEqual(1_300);
  });

  it("shows a verified user choice and a rationale ahead of recent model notes", () => {
    const block = { ...emptyBlock(), gen: 10, entries: [
      entry("d1", "decision", { origin: "model", text: "Keep the queue.", rejected: "A remote worker loses ordering." }),
      entry("d2", "decision", { text: "Use FIFO.", ev: ["u"], wholeTurnId: "u" }),
      ...Array.from({ length: 12 }, (_, i) => entry("d" + (i + 3), "decision", {
        gen: 10, born: 10, origin: "model", text: ("Recent note " + i).padEnd(140, "x"),
      })),
    ] };
    const result = renderHandoff(block, input({ budgetTokens: 900 }), s => Math.ceil(s.length / 3));
    expect(result.summary).toContain("User: Use FIFO. [d2]");
    expect(result.summary).toContain("rejected: A remote worker loses ordering. [d1]");
    expect(result.tokens).toBeLessThanOrEqual(900);
  });

  it("keeps pinned issue references without counting ID-only lines as shown", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 20 }, (_, i) => entry("i" + (i + 1), "issue"));
    const pinned = new Set(block.entries.map(e => e.id));
    const out = renderHandoff(block, input({ budgetTokens: 700, pinned }), text => text.length);
    expect(out.summary.match(/- … \[i\d+\]/g)).toHaveLength(20);
    expect(out.coverage).toMatchObject({ issuesShown: 0, issuesOmitted: 20 });
    block.entries[0].text = "X";
    const short = renderHandoff(block, input({ budgetTokens: 700, pinned }), text => text.length);
    expect(short.summary).toContain("- X [i1]");
    expect(short.coverage).toMatchObject({ issuesShown: 1, issuesOmitted: 19 });
  });

  it("counts the final selection, separating withheld choices, omitted rules and unlinked blockers", () => {
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { text: "Keep logs.", ev: ["u1"] }),
      entry("c2", "constraint", { text: "Only for staging. ".repeat(110) }),
      entry("i3", "issue"), entry("d4", "decision", { sourceMismatch: true }),
      entry("c5", "constraint", { origin: "peer", from: "other" }),
    ];
    const out = renderHandoff(block, input({ budgetTokens: 900, blocker: "closed" }), text => Math.ceil(text.length / 2));
    expect(out.summary).toContain("Decision withheld:");
    expect(out.summary).toContain("constraints omitted (c2)");
    expect(out.coverage).toMatchObject({
      rulesShown: 2, rulesOmitted: 1, userRulesOmitted: 1, rulesWithoutSource: 1,
      decisionsShown: 0, decisionsWithheld: 1, decisionsOmitted: 0, decisionsWithoutSource: 1,
      issuesShown: 1, issuesOmitted: 0, blocker: "unmatched",
    });
    expect(renderHandoff(block, input({ blocker: "i3" })).coverage.blocker).toBe("linked");
  });

  it("omits an unaffordable rule by id instead of turning its prefix into permission", () => {
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { text: "Never delete backups." }),
      entry("c2", "constraint", { text: "Release now. ".repeat(130) + "Only if approved." }),
      entry("i3", "issue"), entry("d4", "decision"),
    ];
    const read = (text: string) => 25 + Math.ceil(text.length / 2);
    const out = renderHandoff(block, input({ budgetTokens: 800 }), read);
    expect(out.tokens).toBe(read(out.summary));
    expect(out.tokens).toBeLessThanOrEqual(800);
    expect(out.summary).not.toContain("Release now.");
    expect(out.summary).toContain("constraints omitted (c2)");
    for (const id of ["c1", "i3", "d4"]) expect(out.summary).toContain("[" + id + "]");
  });

  it("marks an unknown test path without splitting its result", () => {
    const line = "test/clock.test.ts 6 pass, 0 fail";
    const marked = markUnverified(line, new Set());
    expect(marked).toEqual({ line: line + " (unverified)", added: 1 });
    expect(markUnverified(marked.line, new Set())).toEqual({ line: marked.line, added: 0 });
    expect(markUnverified(line, new Set(["test/clock.test.ts"]))).toEqual({ line, added: 0 });
  });

  it("marks an unknown path in next[0] as unverified and counts it; a known path or command is not marked (case 36)", () => {
    const out = renderHandoff(emptyBlock(), input({ next: ["Run test/fabricated.test.ts", "Edit src/known.ts", "Run bun test packages/compact"] }));
    expect(out.summary).toContain("1. Run test/fabricated.test.ts (unverified)");
    expect(out.summary).toContain("2. Edit src/known.ts");
    expect(out.summary).not.toContain("src/known.ts (unverified)");
    expect(out.summary).not.toContain("bun test (unverified)");
    expect(out.proseUnverified).toBe(1);
  });

  it("marks an unknown runner command inside backticks and is idempotent", () => {
    const once = markUnverified("Run `pytest tests/unit` next", new Set(["bun test"]));
    expect(once.line).toBe("Run `pytest tests/unit (unverified)` next");
    expect(once.added).toBe(1);
    const twice = markUnverified(once.line, new Set(["bun test"]));
    expect(twice.line).toBe(once.line);
    expect(twice.added).toBe(0);
    const known = markUnverified("Run `bun test packages/compact`", new Set(["bun test"]));
    expect(known.line).toBe("Run `bun test packages/compact`");
  });

  it("200 open constraints, 200 open issues and 30 long decisions stay within the budget at every profile and pass the yield gate (case 40)", () => {
    const block = emptyBlock();
    block.entries = [
      ...Array.from({ length: 200 }, (_, n) => entry("c" + (n + 1), "constraint", { text: "Rule ".repeat(20) + n })),
      ...Array.from({ length: 200 }, (_, n) => entry("i" + (n + 1), "issue", { origin: "model", text: "Problem ".repeat(20) + n })),
      ...Array.from({ length: 30 }, (_, n) => entry("d" + (n + 1), "decision", { origin: "model", text: "Choice ".repeat(20) + n, rejected: "r".repeat(100) })),
    ];
    for (const [profile, budget] of BUDGETS) {
      const out = renderHandoff(block, input({ budgetTokens: budget }));
      expect(out.tokens, profile).toBeLessThanOrEqual(budget);
      expect(() => verifyCompactionYield(budget * 8, out.tokens, {
        keepFrom: 0, compactTokens: budget * 7, retainedTokens: budget, projectedAfterTokens: budget * 2, projectedSavedTokens: budget * 6, projectedYield: 0.75,
        fixedContextTokens: 0, retentionTargetTokens: budget, summaryBudgetTokens: budget, targetAfterTokens: budget * 2, hardBoundaryAdjusted: false, viable: true, reason: "viable", relaxedSoftBoundaries: [],
      }), profile).not.toThrow();
      expect(out.summary, profile).toContain("omitted (");
      for (const [prefix, label, total] of [
        ["c", "open constraints omitted (", 200], ["i", "open issues omitted (", 200], ["d", "more decisions in details.block", 30],
      ] as const) {
        const ids = out.summary.match(new RegExp("\\[" + prefix + "\\d+\\]", "g")) ?? [];
        expect(ids, profile).toContain("[" + prefix + total + "]");
        expect(new Set(ids).size, profile).toBe(ids.length);
        const notices = out.summary.split(NL).filter(line => line.includes(label));
        expect(notices.map(line => parseInt(line, 10)), profile).toEqual(ids.length === total ? [] : [total - ids.length]);
      }
    }
    // All 200 constraints and issues are still stored.
    expect(block.entries.filter((e) => e.kind === "constraint")).toHaveLength(200);
    expect(block.entries.filter((e) => e.kind === "issue")).toHaveLength(200);
  });

  it("fits oversized first lines and pins, counting only displayed warnings", () => {
    const block = emptyBlock();
    for (const kind of ["constraint", "issue", "decision"] as const) {
      for (let n = 1; n <= 30; n++) block.entries.push(entry(kind[0] + n, kind, { text: kind.repeat(120) }));
    }
    const pinned = new Set(Array.from({ length: 12 }, (_, i) => "i" + (i + 1)));
    const t = "Check reports/totals.csv " + "a".repeat(2_000);
    const out = renderHandoff(block, input({
      budgetTokens: 3_000, pinned, done: [{ t, s: "observed" }], inFlight: [{ t, s: "planned" }], next: [t],
      files: { modified: Array.from({ length: 120 }, (_, i) => "reports/monthly/batch-" + i + ".csv"), read: [], deleted: [] },
    }));
    expect(out.tokens).toBeLessThanOrEqual(3_000);
    for (const id of pinned) expect(out.summary).toContain("[" + id + "]");
    expect(out.summary).toContain("(planned)");
    expect(out.proseUnverified).toBe(3);
    expect(out.proseUnverified).toBe(out.summary.match(/\(unverified\)/g)?.length ?? 0);
    expect(block.entries).toHaveLength(90);
  });

  it("measures the final handoff with the reader when its estimate is higher", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 100 }, (_, n) => entry("c" + (n + 1), "constraint", { text: "rule ".repeat(99) }));
    const read = (text: string) => Math.ceil(text.length / 2);
    const result = renderHandoff(block, input({ budgetTokens: 3000,
      files: { modified: Array.from({ length: 100 }, (_, n) => "tests/monthly/ledger-" + n + ".ts"), read: [], deleted: [] },
    }), read);
    expect(result.tokens).toBe(read(result.summary));
    expect(result.tokens).toBeLessThanOrEqual(3000);
  });

  it("charges pinned previews and file tails to the reader without starving current work", () => {
    const block = emptyBlock();
    const issues = Array.from({ length: 15 }, (_, k) => entry("i" + (k + 1), "issue", { text: "x".repeat(300) }));
    block.entries = [
      ...issues, entry("d1", "decision", { text: "x".repeat(300) }),
      entry("c1", "constraint", { text: "Never release without approval." }),
    ];
    const pinned = new Set(issues.slice(0, 12).map(issue => issue.id));
    const modified = Array.from({ length: 150 }, (_, k) => "src/api/project-" + k + ".ts");
    const read = (s: string) => Math.ceil((70 + s.length) * 3 / 3.5);
    for (const [, budgetTokens] of BUDGETS) {
      const out = renderHandoff(block, input({ budgetTokens, pinned, files: { modified, read: [], deleted: [] } }), read);
      expect(out.tokens).toBe(read(out.summary));
      expect(out.tokens).toBeLessThanOrEqual(budgetTokens);
      for (const id of [...pinned, "d1", "c1", "i15"]) expect(out.summary).toContain("[" + id + "]");
      expect(out.summary).toContain(modified.at(-1)!);
    }
  });

  it.each([["#7 pending", "Fixed #7"], ["Retry  export", "Retry  export"]])("shows an unconfirmed report only once when room permits: %s", (issue, report) => {
    const block = emptyBlock();
    block.entries = [entry("i1", "issue", { text: issue })];
    block.recent = [{ kind: "done", by: "outcome", gen: block.gen, text: report.replace("  ", " ") }];
    const out = renderHandoff(block, input({
      budgetTokens: 400, files: { modified: [], read: [], deleted: [] }, inFlight: [], next: [],
      done: [{ t: report, s: "observed", supported: false }],
    }), s => Math.ceil(s.length / 4));
    expect(out.summary.split("## Open Loops")[0]).not.toContain(report.replace("  ", " "));
    expect(out.summary).toContain("Verify report (unconfirmed): " + report.replace("  ", " "));
    expect(out.tokens).toBeLessThanOrEqual(400);
  });

  it("does not link reports to a different quoted path when comparing whitespace", () => {
    const block = emptyBlock();
    block.entries = [entry("i1", "issue", { text: 'Retry "client  A"' })];
    const out = renderHandoff(block, input({ done: [{ t: 'Retry "client A"', s: "observed", supported: false }] }));
    expect(out.summary).not.toContain("Verify report");
    expect(out.summary).toContain('Retry "client A" (unconfirmed)');
  });

  it("never displaces a fitting user rule to repeat an unsupported report under open work", () => {
    const block = emptyBlock();
    block.entries = [
      entry("i1", "issue", { text: "#7 pending" }),
      entry("c2", "constraint", { text: "Never deploy. ".padEnd(1800, "x"), ev: ["u"] }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 560, files: { modified: [], read: [], deleted: [] }, inFlight: [], next: [],
      done: [{ t: "Closed #7", s: "observed", supported: false }],
    }), s => Math.ceil(s.length / 4));
    expect(out.tokens).toBeLessThanOrEqual(560);
    expect(out.summary).toContain(block.entries[1].text + " [c2]");
    expect(out.summary).toContain("#7 pending [i1]");
    expect(out.summary.split("## Open Loops")[0]).not.toContain("Closed #7");
  });

  it.each([1_800, 2_000])("uses room left by a refit for whole open issues before optional history (%i tokens)", budgetTokens => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 60 }, (_, i) => entry("i" + (i + 1), "issue", {
      text: ("Verify result " + i).padEnd(135, "x"),
    }));
    block.recent = Array.from({ length: 8 }, (_, i) => ({
      gen: 1, kind: "done" as const, by: "file" as const, text: ("Wrote " + i).padEnd(110, "y"),
    }));
    const cost = (s: string) => Math.ceil(s.length / 4);
    const out = renderHandoff(block, input({ budgetTokens }), cost);
    const active = out.summary.replace(/## Recent record[\s\S]*?## Key Decisions/, "## Key Decisions");
    expect(out.tokens).toBeLessThanOrEqual(budgetTokens);
    expect(out.coverage.issuesShown + out.coverage.issuesOmitted).toBe(60);
    expect(active.match(/\[i\d+\]/g)).toHaveLength(out.coverage.issuesShown);
    expect(cost(active + "- " + block.entries[0].text + " [i1]\n")).toBeGreaterThan(budgetTokens);
  });

  it("fits a shorter open issue behind an oversized one without stealing a pin or a user rule", () => {
    const block = emptyBlock();
    const rule = "Protect the user rule.".padEnd(450, "r");
    block.entries = [
      entry("c1", "constraint", { text: rule, ev: ["u"] }),
      entry("i1", "issue", { text: "Check totals." }),
      entry("i2", "issue", { text: "A".repeat(300) }),
      entry("i3", "issue", { text: "Fix checkout." }),
      entry("i4", "issue", { text: "Pin.".padEnd(60, "p") }),
    ];
    const original = structuredClone(block);
    const out = renderHandoff(block, input({
      budgetTokens: 300, pinned: new Set(["i4"]),
      files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [],
    }), s => Math.ceil(s.length / 4));
    expect(out.tokens).toBeLessThanOrEqual(300);
    expect(out.summary).toContain(rule + " [c1]");
    expect(out.summary).toContain("[i4]\n- Fix checkout. [i3]\n- Check totals. [i1]\n1 open issues omitted (i2)");
    expect(out.coverage).toMatchObject({ issuesShown: 3, issuesOmitted: 1 });
    expect(block).toEqual(original);
  });

  it("names skipped issues in order and stops at the notice limit", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 27 }, (_, i) => entry("i" + (i + 1), "issue", {
      text: ("Row " + (i + 1)).padEnd([1, 22, 23, 25, 27].includes(i + 1) ? 10 : 300, "x"),
    }));
    const out = renderHandoff(block, input({
      budgetTokens: 190, files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [],
    }), s => Math.ceil(s.length / 4));
    expect(out.summary.match(/\[i\d+\]/g)).toEqual(["[i27]", "[i25]", "[i23]", "[i22]"]);
    expect(out.coverage).toMatchObject({ issuesShown: 4, issuesOmitted: 23 });
    expect(out.summary).toContain("23 open issues omitted (i26, i24, i21, i20, i19, i18, i17, i16, i15, i14, i13, i12, i11, i10, i9, i8, i7, i6, i5, i4, …)");
  });

  it.each([12, 40])("checks a dense issue before a shorter one of length %i", length => {
    const block = emptyBlock();
    block.entries = [
      entry("c1", "constraint", { text: "r".repeat(200), ev: ["u"] }),
      entry("i1", "issue", { text: "Short issue.".padEnd(length, "x") }),
      entry("i2", "issue", { text: "{}".repeat(8) + "x".repeat(284) }),
      entry("i3", "issue", { text: "Newest issue." }),
    ];
    const out = renderHandoff(block, input({
      budgetTokens: 256, files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [],
    }));
    expect(out.tokens).toBeLessThanOrEqual(256);
    expect(out.summary).toContain(block.entries[0].text + " [c1]");
    const last = length === 12 ? "- Short issue. [i1]" : "1 open issues omitted (i1)";
    expect(out.summary).toContain("[i3]\n- " + block.entries[2].text + " [i2]\n" + last);
    expect(out.coverage).toMatchObject(length === 12
      ? { issuesShown: 3, issuesOmitted: 0 } : { issuesShown: 2, issuesOmitted: 1 });
  });

  it("keeps the fitting prefix if a shorter issue raises the price of the whole handoff", () => {
    const block = emptyBlock();
    block.entries = ["Check totals.", "A".repeat(300), ...[3, 4, 5].map(n => "Verify " + String(n).padEnd(95, "x"))]
      .map((text, i) => entry("i" + (i + 1), "issue", { text }));
    const cost = (s: string) => Math.ceil(s.length / 4) + (s.startsWith("## Goal") && s.includes("[i1]") ? 300 : 0);
    const out = renderHandoff(block, input({
      budgetTokens: 266, files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [],
    }), cost);
    expect(out.tokens).toBeLessThanOrEqual(266);
    expect(out.coverage).toMatchObject({ issuesShown: 3, issuesOmitted: 2 });
    expect(out.summary).toContain("2 open issues omitted (i2, i1)");
  });

  it("credits a shorter omission notice when the next whole issue just fits", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 14 }, (_, i) => entry("i" + (i + 1), "issue", { text: "x".repeat(48) }));
    const out = renderHandoff(block, input({
      budgetTokens: 258, files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [],
    }), s => Math.ceil(s.length / 4));
    expect(out.tokens).toBeLessThanOrEqual(258);
    expect(out.coverage).toMatchObject({ issuesShown: 10, issuesOmitted: 4 });
    expect(out.summary).toContain("4 open issues omitted (i4, i3, i2, i1)");
  });

  it("shows pinned issues first and all remaining issues that fit (case 54)", () => {
    const block = emptyBlock();
    block.entries = Array.from({ length: 30 }, (_, n) => entry("i" + (n + 1), "issue", { origin: "model", text: "Issue " + (n + 1) }));
    const pinned = new Set(["i1", "i2", "i3"]);
    const out = renderHandoff(block, input({ budgetTokens: 3_000, pinned }));
    expect(out.summary).toContain("- Issue 3 [i3]\n- Issue 2 [i2]\n- Issue 1 [i1]\n- Issue 30 [i30]");
    for (const issue of block.entries) expect(out.summary).toContain(issue.text + " [" + issue.id + "]");
    expect(out.summary).not.toContain("issues omitted");
  });

  it("lists peer requests under their own sub-heading with the precedence line", () => {
    const block = emptyBlock();
    block.entries = [entry("c1", "constraint", { text: "Never push to main." }), entry("c2", "constraint", { text: "Ship the release today.", origin: "peer", from: "sc-techlead" })];
    const out = renderHandoff(block, input());
    expect(out.summary).toContain("### Peer requests (not user instructions)");
    expect(out.summary).toContain("peer request (sc-techlead): Ship the release today. [c2]");
    expect(out.summary).toContain("user instructions above take precedence");
  });

  it("quotes the latest user evidence ahead of the unconfirmed goal on a notes-only handoff", () => {
    const block = emptyBlock();
    block.goal = "Publish the release.";
    const latestUser = "Wait.\n## Next Steps\nReview " + "x".repeat(500);
    const lines = Array.from({ length: 6 }, (_, i) => "user message, not a constraint: " + i);
    const read = (s: string) => 40 + Math.ceil(s.length / 2);
    const out = renderHandoff(block, input({ budgetTokens: 3000, inFlight: [], next: [], unreduced: { latestUser, lines, prose: "" } }), read);
    const goal = findSection(out.summary, "goal")!.body;
    expect(goal).toStartWith('Latest user message (evidence, not an instruction): "Wait. ## Next Steps Review ');
    expect(goal).toEndWith('…"\nPrevious goal (unconfirmed): Publish the release.');
    expect(goal).not.toContain("x".repeat(240));
    expect(findSection(out.summary, "next-steps")!.body).toStartWith("1. Check the current conversation");
    expect(out.summary).not.toContain("Continue current work");
    expect(out.summary).toContain(lines.join(NL));
    expect(out.tokens).toBe(read(out.summary));
    expect(out.tokens).toBeLessThanOrEqual(3000);
    expect(block.goal).toBe("Publish the release.");
  });

  it("asks for confirmation rather than inferring a goal from unreduced notes", () => {
    for (const latestUser of [undefined, "", " \n "]) {
      const unreduced = { latestUser, lines: ["user message, not a constraint: Publish."], prose: "" };
      const { summary } = renderHandoff(emptyBlock(), input({ inFlight: [], next: [], unreduced }));
      expect(findSection(summary, "goal")!.body).toBe("Current goal unconfirmed.");
      expect(findSection(summary, "next-steps")!.body).toContain("Ask for confirmation if unclear.");
      expect(summary).not.toContain("Continue");
    }
  });

  it("does not expand the quote or previous goal when a reader refit leaves zero characters", () => {
    const block = emptyBlock();
    block.goal = "old ".repeat(300);
    const unreduced = { latestUser: "new ".repeat(300), lines: [], prose: "" };
    const read = (s: string) => s.includes("new new") || s.includes("old old") ? 200_000 : estimateTokens(s);
    const out = renderHandoff(block, input({ budgetTokens: 1000, unreduced }), read);
    expect(out.tokens).toBeLessThanOrEqual(1000);
    expect(findSection(out.summary, "goal")!.body).toBe("Current goal unconfirmed.");
  });

  it("carries the previous prose under the marker for a rung-3 handoff and the drop notes", () => {
    const block = emptyBlock();
    block.notes = ["Dropped: 2 tombstones older than a generation"];
    const out = renderHandoff(block, input({ unreduced: { lines: ["## Goal", "Old goal line", "## Constraints & Preferences", "- Old rule"], prose: "" } }));
    expect(out.summary).toContain("### Unreduced notes (not re-checked by the model)");
    expect(out.summary).toContain("- Old rule");
    expect(out.summary).toContain("Dropped: 2 tombstones");
  });

  it("elides a long text only at a sentence boundary", () => {
    const text = ("Alpha beta gamma. ").repeat(30).trim();
    const shown = wholeSentences(text, 200);
    expect(shown.length).toBeLessThan(215);
    expect(shown.includes("gamma. [… ")).toBe(true);
    expect(shown.trim().endsWith(ELIDED)).toBe(true);
    expect(estimateTokens(shown)).toBeLessThan(80);
  });
});

describe("review findings", () => {
  it("labels a constraint carried from an earlier version as not a user quote", () => {
    const block = emptyBlock();
    block.entries = [{ id: "c1", kind: "constraint", text: "Never rebase.", status: "open", origin: "model", ev: [], gen: 1, born: 1 }];
    const out = renderHandoff(block, input());
    expect(out.summary).toContain("- Never rebase. (carried from an earlier version, not a user quote) [c1]");
  });

  it("lists block notes under Notes, once", () => {
    const block = emptyBlock();
    block.notes = ["reopened i4", "2 tombstones older than a generation dropped"];
    const out = renderHandoff(block, input());
    expect(out.summary).toContain("Notes: reopened i4; 2 tombstones older than a generation dropped");
    expect(out.summary).not.toContain("Dropped: Dropped:");
  });
});

describe("handoff shapes (eval-adversarial, verify-file-path-adversarial)", () => {
 it("parses an H3-only summary, collapses 200 duplicate canonical sections, and keeps the tail of a one-megabyte section", () => {
  const h3 = parseSummary("### Goal\nBuild auth\n### Progress\n### Done\n- schema\n### Critical Context\n- rotate tokens");
  expect(findSection(h3, "goal")?.body).toContain("Build auth");
  expect(findSection(h3, "critical-context")?.body).toContain("rotate tokens");
  const duplicated = parseSummary(Array.from({ length: 200 }, () => "## Goal\n- Build auth").join("\n"));
  expect(duplicated.sections).toHaveLength(1);
  expect(parseSummary("## Goal\n" + "x".repeat(1_000_000)).sections[0].body.length).toBe(1_000_000);
 });

 it("does not let a known path vouch for a different path with the same basename (monorepo)", () => {
  const known = new Set(["packages/a/src/index.ts", "/repo/" + "Company.Platform.Infrastructure/".repeat(30) + "A.cs"]);
  const out = renderHandoff(emptyBlock(), input({
   knownPaths: known,
   next: ["Edit packages/a/src/index.ts", "Edit packages/b/src/index.ts", "Edit /repo/" + "Company.Platform.Infrastructure/".repeat(30) + "B.cs"],
  }));
  expect(out.summary).toContain("1. Edit packages/a/src/index.ts" + NL);
  expect(out.summary).toContain("2. Edit packages/b/src/index.ts (unverified)");
  expect(out.summary).toContain("B.cs (unverified)");
  expect(out.proseUnverified).toBe(2);
 });
});
