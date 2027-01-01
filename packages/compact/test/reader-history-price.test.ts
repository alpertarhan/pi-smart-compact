import { describe, expect, it } from "bun:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import { TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import { sessionUsagePricing } from "../src/app/context-usage.ts";
import { planPreflightWindow, prepareManualPreflightContext, preparePreflightProfile } from "../src/app/preflight.ts";
import { fakeModel } from "./fixtures.ts";

const READER = { ...fakeModel("claude-opus-5-5", 400_000, "anthropic"), api: "anthropic-messages" } as Model<Api>;
const OTHER = { ...fakeModel("claude-opus-5", 400_000, "anthropic"), api: "anthropic-messages" } as Model<Api>;
const SYSTEM_PROMPT = "You are a coding agent. ".repeat(500);
/** System prompt and tool schemas: in every measured prompt, in no stored message. */
const FRAMING = 20_000;
const OUTPUT = 50;

/** A session whose tool output costs the reader one token per `charsPerToken` characters. */
function session(charsPerToken: number) {
  const sm = SessionManager.inMemory();
  let prompt = FRAMING, calls = 0;
  return {
    sm,
    measured: () => prompt,
    /** What the next request measures after a compaction. */
    reset(tokens: number) { prompt = tokens; },
    user(text: string, ratio = charsPerToken) {
      prompt += Math.ceil(text.length / ratio);
      return sm.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
    },
    /** Complete tool calls, each adding `tokens` measured tokens of output. */
    work(count: number, tokens: number, model = READER) {
      for (let i = 0; i < count; i++) {
        const id = "call-" + calls++;
        sm.appendMessage({
          role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "cat part-" + id } }],
          provider: model.provider, api: model.api, model: model.id, stopReason: "toolUse", timestamp: 2,
          usage: { input: 2, cacheRead: prompt - 2, cacheWrite: 0, output: OUTPUT, reasoning: 0, totalTokens: prompt + OUTPUT,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } as AssistantMessage);
        prompt += OUTPUT + tokens;
        sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: "bash", isError: false, timestamp: 3,
          content: [{ type: "text", text: "line of output ".repeat(Math.ceil(tokens * charsPerToken / 15)) }] });
      }
    },
  };
}

function plan(s: ReturnType<typeof session>, model = READER) {
  const tokens = s.measured();
  const ctx = {
    model, sessionManager: s.sm, getSystemPrompt: () => SYSTEM_PROMPT,
    getContextUsage: () => ({ tokens, contextWindow: 400_000, percent: tokens / 4_000 }),
  } as unknown as ExtensionContext;
  const tokenCalibration = new TokenCalibrationStore();
  const shared = prepareManualPreflightContext(ctx, model, tokenCalibration);
  const prepared = preparePreflightProfile({ summaryModel: model, mode: "fast", tokenCalibration, config: DEFAULT_CONFIG });
  return { ctx, shared, window: planPreflightWindow(shared, "fast", prepared, false)! };
}

/** 290k tokens of old work, then two recent requests of 25k each. */
function longSession(charsPerToken: number) {
  const s = session(charsPerToken);
  s.user("Build the importer.");
  s.work(58, 5_000);
  const recent = s.user("Keep the public API unchanged and fix the date parser.");
  s.work(5, 5_000);
  s.user("Now add the regression test.");
  s.work(5, 5_000);
  return { s, recent };
}

describe("message prices learned from the reader's own usage", () => {
  it("keeps recent requests that fit instead of reserving the pricing error as fixed context", () => {
    const { s, recent } = longSession(2.7);
    const { shared, window } = plan(s);
    expect(window.keepFrom).toBeLessThanOrEqual(shared.msgs.findIndex(entry => entry.id === recent));
    expect(window.relaxedSoftBoundaries).toEqual([]);
    expect(Math.abs(window.fixedContextTokens - FRAMING)).toBeLessThan(5_000);
    expect(window.projectedAfterTokens).toBeLessThanOrEqual(window.targetAfterTokens);
  });

  it("does not change the price of summary text", () => {
    const { s } = longSession(2.7);
    const { ctx } = plan(s);
    const calibration = new TokenCalibrationStore();
    const learned = sessionUsagePricing(ctx, READER, calibration).estimate;
    const fresh = sessionUsagePricing({ ...ctx, sessionManager: SessionManager.inMemory() } as ExtensionContext, READER, calibration).estimate;
    const message = { role: "user" as const, content: "x".repeat(10_000) };
    expect(learned.text("x".repeat(10_000))).toBe(fresh.text("x".repeat(10_000)));
    expect(learned.message(message)).toBeGreaterThan(fresh.message(message) * 1.2);
  });

  const factor = (s: ReturnType<typeof session>, model = READER) => {
    const message = { role: "user" as const, content: "x".repeat(100_000) };
    const calibration = new TokenCalibrationStore();
    const fresh = sessionUsagePricing({ model, sessionManager: SessionManager.inMemory() } as unknown as ExtensionContext, model, calibration);
    return sessionUsagePricing(plan(s, model).ctx, model, calibration).estimate.message(message) / fresh.estimate.message(message);
  };

  it("keeps the default price without comparable responses", () => {
    const empty = session(2.7);
    empty.user("Start."); empty.user("Continue."); empty.user("Status?");
    expect(factor(empty)).toBe(1);

    // One response has nothing to compare with.
    const single = session(2.7);
    single.user("x".repeat(200_000));
    single.work(1, 5_000);
    expect(factor(single)).toBe(1);

    // An older record without cache counts cannot be compared.
    const partial = longSession(2.7).s;
    for (const entry of partial.sm.getBranch()) {
      if (entry.type === "message" && entry.message.role === "assistant") delete (entry.message.usage as Partial<AssistantMessage["usage"]>).cacheWrite;
    }
    expect(factor(partial)).toBe(1);

    // Another model produced the history, or the last response.
    expect(factor(longSession(2.7).s, OTHER)).toBe(1);
    const switched = longSession(2.7).s;
    switched.work(1, 5_000, OTHER);
    expect(factor(switched)).toBe(1);

    // Most of the measured prompt was already there at the first response.
    const small = session(2.7);
    small.user("x".repeat(400_000));
    small.work(4, 5_000);
    expect(factor(small)).toBe(1);
  });

  it("never lowers prices and caps how far they rise", () => {
    expect(factor(longSession(6).s)).toBe(1);
    expect(factor(longSession(1).s)).toBeCloseTo(1.5, 2);
  });

  it("starts over after a compaction and ignores a discarded response", () => {
    const { s, recent } = longSession(2.7);
    s.sm.appendCompaction("## Goal\nFix the date parser.", recent, 360_000);
    expect(factor(s)).toBe(1);

    const aborted = longSession(2.7).s;
    const before = factor(aborted);
    aborted.sm.appendMessage({ role: "assistant", content: [], provider: READER.provider, api: READER.api, model: READER.id,
      stopReason: "aborted", timestamp: 4, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as AssistantMessage);
    expect(factor(aborted)).toBeCloseTo(before, 5);
  });

  it("learns from the first request after a compaction although its shortened output is stored later", () => {
    const s = session(2.7);
    s.user("Build the importer.");
    s.work(20, 5_000);
    const outputs = s.sm.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" ? [entry.id] : []);
    s.sm.appendCompaction("Summary", s.sm.getBranch()[0].id, 120_000, {
      keptTrim: { version: 1, action: "trim", references: outputs, archives: [] },
    }, true);
    s.reset(FRAMING + 20 * OUTPUT);
    s.work(1, 5_000);
    for (const id of outputs) s.sm.appendContextEdit(id, { content: "[Archived]" });
    s.work(30, 5_000);
    const plain = factor(longSession(2.7).s);
    expect(plain).toBeGreaterThan(1.2);
    expect(Math.abs(factor(s) - plain)).toBeLessThan(0.05);
  });

  it("leaves room for the system prompt when the learned price would use all of it", () => {
    // The opening message costs half its estimate. The dense output after it sets a price that, applied
    // to both, would exceed the whole measured prompt.
    const s = session(2.5);
    s.user("x".repeat(200_000), 7);
    s.work(58, 5_000);
    const { shared, window } = plan(s);
    const systemTokens = shared.readerEstimator.text(SYSTEM_PROMPT);
    expect(window.fixedContextTokens).toBeGreaterThan(systemTokens * 0.95);
    expect(window.fixedContextTokens).toBeLessThan(FRAMING);
  });
});
