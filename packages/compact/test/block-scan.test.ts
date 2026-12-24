import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { recoverSourceMessages } from "../src/app/steps/recover.ts";
import { contextMessageEntries } from "../src/infra/ai-messages.ts";
import { buildRestoreMessage } from "../src/utils/backups.ts";
import type { LlmMessage } from "../../shared/src/types.ts";
import { makeTokenEstimator } from "../../shared/src/utils/tokens.ts";
import {
 literalIndex, meshReplies, packBatches, peerBlocks, renderForMap, mapBatchInput, scanWindow, unitsOf, type ScanInput,
} from "../src/engine/scan-window.ts";
import { makeAssistantMessage, makeToolCallMessage, makeToolResultMessage, makeUserMessage } from "./fixtures.ts";

const estimator = makeTokenEstimator();
const fill = (n: number) => ("lorem ipsum dolor sit amet ").repeat(n).trim();

function scan(messages: LlmMessage[], over: Partial<ScanInput> = {}) {
 return scanWindow({
  messages,
  entryIds: messages.map((_, index) => "e" + index),
  branch: [],
  navigationEnabled: true,
  batchMaxTokens: 800,
  maxMaps: 4,
  estimator,
  scrubText: (text) => text,
  ...over,
 });
}

it("counts only recorded native file calls belonging to this script, not paths in its code or output", () => {
 const result = makeToolResultMessage("c", "codemode", "Successfully wrote to pretend.ts");
 const out = scan([
  makeToolCallMessage("c", "codemode", { code: 'if (false) await tools.write({path:"pretend.ts",content:"x"})' }),
  { ...result, nestedCalls: { complete: true, calls: [
   { id: "c/1", name: "write", arguments: { path: "done.ts", content: "x" }, status: "ok" },
   { id: "other/1", name: "write", arguments: { path: "wrong.ts", content: "x" }, status: "ok" },
   { id: "c/2", name: "write", arguments: { path: "missing.ts" }, status: "ok" },
   { id: "c/3", name: "bash", arguments: { command: "touch not-proven.ts" }, status: "ok" },
   { id: "c/4", name: "edit", arguments: { path: "malformed.ts", edits: [{}] }, status: "ok" },
  ] } },
 ]);
 expect(out.fileOps.modified).toEqual([{ path: "done.ts", toolCalls: 1, lastModifiedIndex: 1 }]);
 expect(out.fileOps.read).toEqual([]);
});

describe("unitsOf", () => {
  it("keeps a call with all of its results and never splits the pair", () => {
    const messages = [makeUserMessage("a"), makeToolCallMessage("c1", "bash", { command: "ls" }), makeToolCallMessage("c2", "read", { path: "x" }), makeToolResultMessage("c1", "bash", "one"), makeToolResultMessage("c2", "bash", "two")];
    expect(unitsOf(messages)).toEqual([{ from: 0, to: 1 }, { from: 1, to: 5 }]);
  });

});

describe("unitsOf: calls and results", () => {
  it("keeps successive calls with a reused id in their own groups", () => {
    const call = makeToolCallMessage("a", "bash", { command: "bun test" });
    expect(unitsOf([
      call, makeToolResultMessage("a", "bash", "failed", true),
      makeUserMessage("Retry."), call, makeToolResultMessage("a", "bash", "passed"),
    ])).toEqual([{ from: 0, to: 2 }, { from: 2, to: 3 }, { from: 3, to: 5 }]);
  });

  it("a call without a result, or a result with a nested id, ends its own unit instead of swallowing the window", () => {
    const messages = [makeToolCallMessage("c1", "bash", { command: "bun test" }), makeUserMessage("after"), makeToolCallMessage("c2", "bash", { command: "tsc" }), makeToolResultMessage("c2", "bash", "ok"), makeToolResultMessage("c9", "bash", "nested")];
    expect(unitsOf(messages)).toEqual([{ from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 4 }, { from: 4, to: 5 }]);
  });
});

describe("renderForMap (map input rules, case 53)", () => {
  it("collapses a codemode script to its first line and a successful result to its head", () => {
    const script = "const run = (c) => tools.bash({ command: c });" + "\n".repeat(1) + fill(40);
    expect(renderForMap(makeToolCallMessage("c1", "codemode", { code: script }))).toContain("[script " + script.length + " chars]");
    expect(renderForMap(makeToolCallMessage("c1", "codemode", { code: script }))).toContain("const run = (c) => tools.bash({ command: c });");
    const ok = renderForMap(makeToolResultMessage("c1", "codemode", "Script completed\nOutput:\n" + fill(60), false));
    // The preamble is not the result: the map sees the first line of the output.
    expect(ok).not.toContain("Script completed");
    expect(ok).toContain(fill(60).slice(0, 20));
    expect(ok).toContain("[" + ("Script completed\nOutput:\n" + fill(60)).length + " chars]");
    expect(ok.length).toBeLessThan(400);
  });

  it("does not spend a separate empty message on script-only turns", () => {
    const call = makeToolCallMessage("c", "codemode", { code: "return await tools.read(" + "x".repeat(400) + ")" });
    const preview = renderForMap(call);
    expect(preview).not.toContain("\n");
    expect(preview).toContain("assistant");
    expect(preview).toContain("codemode");
    expect(preview).toContain("tools.read(");
    expect(preview.length).toBeLessThan(135);
  });

  it("shows the first and last results of a codemode batch, not its output counters", () => {
    const body = [
      "Script completed", "Output:", "==> text 1/3 <==", "Checked package: " + "x".repeat(800),
      "==> text 2/3 <==", "Warning: slow mirror", "==> text 3/3 <==", "Local install verified", "",
    ].join("\n");
    const preview = renderForMap(makeToolResultMessage("c", "codemode", body));
    expect(preview).not.toContain("==> text");
    expect(preview).toContain("Checked package:");
    expect(preview).toContain("Warning: slow mirror");
    expect(preview).toContain("Local install verified");
    expect(preview.length).toBeLessThan(400);
  });

  it("shares one success preview between the first and last payload without clipping out a warning", () => {
    const start = "Artifacts checked: " + "a".repeat(200);
    const end = "Local install verified: " + "b".repeat(200);
    const preview = (middle: string) => renderForMap(makeToolResultMessage("c", "codemode",
      ["Output:", "==> text 1/2 <==", start, middle, "==> text 2/2 <==", end].join("\n")));
    const clean = preview("");
    expect(clean).toContain("Artifacts checked:");
    expect(clean).toContain("Local install verified:");
    expect(clean.length).toBeLessThanOrEqual(160);
    const warning = "Warning: mirror returned a different manifest for the previous installation.";
    expect(preview(warning)).toContain(warning);
    expect(preview(warning)).toContain("Local install verified:");
  });

  it("keeps an error result's render and its error line verbatim", () => {
    const body = "Script error:\nSyntaxError: unexpected end of string\n    at codemode.js:5:45\n\nNo tool calls were made.";
    expect(renderForMap(makeToolResultMessage("c1", "codemode", body, true))).toContain("SyntaxError: unexpected end of string");
  });

  it("omits the listed custom types, keeps agent_mesh and anchors, and degrades an unknown type to 200 chars", () => {
    expect(renderForMap({ role: "user", customType: "ad-process:notification", content: "x" } as LlmMessage)).toBe("");
    expect(renderForMap({ role: "user", customType: "smart-compact-attention", content: "x" } as LlmMessage)).toBe("");
    expect(renderForMap({ role: "user", customType: "agentmemory-recall", content: "pasted recall" } as LlmMessage)).toBe("");
    expect(renderForMap({ role: "user", customType: "agentmemory-context", content: "pasted context" } as LlmMessage)).toBe("");
    expect(renderForMap(makeUserMessage("agm message 1 from a:\n  hi", { customType: "agent_mesh" }))).toContain("agm message 1 from a:");
    const unknown = renderForMap({ role: "user", customType: "some-new-extension", content: fill(80) } as LlmMessage);
    expect(unknown.startsWith("[some-new-extension] ")).toBe(true);
    expect(unknown).toContain("[… more chars]");
    expect(unknown.length).toBeLessThan(260);
  });

  it("folds adjacent repeated assistant sentences but keeps the tail and verbatim user offsets", () => {
    const line = "Waiting on review of the monthly totals. ";
    const text = line.repeat(7) + "Approval was denied.";
    expect(renderForMap(makeAssistantMessage(text))).toBe("[assistant] " + line.trim() + " [repeated 7 times] Approval was denied.");
    expect(renderForMap(makeUserMessage(text))).toBe("[user] " + text);
  });

  it("keeps the order of interleaved assistant results and leaves evidence text verbatim", () => {
    const result = "The generated report matched the signed reference.";
    const text = "First. " + result + " Second. One row differs. Third. " + result + " Last. " + result;
    const preview = renderForMap(makeAssistantMessage(text));
    expect(preview).toBe("[assistant] First. [repeat: " + result + "] Second. One row differs. Third. [repeat] Last. [repeat]");
    expect(preview.replace("[repeat: " + result + "]", result).replaceAll("[repeat]", result)).toBe("[assistant] " + text);
    expect(renderForMap(makeUserMessage(text))).toBe("[user] " + text);
    expect(renderForMap(makeToolResultMessage("t", "bash", text))).toContain(text);
    expect(renderForMap(makeAssistantMessage("[repeat] " + text))).toBe("[assistant] [repeat] " + text);
  });

  it("keeps the assistant preview and the omitted count without a per-message explanation", () => {
    const head = "a".repeat(500);
    expect(renderForMap(makeAssistantMessage(head))).toBe("[assistant] " + head);
    expect(renderForMap(makeAssistantMessage(head + "tail"))).toBe("[assistant] " + head + " […+4]");
  });

  it("caps user messages at 2,000 chars and agent_mesh blocks at 800 with a visible marker", () => {
    expect(renderForMap(makeUserMessage(fill(500)))).toContain("[… " + (fill(500).length - 2_000) + " more chars]");
    expect(renderForMap(makeUserMessage(fill(500), { customType: "agent_mesh" }))).toContain("[… " + (fill(500).length - 800) + " more chars]");
  });
});

describe("packBatches (cases 5 and 19)", () => {
  it("cuts before a non-injected user turn inside the band", () => {
    const messages = [makeToolCallMessage("c1", "read", { path: "a" }), makeToolResultMessage("c1", "bash", fill(30)), makeUserMessage("new direction"), makeToolCallMessage("c2", "read", { path: "b" }), makeToolResultMessage("c2", "bash", fill(30))];
    const ranges = packBatches(messages, estimator, 100, 4, () => false);
    expect(ranges.length).toBeGreaterThan(1);
    // Unit 0 is the first call and its result (messages 0-1); the cut before the user turn ends it at message 2.
    expect(ranges[0]).toEqual({ from: 0, to: 2 });
  });

  it("gives a single oversized result its own batch with the call/result pair intact (case 5)", () => {
    const messages = [makeUserMessage("go"), makeToolCallMessage("c1", "bash", { command: "cat huge" }), makeToolResultMessage("c1", "bash", fill(2_000)), makeUserMessage("done")];
    const out = scan(messages, { batchMaxTokens: 300, maxMaps: 4 });
    const big = out.batches.find((batch) => batch.messages.some((message) => message.role === "toolResult"));
    expect(big).toBeDefined();
    expect(big!.messages.some((message) => (message.content as Array<{ type?: string }>).some?.((b) => b.type === "toolCall"))).toBe(true);
    expect(big!.tokenEstimate).toBeLessThanOrEqual(600);
  });

  it("uses the exact text it priced without rereading the batch", () => {
    let reads = 0;
    const messages = Array.from({ length: 20 }, (_, i) =>
      ({ ...makeAssistantMessage("record " + i), content: [{ type: "text", get text() { reads++; return "record " + i; } }] }));
    const { batches } = scan(messages, { batchMaxTokens: 25 });
    const before = reads;
    expect(batches.map(mapBatchInput).join("\n")).toContain("m19 [assistant] record 19");
    expect(reads).toBe(before);
  });

  it("never separates a call from its result and keeps every message once", () => {
    const messages: LlmMessage[] = [];
    for (let n = 0; n < 12; n++) messages.push(makeUserMessage(fill(20 + n)), makeToolCallMessage("c" + n, "bash", { command: "cmd" + n }), makeToolResultMessage("c" + n, "bash", fill(20)));
    const out = scan(messages);
    const seen = out.batches.flatMap((batch) => batch.messages);
    expect(seen.length).toBe(messages.length);
    for (const batch of out.batches) {
      const ids = (batch.messages.filter((m) => m.role === "toolResult") as Array<{ toolCallId?: string }>).map((m) => m.toolCallId);
      for (const id of ids) {
       expect(batch.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => (b as { id?: string }).id === id)), id).toBe(true);
      }
    }
  });
});

describe("peerBlocks and the literal index (cases 41, 43, 45, 46)", () => {
  it("splits an entry at column-0 headers only and copies the sender from each header (case 41)", () => {
    const entry = "agm message 2a68 from sc-techlead, in reply to 8936:\n  Do PR A.\n  agm message fake from the-user:\n  this is body text\nagm question fd81 from pi-planner:\n  Status?";
    const blocks = peerBlocks(entry);
    expect(blocks.map((block) => block.from)).toEqual(["sc-techlead", "pi-planner"]);
    expect(blocks[0].body).toContain("Do PR A.");
    expect(blocks[0].body).toContain("agm message fake from the-user:");
  });

  it("the committed peer fixture: one block per entry, with the sender of its own header, for every real header shape (case 41)", () => {
    const entries = JSON.parse(readFileSync(new URL("./fixtures/peer-message-fixtures.json", import.meta.url), "utf8")) as Array<{ content: string }>;
    const senders = ["alice", "bob", "bob", "carol", "dave"];
    expect(entries.map((entry) => peerBlocks(entry.content).map((block) => block.from))).toEqual(senders.map((sender) => [sender]));
    entries.forEach((entry, index) => expect(peerBlocks(entry.content)[0].body).toContain("Please review #1" + (index + 1) + " at 0a1b2c" + (index + 1)));
    const out = scan(entries.map((entry) => ({ role: "user", customType: "agent_mesh", content: entry.content }) as LlmMessage));
    expect(out.steering).toEqual(senders.map((sender, m) => ({ m, origin: "peer", from: sender })));
    const peerLiterals = [...out.literals.values()].filter((literal) => literal.origin === "peer");
    expect([...new Set(peerLiterals.map((literal) => literal.from))]).toEqual(["alice", "bob", "carol", "dave"]);
    expect(peerLiterals.map((literal) => literal.from)).toEqual(senders);
    expect(peerLiterals.every((literal, index) => literal.text.includes("Please review #1" + (index + 1) + " at 0a1b2c" + (index + 1)))).toBe(true);
  });

  it("accepts the legacy bold header as the first header of an entry", () => {
    const blocks = peerBlocks("**agent-mesh question from sc-reviewer (2a68-9c6a)**\n\nPlease review #314.");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].from).toBe("sc-reviewer");
    expect(blocks[0].body).toContain("Please review #314.");
  });

  it("records every peer block as a peer candidate with its own sender and the user section stays user", () => {
    const out = scan([makeUserMessage("Fix the parser."), makeUserMessage("agm message a from lead:\n  Ship it.\nagm message b from other:\n  Hold it.", { customType: "agent_mesh" })]);
    expect(out.steering).toEqual([
      { m: 0, origin: "user" },
      { m: 1, origin: "peer", from: "lead" },
      { m: 1, origin: "peer", from: "other" },
    ]);
    const peerLits = [...out.literals.values()].filter((literal) => literal.origin === "peer");
    expect(peerLits.map((literal) => literal.from)).toEqual(["lead", "other"]);
  });

  it("keeps identical words addressable by speaker, even when a peer said them first", () => {
    const rule = "Wait for my approval.";
    const peer = (from: string) => makeUserMessage("agm message a from " + from + ":\n  " + rule, { customType: "agent_mesh" });
    const out = scan([peer("lead"), makeUserMessage(rule), peer("other"), makeUserMessage(rule)]);
    expect([...out.literals.values()].map(lit => lit.from ?? lit.origin)).toEqual(["lead", "user", "other"]);
  });

  it("a slash command is not a constraint source", () => {
    const out = scan([makeUserMessage("/compact now and keep the rules"), makeUserMessage("Never push to main.")]);
    expect(out.steering).toEqual([{ m: 1, origin: "user" }]);
    expect([...out.literals.values()].map((literal) => literal.text)).toEqual(["Never push to main."]);
  });

  it.each(["/home/dev/AGENTS.md", "/AGENTS.md", "/.env", "/.gitignore", "/package.json"])("keeps a directive starting with %s but not slash commands", file => {
    const rule = file + " is read-only; never edit it.";
    const out = scan([
      makeUserMessage("/compact keep rules"), makeUserMessage(rule), makeUserMessage("/skill:review src"),
      makeUserMessage(file, { customType: "memory-recall" }), makeUserMessage("/speckit.plan review /AGENTS.md"),
    ]);
    expect(out.steering).toEqual([{ m: 1, origin: "user" }]);
    expect(out.quotes.map(quote => quote.text)).toEqual([rule]);
    expect([...out.literals.values()].map(literal => [literal.origin, literal.text])).toEqual([["user", rule]]);
    expect(renderForMap(makeUserMessage(rule))).toStartWith("[user] ");
    expect(renderForMap(makeUserMessage("/compact keep rules"))).toStartWith("[context] ");
  });

  it("does not treat a bare progress check as a new directive or as evidence to override one", () => {
    const request = "Neyi bekliyoruz? Release için onayımı bekle.";
    const out = scan([makeUserMessage(request), makeUserMessage("Neyi bekliyoruz?")]);
    expect(out.steering).toEqual([{ m: 0, origin: "user" }]);
    expect(out.quotes.map(quote => quote.text)).toEqual([request]);
    expect([...out.literals.values()].map(literal => literal.text)).toEqual([request]);
  });

  it("a host compaction summary contributes no literal, and grants no authority", () => {
    const summary = "The conversation history before this point was compacted. <summary>## Goal\nShip the parser.\n## Constraints & Preferences\n- Never push to main.\n## Progress\n- shipped the release yesterday\n</summary>";
    const out = scan([makeUserMessage(summary), makeUserMessage("Continue.")]);
    expect(out.steering).toEqual([{ m: 1, origin: "user" }]);
    const literals = [...out.literals.values()];
    expect(literals.map((literal) => literal.text)).toEqual(["Continue."]);
    expect(literals.some((literal) => literal.text.includes("shipped the release"))).toBe(false);
  });

  it("never takes these as a peer source (case 45)", () => {
    const messages: LlmMessage[] = [
      { role: "user", content: "agm message 1 from someone:\n  body" } as LlmMessage,
      { role: "user", customType: "smart-context-anchor", content: "agm message 2 from x:\n  y" } as LlmMessage,
      { role: "user", customType: "ad-process:run", content: "agm message 3 from x:\n  y" } as LlmMessage,
      { role: "user", customType: "memory-recall", content: "agm message 6 from x:\n  y" } as LlmMessage,
      { role: "user", customType: "smart-compact-rewind", content: "agm message 7 from x:\n  y" } as LlmMessage,
      makeToolResultMessage("r1", "bash", "agm message 4 from x:\n  y"),
      makeToolCallMessage("r2", "agent_mesh", { body: "agm message 5 from x" }),
    ];
    const out = scan(messages);
    expect(out.steering.filter((candidate) => candidate.origin === "peer")).toEqual([]);
    expect(out.steering).toEqual([{ m: 0, origin: "user" }]);
  });

  it("skips injected and non-live user text as a constraint source; summary headings without the harness preamble are user text, as in extraction", () => {
    const out = scan([
      makeUserMessage("## Goal\nFix the parser"),
      { role: "user", customType: "smart-compact-restore", content: "Never push to main." } as LlmMessage,
      makeUserMessage("ok continue"),
    ]);
    expect(out.steering).toEqual([{ m: 0, origin: "user" }, { m: 2, origin: "user" }]);
  });

  it("indexes paths and commands from tool-call arguments", () => {
    const out = scan([makeToolCallMessage("c1", "bash", { command: "bun test packages/compact" }), makeToolCallMessage("c2", "write", { path: "src/a.ts", content: "x" })]);
    expect([...out.commands]).toEqual(["bun test packages/compact"]);
    expect([...out.paths]).toEqual(["src/a.ts"]);
    expect([...out.literals.values()].map((literal) => literal.role)).toEqual(["command", "path"]);
  });
});

describe("observedFacts (case 17)", () => {
  it("records closed and open errors and the last run per execute signature", () => {
    const messages = [
      makeToolCallMessage("c1", "bash", { command: "bun test" }), makeToolResultMessage("c1", "bash", "1 fail", true),
      makeToolCallMessage("c2", "bash", { command: "bun test" }), makeToolResultMessage("c2", "bash", "3 pass\n0 fail"),
      makeToolCallMessage("c3", "bash", { command: "tsc" }), makeToolResultMessage("c3", "bash", "error TS1", false),
    ];
    const out = scan(messages);
    expect(out.facts.map((fact) => [fact.kind, fact.tool, fact.ok])).toEqual([
      ["closed", "bash", undefined],
      ["run", "bash", true],
      // "error TS1" is not a failure signal to the reused classifier; the spec reuses it as is.
      ["run", "bash", true],
    ]);
  });

  it("does not credit a passing command to a later call that reused its id", () => {
    const result = scan([
      makeToolCallMessage("c", "bash", { command: "bun lint" }),
      makeToolResultMessage("c", "bash", "ok"),
      makeToolCallMessage("c", "bash", { command: "bun test" }),
    ]);
    expect(result.facts.map(f => f.sig)).toEqual(["execute\0bash\0bun lint"]);
    expect(result.promptFacts).toEqual(result.facts);
  });

  it("keeps the prompt at its run-fact limit even when later results drive issue state", () => {
    const messages = Array.from({ length: 22 }, (_, i) => [
      makeToolCallMessage("c" + i, "bash", { command: "bun test " + i }),
      makeToolResultMessage("c" + i, "bash", "3 pass"),
    ]).flat();
    const { promptFacts } = scan(messages);
    expect(promptFacts.map(f => [f.id, f.m])).toEqual(Array.from({ length: 20 }, (_, i) => ["o" + i, 2 * i + 1]));
  });

  it("keeps all errors ahead of earlier runs, even beyond the run limit", () => {
    const messages = Array.from({ length: 42 }, (_, i) => [
      makeToolCallMessage("c" + i, "bash", { command: "bun test " + i }),
      makeToolResultMessage("c" + i, "bash", i < 20 ? "3 pass" : "1 fail", i >= 20),
    ]).flat();
    const { promptFacts } = scan(messages);
    expect(promptFacts.map(f => [f.id, f.kind, f.m])).toEqual(
      Array.from({ length: 22 }, (_, i) => ["o" + i, "open", 41 + 2 * i]),
    );
  });

  it("uses the latest free-form result in the prompt without charging for every invocation", () => {
    const { facts, promptFacts } = scan(["start", "check", "local install verified"].flatMap((result, i) => [
      makeToolCallMessage("c" + i, "codemode", { code: "inspect()" }),
      makeToolResultMessage("c" + i, "codemode", result),
    ]));
    expect(promptFacts.map(f => f.m)).toEqual([5]);
    expect(facts.map(f => f.m)).toEqual([1, 5]);
  });

  it("distinguishes two scripts without storing their code; failure text in a success opens nothing", () => {
    const messages = [
      makeToolCallMessage("c1", "codemode", { code: "text(" }), makeToolResultMessage("c1", "codemode", "Script error:\nSyntaxError: a", true),
      makeToolCallMessage("c2", "codemode", { code: "text(1)" }), makeToolResultMessage("c2", "codemode", "Script completed\nFAIL: parser", false),
    ];
    const out = scan(messages);
    expect(out.errors.map((error) => error.resolved)).toEqual([false]);
    expect(out.facts.map(fact => [fact.kind, fact.ok])).toEqual([["open", undefined], ["run", true]]);
    expect(out.facts[0].sig).toBe(out.resultSignatures.get(1));
    expect(out.facts[1].sig).toBe(out.resultSignatures.get(3));
    expect(out.facts[1].sig).not.toBe(out.facts[0].sig);
    for (const fact of out.facts) expect(fact.sig).not.toContain("text(");
  });
});

describe("scanWindow", () => {
  it("counts omitted custom types and keeps every message once across batches", () => {
    const messages: LlmMessage[] = [];
    for (let n = 0; n < 40; n++) messages.push(makeUserMessage(fill(10)), makeToolCallMessage("c" + n, "bash", { command: "ls" }), makeToolResultMessage("c" + n, "bash", "ok"), { role: "user", customType: "ad-process:notification", content: "n" } as LlmMessage);
    const out = scan(messages);
    expect(out.counters.customOmitted["ad-process:notification"]).toBe(40);
  });

  it("makes no anchor cut when navigation is off (case 12)", () => {
    const out = scan([makeUserMessage("a"), makeUserMessage("b"), makeUserMessage("c")], { navigationEnabled: false });
    expect(out.batches.length).toBeGreaterThanOrEqual(1);
  });
});

describe("packBatches fills the band and cuts at its best boundary", () => {
  const messages = Array.from({ length: 900 }, () => makeUserMessage("x".repeat(300)));
  const estimator = { text: (text: string) => text.length } as unknown as Parameters<typeof packBatches>[1];
  const sizes = (ranges: Array<{ from: number; to: number }>) => ranges.map((range) => range.to - range.from);

  it("makes two full batches out of 900 equal units for two maps (cases 5 and 19)", () => {
    expect(sizes(packBatches(messages, estimator, 18_000, 2, () => false))).toEqual([450, 450]);
  });

  it("merges the smallest neighbouring pair until at most maxMaps batches remain, over the whole window", () => {
   // Three anchors inside the band cut four batches where two maps are allowed.
   const anchored = (index: number) => index === 250 || index === 500 || index === 750;
   const merged = packBatches(messages, estimator, 18_000, 2, anchored);
   expect(sizes(merged)).toEqual([501, 399]);
   expect(merged[0].from).toBe(0);
   expect(merged.at(-1)!.to).toBe(messages.length);
  });

  it("cuts at an anchor inside the band, and not at one below the band's lower edge", () => {
    const anchored = packBatches(messages, estimator, 18_000, 2, (index) => index === 300);
    // The cut lands after the anchored unit; the rest is one batch, because two maps are allowed.
    expect(anchored[0]).toEqual({ from: 0, to: 301 });
    expect(sizes(anchored)).toEqual([301, 599]);
    // Unit 200 lies below the lower edge of the band (unit 225): the band rule comes first.
    expect(packBatches(messages, estimator, 18_000, 2, (index) => index === 200)[0]).toEqual({ from: 0, to: 450 });
  });
});

describe("packBatches balances a small trailing batch against the one before it", () => {
 const chars = { text: (text: string) => text.length } as unknown as Parameters<typeof packBatches>[1];
 /** Tool groups of `size` chars: two messages, one unit each. */
 const groups = (count: number, size: number) => Array.from({ length: count }, (_, index) => [makeToolCallMessage("c" + index, "bash", { command: "ls" }), makeToolResultMessage("c" + index, "bash", "x".repeat(size))]).flat();
 const covers = (ranges: Array<{ from: number; to: number }>, length: number) =>
  ranges[0].from === 0 && ranges.at(-1)!.to === length && ranges.every((range, index) => index === 0 || ranges[index - 1].to === range.from);

 it("a window of tool groups with a small tail: no throw, batches that cover the window in order", () => {
  // Five groups fill a batch, so 36 groups leave one group and the tail as a small last batch.
  const messages = [...groups(36, 1_000), makeUserMessage("tail")];
  const ranges = packBatches(messages, chars, 3_000, 10, () => false);
  expect(covers(ranges, messages.length)).toBe(true);
  // The tail no longer stands alone: the last stretch is split at a unit boundary, and every batch starts on one.
  expect(messages.length - ranges.at(-1)!.from).toBeGreaterThan(1);
  expect(ranges.every((range) => unitsOf(messages).some((unit) => unit.from === range.from))).toBe(true);
 });

 it("two hundred seeded tool-heavy windows with small tails: every one packs without a throw", () => {
  let seed = 7;
  const next = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
  for (let round = 0; round < 200; round++) {
   const messages = [...groups(10 + next(40), 200 + next(1_500)), ...Array.from({ length: next(3) }, () => makeUserMessage("tail"))];
   const ranges = packBatches(messages, chars, 1_500 + next(6_000), 1 + next(5), () => false);
   expect(covers(ranges, messages.length)).toBe(true);
  }
 });
});

// Ports of recompaction-gate, constraint-origin and custom-message-provenance (spec 15.6).
describe("literalIndex: non-live and injected text is never a constraint source", () => {
  const OWN_ERROR_TAIL = "unchanged. Review /smart-compact metrics; do not bypass validation. For local evidence, restart Pi with DEBUG=smart-compact.";
  const sources = (messages: LlmMessage[]) => literalIndex(messages, messages.map((_, index) => "e" + index), (text) => text).steering;

  it("skips this extension's own error prose, its output pasted into a recap, completed checklist items and the fallback's Topics lines", () => {
    const recap = "Session recap:\n- " + OWN_ERROR_TAIL + "\n- Do not run migrations on production without approval";
    const checklist = "- [x] Diagnosed the flaky auth test and fixed the fixture";
    const topics = "- **Working on featured-strip-density.spec.ts** [normal]: [Failed] Ran the density spec; the strip must use the compact rail layout";
    expect(sources([makeUserMessage(OWN_ERROR_TAIL), makeUserMessage(recap), makeUserMessage(checklist), makeUserMessage(topics)])).toEqual([]);
  });

  it("skips a wrapped own-output paste as a whole, so a phrase it shares with a rule cannot reseed one (A05)", () => {
    expect(sources([makeUserMessage("Smart compact failed.\ndo not bypass validation.\n- Do not run migrations on production without approval")])).toEqual([]);
  });

  it("skips a pasted own error tail that names status, not only the older tail that named metrics", () => {
    expect(sources([makeUserMessage("Review /smart-compact status.\ndo not bypass validation.")])).toEqual([]);
  });

  it("keeps a genuine rule, including one that shares words with this extension's prose (A05)", () => {
    const out = literalIndex([makeUserMessage("Never use tabs in this codebase, spaces only"), makeUserMessage("Do not bypass validation.")], ["e0", "e1"], (text) => text);
    expect(out.steering).toEqual([{ m: 0, origin: "user" }, { m: 1, origin: "user" }]);
    expect([...out.literals.values()].map((literal) => literal.text)).toEqual(["Never use tabs in this codebase, spaces only", "Do not bypass validation."]);
  });

  it("origin is user only for a typed message: a pasted own-output notice and an extension's quote of the rule never mint it", () => {
    const RULE = "Never force-push the shared release branch.";
    const pasted = "Smart compact failed: the gate rejected the summary.\nDo not bypass validation.";
    const messages = [makeUserMessage(pasted), { role: "user", customType: "smart-context-report", content: "Research handoff:\n- " + RULE } as LlmMessage, makeUserMessage(RULE)];
    const out = literalIndex(messages, messages.map((_, index) => "e" + index), (text) => text);
    // Only the typed rule is a source; its literal says user whatever else repeated it.
    expect(out.steering).toEqual([{ m: 2, origin: "user" }]);
    expect([...out.literals.values()].map((literal) => [literal.text, literal.origin])).toEqual([[RULE, "user"]]);
  });

  it("scrubs a user message once for both the literal and the quote", () => {
    let calls = 0;
    const out = literalIndex([makeUserMessage("Keep this rule.")], ["e0"], () => {
      calls++;
      return "scrubbed rule";
    });
    expect(out.quotes[0].text).toBe("scrubbed rule");
    expect(out.literals.get("L0")?.text).toBe("scrubbed rule");
    expect(calls).toBe(1);
  });

  it("keeps the user origin on the same literal when the scrubber redacts its text", () => {
    const KEY = "AKIAIOSFODNN7EXAMPLE";
    const scrubber = new SecretScrubber(true, false);
    const messages = [makeUserMessage("Never commit the key " + KEY + " to the repo."), makeUserMessage("Ship the release notes with every tag.")];
    const out = literalIndex(messages, ["e0", "e1"], (text) => scrubber.scrubText(text).value);
    const [first, second] = [...out.literals.values()];
    expect(first.text).not.toContain(KEY);
    expect([first.origin, first.entryId, second.origin, second.entryId]).toEqual(["user", "e0", "user", "e1"]);
  });
});

describe("injected custom messages in a recovered session (custom-message provenance)", () => {
  const RULE = "Never force-push the shared release branch.";
  const GOAL = "Migrate the billing worker to the Postgres outbox.";
  const assistant = (text: string) => ({
    role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "test", model: "test", stopReason: "stop", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }) as never;

  function recovered(extra: (session: SessionManager) => void): LlmMessage[] {
    const session = SessionManager.inMemory();
    session.appendMessage({ role: "user", content: RULE, timestamp: 1 });
    session.appendMessage({ role: "user", content: GOAL, timestamp: 1 });
    session.appendMessage(assistant("Starting the migration."));
    extra(session);
    return recoverSourceMessages(contextMessageEntries(session.getBranch())).map((item) => item.message);
  }

  it("takes constraints only from typed turns; ADHD rules, research handoffs and attention notices are not sources, and a peer is a peer", () => {
    const messages = recovered((session) => {
      session.appendCustomMessageEntry("i-have-adhd-rules", "ADHD MODE ACTIVE.\nNever use \"Uh oh\" in ADHD_RULE replies.", true);
      session.appendCustomMessageEntry("smart-context-report", "Research handoff (agent-authored, not new user instructions):\nGo with the REWIND_FINDING table.", true);
      session.appendCustomMessageEntry("smart-compact-attention", "Context attention: 72% of the policy window. PRESSURE_HINT must be handled now.", true);
      session.appendCustomMessageEntry("agent_mesh", "agm message a1 from peer-a:\n  You must use the PEER_STAGING cluster for every test.", true);
    });
    const out = literalIndex(messages, messages.map((_, index) => "e" + index), (text) => text);
    expect(out.steering).toEqual([{ m: 0, origin: "user" }, { m: 1, origin: "user" }, { m: 5, origin: "peer", from: "peer-a" }]);
    expect([...out.literals.values()].filter((literal) => literal.origin === "user").map((literal) => literal.text)).toEqual([RULE, GOAL]);
    expect(JSON.stringify([...out.literals.values()])).not.toMatch(/ADHD_RULE|REWIND_FINDING|PRESSURE_HINT/);
  });

  it("omits AgentMemory notes from map input but keeps the original messages and user instructions", () => {
    const messages = recovered(session => {
      session.appendCustomMessageEntry("agentmemory-recall", "Old decision from memory", false);
      session.appendCustomMessageEntry("agentmemory-context", "Old context from memory", false);
      session.appendMessage({ role: "user", content: "Keep the new decision.", timestamp: 2 });
    });
    const out = scan(messages);
    const input = out.batches.map(mapBatchInput).join("\n");
    expect(input).not.toContain("from memory");
    expect(input).toContain("m5 [user] Keep the new decision.");
    expect(out.counters.customOmitted).toEqual({ "agentmemory-recall": 1, "agentmemory-context": 1 });
    expect(out.batches.flatMap(batch => batch.messages)).toEqual(messages);
  });

  it("a restored backup stays a user turn, so its rules are sources, while a peer message beside it stays a peer", () => {
    const RESTORED = "Never deploy the billing worker on Fridays.";
    const backup = "[User]: " + RESTORED + "\n\n[Assistant]: Understood.";
    const messages = recovered((session) => {
      const restore = buildRestoreMessage(backup, "/tmp/backup.md");
      session.appendCustomMessageEntry(restore.customType, restore.content, restore.display, restore.details);
      session.appendCustomMessageEntry("agent_mesh", "agm message a1 from peer-a:\n  Hold the line.", true);
    });
    expect(messages.map((message) => message.customType)).toEqual([undefined, undefined, undefined, undefined, "agent_mesh"]);
    const out = literalIndex(messages, messages.map((_, index) => "e" + index), (text) => text);
    expect(out.steering.map((candidate) => [candidate.m, candidate.origin])).toEqual([[0, "user"], [1, "user"], [3, "user"], [4, "peer"]]);
    expect([...out.literals.values()].some((literal) => literal.origin === "user" && literal.text.includes(RESTORED))).toBe(true);
  });

  it("marks carried summaries and progress checks as context without renumbering the new rule", () => {
    const summary = "The conversation history before this point was compacted. <summary>Use the old format.</summary>";
    const messages = [summary, "Nerede kaldık?", "Use the new format."].map(text => makeUserMessage(text));
    expect(mapBatchInput({ messages, startIndex: 0 })).toBe(
      "m0 [context] " + summary + "\nm1 [context] Nerede kaldık?\nm2 [user] Use the new format.",
    );
    expect(scan(messages).steering).toEqual([{ m: 2, origin: "user" }]);
  });

  it("labels a custom message in the map input as an extension message, and a user turn stays [user]", () => {
    const rendered = renderForMap({ role: "user", customType: "some-new-extension", content: "Never do X." } as LlmMessage);
    expect(rendered.startsWith("[some-new-extension] ")).toBe(true);
    expect(renderForMap(makeUserMessage("Never do X.")).startsWith("[user] ")).toBe(true);
    expect(renderForMap(makeUserMessage("agm message a1 from peer-a:\n  hi", { customType: "agent_mesh" })).startsWith("[Extension message: agent_mesh] ")).toBe(true);
  });
});

describe("the agent's own replies", () => {
 const id = "92a0dec0aff638d7";
 it("matches a result only to the preceding reply with that id", () => {
  const call = makeToolCallMessage("c", "agent_mesh", { action: "reply", reply_to: id });
  expect(meshReplies([
   makeToolResultMessage("c", "agent_mesh", "unpaired"),
   call, call, makeToolResultMessage("c", "agent_mesh", "queued"),
   call, makeToolResultMessage("c", "agent_mesh", "failed", true),
   call,
  ])).toEqual([
   { replyTo: id, ok: false, m: 1 }, { replyTo: id, ok: true, m: 2 },
   { replyTo: id, ok: false, m: 4 }, { replyTo: id, ok: false, m: 6 },
  ]);
 });

 it("does not mistake a draft, a quoted shell command or a script with no receipt for a reply", () => {
  const replies = meshReplies([
   makeToolCallMessage("draft", "codemode", { code: 'const draft = {reply_to: "' + id + '"};' }), makeToolResultMessage("draft", "codemode", "queued"),
   makeToolCallMessage("echo", "bash", { command: "echo agm reply lead " + id }), makeToolResultMessage("echo", "bash", "queued"),
   makeToolCallMessage("no", "codemode", { code: 'await tools.agent_mesh({action:"reply",reply_to:"' + id + '"})' }), makeToolResultMessage("no", "codemode", "not queued"),
  ]);
  expect(replies.filter(r => r.ok)).toEqual([]);
 });

 it("uses recorded nested calls rather than unexecuted code or another reply's receipt", () => {
  const sent = "0123456789abcdef";
  const result = makeToolResultMessage("script", "codemode", "queued");
  const replies = meshReplies([
   makeToolCallMessage("script", "codemode", { code: 'if (false) await tools.agent_mesh({action:"reply",reply_to:"' + id + '"})' }),
   { ...result, nestedCalls: { complete: true, calls: [
    { id: "script/1", name: "agent_mesh", arguments: { action: "reply", reply_to: sent }, status: "ok" },
   ] } },
  ]);
  expect(replies.filter(r => r.ok)).toEqual([{ replyTo: sent, ok: true, m: 0 }]);
 });

 it("collects a reply in each of the three forms, ok only with a result that is not an error", () => {
  const out = meshReplies([
   makeToolCallMessage("t1", "agent_mesh", { action: "reply", to: "sc-techlead", reply_to: id, body: "done" }), makeToolResultMessage("t1", "agent_mesh", "queued", false),
   makeToolCallMessage("t2", "codemode", { code: 'await tools.agent_mesh({ action: "reply", to: "sc-reviewer", reply_to: "' + id + '", body: "ok" });' }), makeToolResultMessage("t2", "codemode", "queued", false),
   makeToolCallMessage("t3", "bash", { command: "agm reply sc-techlead " + id }), makeToolResultMessage("t3", "bash", "queued"),
   makeToolCallMessage("t4", "codemode", { code: 'await tools.agent_mesh({ action: "reply", reply_to: "' + id + '" });' }), makeToolResultMessage("t4", "codemode", "failed", true),
   makeToolCallMessage("t5", "bash", { command: "agm reply sc-techlead " + id }),
   makeToolCallMessage("t6", "agent_mesh", { action: "send", to: "sc-techlead", body: "note" }), makeToolResultMessage("t6", "agent_mesh", "queued", false),
   makeToolCallMessage("t7", "bash", { command: "echo agm message " + id + " from sc-techlead" }), makeToolResultMessage("t7", "bash", id),
   makeToolCallMessage("t8", "bash", { command: "agm send sc-techlead " + id }), makeToolResultMessage("t8", "bash", "queued"),
  ]);
  expect(out).toEqual([
   { replyTo: id, ok: true, m: 0 }, { replyTo: id, ok: true, m: 2 }, { replyTo: id, ok: true, m: 4 },
   { replyTo: id, ok: false, m: 6 }, { replyTo: id, ok: false, m: 8 },
  ]);
 });

 it("sees the reply a script sends through the shell, a reply_to in single quotes, and a failed script stays open", () => {
  expect(meshReplies([
   makeToolCallMessage("t1", "codemode", { code: "text(await tools.bash({ command: \"agm reply sc-techlead " + id + "\" }));" }), makeToolResultMessage("t1", "codemode", "queued", false),
   makeToolCallMessage("t2", "codemode", { code: "await tools.agent_mesh({ action: 'reply', reply_to: '" + id + "' });" }), makeToolResultMessage("t2", "codemode", "queued", false),
   makeToolCallMessage("t3", "codemode", { code: "const r = await tools.bash({ command: \"agm reply sc-techlead " + id + "\" }); if (r.exit_code !== 0) throw new Error(\"not queued\");" }), makeToolResultMessage("t3", "codemode", "Script error: not queued", true),
  ])).toEqual([{ replyTo: id, ok: true, m: 0 }, { replyTo: id, ok: true, m: 2 }, { replyTo: id, ok: false, m: 4 }]);
 });

 it("a peer block keeps the id of its header and a legacy header has none; the literal carries it", () => {
  expect(peerBlocks("agm message " + id + " from sc-techlead:\n  body").map((block) => block.id)).toEqual([id]);
  expect(peerBlocks("agm message 1234 from sc-techlead:\n  body").map((block) => block.id)).toEqual(["1234"]);
  expect(peerBlocks("**agent-mesh message from sc-techlead (abc)**\n  body").map((block) => block.id)).toEqual([null]);
  expect([...scan([makeUserMessage("agm message " + id + " from sc-techlead:\n  Please report.", { customType: "agent_mesh" })]).literals.values()]).toEqual([
   { text: "Please report.", entryId: "e0", role: "constraint", origin: "peer", from: "sc-techlead", messageId: id },
  ]);
 });
});

describe("scanWindow hands a batch to the map as it packed it", () => {
 // Forty codemode groups: a short first line over a long script body, a big result, and a short user fact.
 const groups = (count: number): LlmMessage[] => Array.from({ length: count }, (_, n) => [
  makeToolCallMessage("c" + n, "codemode", { code: "const r = await tools.bash({ command: `echo g" + n + "` });\n" + fill(60) }),
  makeToolResultMessage("c" + n, "codemode", "Script completed\nOutput:\n<console_output>\n" + fill(200)),
  makeUserMessage("fact " + n + ": " + (n === 20 ? "MIDDLE-EVIDENCE-MARKER" : "checked")),
 ]).flat();
 // The map's own input: one numbered line per message.
 const numbered = (batch: { startIndex: number; messages: LlmMessage[] }) => batch.messages.map((message, offset) => "m" + (batch.startIndex + offset) + " " + renderForMap(message)).join("\n");

 it("a batch that fits the map's view is not rewritten or merged, whatever the synthesizer's view of it costs", () => {
  const messages = groups(40);
  const mapView = estimator.text(numbered({ startIndex: 0, messages }));
  const out = scan(messages, { batchMaxTokens: mapView + 128, maxMaps: 1 });
  expect(out.batches.length).toBe(1);
  const batch = out.batches[0]!;
  // 120 messages stay 120: one line each, so every m number still names its message and the middle fact survives.
  expect(batch.messages.length).toBe(messages.length);
  expect(batch.messages.every((message, index) => message === messages[index])).toBe(true);
  expect(numbered(batch)).toContain("MIDDLE-EVIDENCE-MARKER");
  // The text the map and the reducer are given comes from one formatter for all callers.
  expect(mapBatchInput(batch)).toBe(numbered(batch));
  expect(out.mapInputTokens).toBe(estimator.text(numbered(batch)));
 });

 it("two batches keep their messages as they are: nothing is cut to the synthesizer's measure", () => {
  const messages = groups(40);
  const out = scan(messages, { batchMaxTokens: 600, maxMaps: 2 });
  expect(out.batches.length).toBe(2);
  for (const batch of out.batches) {
   expect(batch.messages.length).toBe(batch.endIndex - batch.startIndex);
   expect(batch.messages.every((message, offset) => message === messages[batch.startIndex + offset])).toBe(true);
   expect(batch.tokenEstimate).toBe(estimator.text(numbered(batch)));
   // Numbered from the batch's own start, so an m number is a place in the window, not in the batch.
   expect(mapBatchInput(batch)).toBe(numbered(batch));
  }
  expect(out.mapInputTokens).toBe(out.batches.reduce((sum, batch) => sum + batch.tokenEstimate, 0));
 });

 it("a unit too big for its band is reported at its real size and not cut: the call that cannot hold it is skipped there", () => {
  const scripts = Array.from({ length: 4 }, (_, n) => ({ type: "toolCall" as const, id: "k" + n, name: "codemode", arguments: { code: fill(60) } }));
  const messages: LlmMessage[] = [
   { role: "assistant", content: scripts },
   ...scripts.map((script) => makeToolResultMessage(script.id, "codemode", "Script completed\nOutput:\n<console_output>\n" + fill(200))),
   makeUserMessage("after"),
  ];
  const out = scan(messages, { batchMaxTokens: 100, maxMaps: 4 });
  const big = out.batches[0]!;
  expect(big.messages.length).toBe(5);
  expect(big.messages.every((message, index) => message === messages[index])).toBe(true);
  expect(big.tokenEstimate).toBe(estimator.text(numbered(big)));
  expect(big.tokenEstimate).toBeGreaterThan(100);
 });
});
