import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { buildSessionContext, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, PROFILES } from "../../shared/src/constants.ts";
import type { CompactConfig } from "../../shared/src/types.ts";
import { describeReadiness } from "../src/app/effective-state.ts";
import { createModelFeasibilityResolver } from "../src/app/model-feasibility.ts";
import { prepareManualPreflightContext } from "../src/app/preflight.ts";
import { TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import { deriveProjectId } from "../../shared/src/utils/fingerprint.ts";
import { emptyBlock } from "../src/engine/block.ts";
import { renderHandoff, withoutResearchNotice } from "../src/engine/render.ts";
import { scopedCompactionStateFile } from "../../shared/src/infra/paths.ts";

const previousHome = process.env.HOME;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-model-plan-"));
  process.env.HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function model(id: string, contextWindow: number): Model<Api> {
  return {
    id, name: id, provider: "capacity-fixture", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9", reasoning: false, input: ["text"],
    contextWindow, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function fixture(turns = 64) {
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, path.join(home, "sessions"));
  const reader = model("reader", 250_000);
  const small = model("small", 32_768);
  const tiny = model("tiny", 1_024);
  const models = [reader, small, tiny];
  let sequence = 0;
  function appendTurns(count: number, repetitions = 80) {
    for (let index = 0; index < count; index++) {
      const text = (`Observation ${sequence++}: measured request and state changes; preserve the recorded evidence.\n`).repeat(repetitions);
      manager.appendMessage({ role: "user", content: text, timestamp: sequence });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "Recorded the observation." }],
        api: reader.api, provider: reader.provider, model: reader.id, stopReason: "stop", timestamp: sequence,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
      });
    }
  }
  appendTurns(turns, turns < 10 ? 4 : 80);
  let authCalls = 0;
  // Only metadata and session reads are reachable; auth resolution is forbidden.
  const ctx = {
    cwd, model: reader, sessionManager: manager,
    getContextUsage: () => ({ tokens: Math.ceil(JSON.stringify(buildSessionContext(manager.getBranch()).messages).length / 4) + 1024, contextWindow: reader.contextWindow }),
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find(item => item.provider === provider && item.id === id),
      getApiKeyAndHeaders: async () => { authCalls++; throw new Error("Model selection must not resolve or refresh auth"); },
    },
  } as unknown as ExtensionContext;
  const profile = { ...PROFILES.balanced, keepRecentTokens: 1000, summaryBudgetTokens: 1024, batchMaxTokens: 4000, singlePassMaxTokens: 1000 };
  const config: CompactConfig = {
    ...DEFAULT_CONFIG, mode: "balanced",
    summaryModel: null, segmentationModel: null,
    profiles: { ...DEFAULT_CONFIG.profiles, balanced: profile, aggressive: { ...profile, batchMaxTokens: 500_000, singlePassMaxTokens: 500_000 } },
  };
  return { ctx, cwd, manager, reader, small, tiny, config, appendTurns, authCalls: () => authCalls };
}

describe("planned-request model eligibility", () => {
  it("uses the same reader percentage as execution at the auto mode boundary", () => {
    const { ctx, reader } = fixture(0);
    const calibration = new TokenCalibrationStore();
    for (const percent of [84.99, 85, null]) {
      ctx.getContextUsage = () => ({ percent, tokens: 200_000, contextWindow: 250_000 });
      expect(prepareManualPreflightContext(ctx, reader, calibration).contextPercent).toBe(percent ?? 80);
    }
  });

  it.each([0, 1, 8])("offers models without a phantom request when %i turns fit in the retained tail", async turns => {
    const f = fixture(turns);
    const eligible = await createModelFeasibilityResolver(f.ctx, f.config);
    for (const stage of ["summary", "segmentation"] as const) {
      expect(eligible(f.small, stage)).toMatchObject({ selectable: true, requests: 0 });
    }
  });

  it("checks the block engine's map batches on the segmentation model and one reducer request on the summary model", async () => {
    const f = fixture();
    const eligible = await createModelFeasibilityResolver(f.ctx, f.config);
    const maps = eligible(f.small, "segmentation");
    expect(maps.selectable).toBe(true);
    expect(maps.requests).toBeGreaterThan(1);
    const reducer = eligible(f.small, "summary");
    expect(reducer.selectable).toBe(true);
    expect(reducer.requests).toBe(1);
    expect(reducer.largestRequestTokens).toBeGreaterThan(0);
    // A window that cannot hold a request is refused, naming which one.
    // Valid for the SDK headroom, but smaller than either request.
    const narrow = { provider: "openai", id: "narrow", contextWindow: 8_000 } as Model<Api>;
    expect(eligible(narrow, "summary")).toMatchObject({ selectable: false, reason: expect.stringMatching(/^Reducer: /) });
    expect(eligible(narrow, "segmentation")).toMatchObject({ selectable: false, reason: expect.stringMatching(/^Map batch 1\//) });

  });

  it("prices automatic block maps under the four-call cap without restricting manual plans", async () => {
    const f = fixture();
    const plan = (autoTrigger: boolean, maxLlmCalls = 0) =>
      createModelFeasibilityResolver(f.ctx, { ...f.config, autoTrigger, maxLlmCalls });
    const manual = await plan(false);
    const automatic = await plan(true);
    const capped = await plan(false, 4);
    const maps = automatic(f.small, "segmentation");
    const full = manual(f.small, "segmentation");
    expect(full.requests).toBeGreaterThan(3);
    expect(maps).toEqual(capped(f.small, "segmentation"));
    expect(maps.largestRequestTokens).toBeGreaterThan(full.largestRequestTokens!);
    const narrow = model("inherited", 16_000);
    expect(manual(narrow, "summary").selectable).toBe(true);
    expect(automatic(narrow, "summary")).toMatchObject({ selectable: false, reason: expect.stringMatching(/^Map batch /) });
  });

  it.each([null, "capacity-fixture/small"])("keeps a viable manual run available when only automatic maps overflow (%s)", async segmentationModel => {
    const f = fixture();
    f.small.contextWindow = 16_000;
    f.ctx.getContextUsage = () => ({ tokens: 205_000, contextWindow: 250_000, percent: 82 });
    const config = { ...f.config, autoTrigger: true, summaryModel: "capacity-fixture/small", segmentationModel };
    const eligibility = await createModelFeasibilityResolver(f.ctx, config);
    expect(eligibility(f.small, "segmentation").selectable).toBe(false);
    if (!segmentationModel) expect(eligibility(f.small, "summary").selectable).toBe(false);
    const status = await describeReadiness(f.ctx, config, undefined, eligibility);
    expect(status.canCompact).toBe(true);
    expect(status.warnings.join(" ")).toMatch(/automatic compaction.*Map batch/i);
    expect(f.authCalls()).toBe(0);
  });

  it("does not report a capacity failure for automatic maps the retained window never sends", async () => {
    const f = fixture();
    f.reader.contextWindow = 1_000_000;
    f.small.contextWindow = 16_000;
    const config = { ...f.config, autoTrigger: true, minContextPercent: 5, summaryModel: "capacity-fixture/small" };
    const eligibility = await createModelFeasibilityResolver(f.ctx, config);
    const status = await describeReadiness(f.ctx, config, undefined, eligibility);
    expect(status.canCompact).toBe(true);
    expect(status.warnings.join(" ")).not.toContain("Map batch");
  });

  it("previews a direct reducer only when both stages use the same model and the window fits", async () => {
    const f = fixture();
    const profile = { ...f.config.profiles.balanced, batchMaxTokens: 24_000, singlePassMaxTokens: 40_000 };
    const config = { ...f.config, profiles: { ...f.config.profiles, balanced: profile } };
    const eligible = await createModelFeasibilityResolver(f.ctx, config);
    expect(eligible(f.small, "segmentation")).toMatchObject({ selectable: true, requests: 2 });
    expect(eligible(f.reader, "segmentation")).toMatchObject({ selectable: true, requests: 0 });
    expect(eligible(f.reader, "summary").largestRequestTokens).toBeGreaterThan(profile.batchMaxTokens);
    const split = await createModelFeasibilityResolver(f.ctx, { ...config, segmentationModel: "capacity-fixture/small" });
    expect(split(f.reader, "summary").largestRequestTokens).toBeLessThan(profile.batchMaxTokens);
    const reducerOnly = model("reducer-only", 16_000);
    expect(split(reducerOnly, "summary")).toMatchObject({ selectable: true, requests: 1 });
    expect(eligible(reducerOnly, "summary")).toMatchObject({ selectable: false, reason: expect.stringMatching(/^Map batch /) });
    const smaller = await createModelFeasibilityResolver(f.ctx, {
      ...config, profiles: { ...config.profiles, balanced: { ...profile, batchMaxTokens: 20_000 } },
    });
    expect(smaller(f.reader, "segmentation")).toMatchObject({ selectable: true, requests: 2 });
    const limited = await createModelFeasibilityResolver(f.ctx, { ...config, maxLlmInputTokens: 20_000 });
    expect(limited(f.reader, "segmentation")).toMatchObject({ selectable: true, requests: 2 });
    expect(f.authCalls()).toBe(0);
  });

  it("accepts a chunk-capable model smaller than the chat, but rejects requests that exceed its window", async () => {
    const f = fixture();
    expect(f.ctx.getContextUsage()!.tokens!).toBeGreaterThan(f.small.contextWindow);
    const eligible = await createModelFeasibilityResolver(f.ctx, f.config);
    expect(eligible(f.small, "summary").selectable).toBe(true);
    expect(eligible(f.small, "segmentation").requests).toBeGreaterThan(1);
    expect(eligible(f.small, "summary").requests).toBe(1);
    expect(eligible(f.small, "summary").largestRequestTokens).toBeGreaterThan(0);
    expect(eligible(f.small, "summary").largestRequestTokens).toBeLessThan(f.small.contextWindow);
    expect(eligible(f.tiny, "summary").selectable).toBe(false);
    // A model that cannot take any request has no plan to count.
    expect(eligible(f.tiny, "summary").requests).toBeUndefined();
    expect(eligible(model("unknown-window", 0), "summary").selectable).toBe(false);
    expect(f.authCalls()).toBe(0);
  });

  it("changes eligibility with the selected mode without confusing a batch plan with a single-pass plan", async () => {
    const f = fixture();
    const eligible = await createModelFeasibilityResolver(f.ctx, f.config);
    expect(eligible(f.small, "summary", "balanced").selectable).toBe(true);
    expect(eligible(f.small, "summary", "fast").selectable).toBe(false);
    expect(eligible(f.small, "summary", "balanced").selectable).toBe(true);
    expect(f.authCalls()).toBe(0);
  });

  it("plans a reasoning model's batches with the same thinking headroom runtime sends", async () => {
    const f = fixture();
    const eligible = await createModelFeasibilityResolver(f.ctx, f.config);
    const plain = { ...model("mid", 20_000), maxTokens: 64_000 };
    expect(eligible({ ...plain, contextWindow: 16_000 }, "segmentation")).toMatchObject({
      selectable: false, reason: expect.stringMatching(/^Map batch /),
    });
    expect(eligible(plain, "segmentation").selectable).toBe(true);
    expect(eligible({ ...plain, reasoning: true }, "segmentation")).toMatchObject({ selectable: false, reason: expect.stringContaining("Map batch 1/") });
  });

  it("rechecks a grown branch when a fresh snapshot is requested", async () => {
    const f = fixture(4);
    const before = await createModelFeasibilityResolver(f.ctx, f.config, "fast");
    expect(before(f.small, "summary").selectable).toBe(true);
    f.appendTurns(64);
    const after = await createModelFeasibilityResolver(f.ctx, f.config, "fast");
    expect(after(f.small, "summary").selectable).toBe(false);
    expect(f.authCalls()).toBe(0);
  });

  it("includes known focus text in the single-pass request", async () => {
    const f = fixture(12);
    const ordinary = await createModelFeasibilityResolver(f.ctx, f.config, "fast");
    const focused = await createModelFeasibilityResolver(f.ctx, f.config, "fast", { focus: "Preserve this detailed focus. ".repeat(8000) });
    expect(ordinary(f.small, "summary").selectable).toBe(true);
    expect(focused(f.small, "summary").selectable).toBe(false);
    expect(f.authCalls()).toBe(0);
  });

  it("checks a single batch's reducer request with the window itself as its notes, not a placeholder", async () => {
   const f = fixture();
  // Two calls left: the reducer and nothing else, so the window is one batch and the reducer reads it directly.
  const eligible = await createModelFeasibilityResolver(f.ctx, { ...f.config, maxLlmCalls: 2 });
  expect(eligible(f.small, "segmentation")).toMatchObject({ selectable: true, requests: 0 });
  const reducer = eligible(model("narrow", 24_000), "summary");
  expect(reducer.selectable).toBe(false);
  expect(reducer.reason).toMatch(/^Reducer: capacity-fixture\/narrow: estimated request needs/);
  expect(eligible(f.reader, "summary")).toMatchObject({ selectable: true, requests: 1 });
  expect(f.authCalls()).toBe(0);
  });

  it("prices neither the projected interruption nor its previous prose in the next reducer request", async () => {
    const summary = renderHandoff(emptyBlock(), {
      budgetTokens: 3000, pinned: new Set(), knownPaths: new Set(), knownCommands: new Set(), anchors: [], backup: null,
      files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [], unreduced: null,
      interruptedResearch: { topic: "Inspect parser", refs: ["read src/parser.ts [abcd]"] },
    }).summary;
    const price = async (text: string) => {
      const f = fixture(1);
      // A skipped block sends the summary both as projected history and as previous prose.
      f.manager.appendCompaction(text, f.manager.getLeafId()!, 60_000, { engine: "block/1", block: null } as never);
      f.appendTurns(12);
      const eligible = await createModelFeasibilityResolver(f.ctx, f.config, "fast");
      return eligible(f.reader, "summary").largestRequestTokens;
    };
    const expected = await price(withoutResearchNotice(summary));
    expect(expected).toBeGreaterThan(0);
    expect(await price(summary)).toBe(expected);
  });

  it("prices the base block as the engine adopts it: evidence that left the branch is not in the request", async () => {
    const reducerTokens = async (ev: string[]) => {
      const f = fixture(12);
      const keep = f.manager.getLeafId()!;
      const entry = { id: "c1", kind: "constraint", text: "Keep the release checklist", status: "open", origin: "user", ev, gen: 1, born: 1 };
      const block = { ...emptyBlock(), gen: 1, seq: 2, entries: [entry] };
      f.manager.appendCompaction("Generation one handoff.", keep, 60_000, { engine: "block/1", method: "eesv", topics: [], block } as never);
      f.appendTurns(12);
      const eligible = await createModelFeasibilityResolver(f.ctx, f.config, "fast");
      return eligible(f.small, "summary").largestRequestTokens;
    };
    const gone = Array.from({ length: 400 }, (_, index) => "gone" + String(index).padStart(4, "0"));
    const reference = await reducerTokens([]);
    expect(reference).toBeGreaterThan(0);
    expect(await reducerTokens(gone)).toBe(reference);
  });
});
