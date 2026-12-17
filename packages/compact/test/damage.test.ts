/**
 * Damage detection covers the post-compaction "did we lose something
 * important" question. The audit (kimi #17) flagged that this critical
 * module had zero direct test coverage; if the heuristics regress, we'd
 * only notice when a user complains.
 *
 * What we exercise:
 *
 *   - Re-read signal: agent reads a file that was already summarized.
 *   - User-complaint signal: user message matches a complaint pattern.
 *   - Re-question signal: user mentions a topic from the compacted section.
 *   - Damage score scales with signal severity (high=25, medium=10, low=0).
 *   - Clean post-compaction history → score 0, "No regression signals".
 *   - Non-matching reads → no false positive.
 */

import { describe, it, expect } from "bun:test";
import type { NestedToolCallRecord } from "@earendil-works/pi-ai";
import { detectDamage } from "../src/utils/damage.ts";
import { makeToolCallMessage, makeToolResultMessage } from "./fixtures.ts";
import type { LlmMessage, SmartCompactDetails } from "../../shared/src/types.ts";

function userMsg(text: string): LlmMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantToolCall(name: string, args: Record<string, unknown>): LlmMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc-" + Math.random().toString(36).slice(2), name, arguments: args }],
    timestamp: Date.now(),
  };
}

function assistantText(text: string): LlmMessage {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function makeDetails(over: Partial<SmartCompactDetails> = {}): SmartCompactDetails {
  return {
    runId: "run-damage-test",
    method: "eesv",
    chunkCount: 3,
    topics: ["Refactor authentication module"],
    readFiles: ["src/old-config.ts"],
    modifiedFiles: ["src/auth.ts"],
    totalMessages: 50,
    totalTokensSummarized: 12000,
    llmCalls: 5,
    profile: "balanced",
    backupPath: null,
    tokensSaved: 8000,
    model: "openai/gpt-5",
    tokensBefore: 20000,
    ...over,
  };
}

describe("codemode re-reads", () => {
  const call = makeToolCallMessage("c", "functions.codemode", { code: 'await tools.read({path:"src/old-config.ts"})' });
  const read = (id: string, offset = 1) => ({ id, name: "read", arguments: { path: "src/auth.ts", offset }, status: "ok" as const });
  const result = (calls: NestedToolCallRecord[]): LlmMessage => ({
    ...makeToolResultMessage("c", "codemode", "read src/old-config.ts", true),
    nestedCalls: { complete: false, calls },
  });

  it("counts successful children even when the script failed, sharing page identity with direct reads", () => {
    const pages = [call, result([read("c/1"), read("c/2", 51)])];
    expect(detectDamage(pages, makeDetails())).toMatchObject({ damageScore: 0, reReadFiles: ["src/auth.ts"] });
    const direct = assistantToolCall("read", { path: "src/auth.ts", offset: 51 });
    expect(detectDamage([...pages, direct], makeDetails()).damageScore).toBe(10);
    expect(detectDamage([call, result([read("c/1"), read("c/2")])], makeDetails()).damageScore).toBe(10);
  });

  it("counts separate script calls that reuse a parent and child id", () => {
    const messages = [call, result([read("c/1")]), call, result([read("c/1")])];
    expect(detectDamage(messages, makeDetails()).damageScore).toBe(10);
  });

  it("ignores duplicate children and duplicate results for the same parent", () => {
    const messages = [call, result([read("c/1"), read("c/1")]), result([read("c/2")])];
    expect(detectDamage(messages, makeDetails())).toMatchObject({ damageScore: 0, reReadFiles: ["src/auth.ts"] });
  });

  it("requires a preceding matching script and a successful read with its own id and path", () => {
    const linked = result([read("c/1")]);
    const other = makeToolCallMessage("c", "bash", { command: "true" });
    const messages = [
      linked, call, { ...linked, toolName: "bash" }, other, linked,
      call, result([
        read("other/1"), read("c/"), { ...read("c/2"), status: "error" },
        { ...read("c/3"), name: "write" }, { ...read("c/4"), arguments: undefined },
      ]),
    ];
    expect(detectDamage(messages, makeDetails()).reReadFiles).toEqual([]);
  });
});

describe("detectDamage", () => {
  it("reports zero score for a clean post-compaction history", () => {
    const messages: LlmMessage[] = [
      userMsg("Let's continue working on the new feature."),
      assistantText("Sure, what should we tackle next?"),
    ];
    const report = detectDamage(messages, makeDetails());
    expect(report.damageScore).toBe(0);
    expect(report.signals).toHaveLength(0);
    expect(report.summary).toContain("No regression signals");
  });

  it("records one re-read for remediation without treating normal continuation as damage", () => {
    const report = detectDamage([
      assistantToolCall("read", { path: "src/auth.ts" }),
    ], makeDetails());
    expect(report.signals.filter(s => s.type === "re-read")).toHaveLength(0);
    expect(report.reReadFiles).toEqual(["src/auth.ts"]);
    expect(report.damageScore).toBe(0);
  });

  it("flags repeated reads of the same compacted file", () => {
    const report = detectDamage([
      assistantToolCall("read", { path: "src/auth.ts" }),
      assistantToolCall("read", { path: "src/auth.ts" }),
    ], makeDetails());
    expect(report.signals.filter(s => s.type === "re-read")).toHaveLength(1);
    expect(report.damageScore).toBe(10);
    expect(report.summary).toContain("1 re-read");
  });

  it("keeps a single hint without scoring different read pages", () => {
    const pages = [{ offset: 1, limit: 50 }, { offset: 51, limit: 50 }, { offset: 51, limit: 20 }]
      .map(page => assistantToolCall("read", { path: "src/auth.ts", ...page }));
    expect(detectDamage(pages, makeDetails())).toMatchObject({ damageScore: 0, reReadFiles: ["src/auth.ts"] });
    expect(detectDamage([...pages, pages[0]], makeDetails()).damageScore).toBe(10);
  });

  it("flags a re-read when the agent reads a previously read file too", () => {
    const messages: LlmMessage[] = [
      assistantToolCall("read", { path: "src/old-config.ts" }),
      assistantToolCall("read", { path: "src/old-config.ts" }),
    ];
    const report = detectDamage(messages, makeDetails());
    expect(report.signals.some(s => s.type === "re-read")).toBe(true);
  });

  it("does not mistake a path + text mutation for a re-read", () => {
    const messages: LlmMessage[] = [
      assistantToolCall("write_file", { path: "src/auth.ts", text: "replacement" }),
    ];
    const report = detectDamage(messages, makeDetails());
    expect(report.signals.filter(s => s.type === "re-read")).toHaveLength(0);
  });

  it("does not flag a re-read for a file that was never in the compacted section", () => {
    const messages: LlmMessage[] = [
      assistantToolCall("read", { path: "src/brand-new-file.ts" }),
    ];
    const report = detectDamage(messages, makeDetails());
    expect(report.signals.filter(s => s.type === "re-read")).toHaveLength(0);
    expect(report.damageScore).toBe(0);
    expect(report.reReadFiles).toEqual([]);
  });

  it("detects a user complaint as a high-severity signal", () => {
    // Complaint patterns include phrases like "you forgot", "you missed",
    // "where is", "did we lose". The high severity (25 pts) is what makes
    // this the dominant signal in the report.
    const messages: LlmMessage[] = [
      userMsg("Hey, you forgot what we discussed about the auth flow earlier."),
    ];
    const report = detectDamage(messages, makeDetails());
    const complaints = report.signals.filter(s => s.type === "user-complaint");
    expect(complaints.length).toBeGreaterThan(0);
    expect(complaints[0].severity).toBe("high");
    expect(report.damageScore).toBeGreaterThanOrEqual(25);
  });

  it("detects a re-question when the user mentions a compacted topic", () => {
    // Salient-keyword match: "Refactor" (capitalized → salient token) from the
    // compacted topic appears in the user's re-question.
    const messages: LlmMessage[] = [
      userMsg("Can you remind me what we decided about the refactor authentication?"),
    ];
    const report = detectDamage(messages, makeDetails());
    const reQs = report.signals.filter(s => s.type === "re-question");
    expect(reQs.length).toBeGreaterThan(0);
    expect(reQs[0].severity).toBe("low");
    expect(report.damageScore).toBe(0);
  });

  it("caps the damage score at 100 even with many signals", () => {
    // Stack enough high-severity signals to push past 100 (5 x 25 = 125).
    const messages: LlmMessage[] = Array.from({ length: 5 }, () =>
      userMsg("you forgot what we discussed earlier"),
    );
    const report = detectDamage(messages, makeDetails());
    expect(report.damageScore).toBeLessThanOrEqual(100);
  });

  it("handles a malformed details object gracefully via empty arrays", () => {
    // detectDamage internally builds Sets from modifiedFiles/readFiles/topics.
    // The type-guards layer should sanitize before this point, but we still
    // want detectDamage itself to behave when handed empty arrays.
    const messages: LlmMessage[] = [
      assistantToolCall("read", { path: "src/anything.ts" }),
      userMsg("question about something"),
    ];
    const report = detectDamage(messages, makeDetails({
      modifiedFiles: [], readFiles: [], topics: [],
    }));
    // No compacted files to match against → no re-read or re-question.
    expect(report.signals.filter(s => s.type === "re-read")).toHaveLength(0);
    expect(report.signals.filter(s => s.type === "re-question")).toHaveLength(0);
  });
});
