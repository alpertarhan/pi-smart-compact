import { describe, it, expect, beforeEach } from "bun:test";
import {
  MetricsSink,
  BudgetGuard,
  BudgetExceededError,
  createServices,
  createProductionServices,
  getDefaultServices,
  resetDefaultServices,
  setDefaultServices,
} from "../src/infra/services.ts";
import { getMetricsSummary, trackedComplete } from "../src/utils/cache.ts";
import type { AssistantMessage, Model, Api } from "@earendil-works/pi-ai";

beforeEach(() => {
  resetDefaultServices();
});

describe("MetricsSink", () => {
  const sample = (
    over: Partial<{
      in: number;
      out: number;
      cache: number;
      cw: number;
      lat: number;
    }> = {},
  ) => ({
    phase: "batch" as const,
    model: "x",
    provider: "openai",
    inputTokens: over.in ?? 100,
    outputTokens: over.out ?? 50,
    cacheHitTokens: over.cache ?? 0,
    cacheWriteTokens: over.cw ?? 0,
    latencyMs: over.lat ?? 200,
    success: true,
  });

  it("computes a summary that adds inputs/outputs and averages latency", () => {
    const sink = new MetricsSink();
    sink.record(sample({ in: 100, out: 50, lat: 100 }));
    sink.record(sample({ in: 200, out: 80, lat: 300 }));
    const s = sink.summary();
    expect(s.totalCalls).toBe(2);
    expect(s.totalInput).toBe(300);
    expect(s.totalOutput).toBe(130);
    expect(s.avgLatency).toBe(200);
  });

  it("returns a zero summary for an empty sink so divide-by-zero never happens", () => {
    const sink = new MetricsSink();
    const s = sink.summary();
    expect(s.totalCalls).toBe(0);
    expect(s.avgLatency).toBe(0);
    expect(s.cacheHitRate).toBe(0);
  });

  it("trims the buffer once it crosses the cap so we don't grow unbounded", () => {
    const sink = new MetricsSink(10);
    for (let i = 0; i < 25; i++) sink.record(sample({ in: i }));
    // Cap is 10; once exceeded we trim to ~half. Exact figure is the
    // implementation detail we deliberately don't lock down — we only assert
    // the bound.
    expect(sink.snapshot().length).toBeLessThanOrEqual(10);
  });
});

describe("BudgetGuard", () => {
  it("reserves calls atomically and rejects the first call over budget", () => {
    const guard = new BudgetGuard(2);
    expect(guard.remainingCalls()).toBe(2);
    guard.reserveCall();
    expect(guard.remainingCalls()).toBe(1);
    guard.reserveCall();
    expect(() => guard.reserveCall()).toThrow(BudgetExceededError);
    expect(guard.reason()).toBe("calls");
    expect(guard.callCount()).toBe(2);
  });

  it("rejects calls after the latency deadline with a fake clock", () => {
    let now = 100;
    const guard = new BudgetGuard(0, 5000, { now: () => now });
    now = 5100;
    expect(() => guard.reserveCall()).toThrow("latency budget exhausted");
    expect(guard.reason()).toBe("latency");
  });

  it("reserves output before concurrent calls and reconciles actual usage", () => {
    const guard = new BudgetGuard(0, 0, { now: () => 0 }, 1_000, 100);
    const first = guard.reserveCall(10, 60);
    expect(guard.remainingOutputTokens()).toBe(40);
    expect(() => guard.reserveCall(10, 50)).toThrow("tokens budget exhausted");
    guard.reconcileOutput(first, 20);
    expect(guard.outputTokenCount()).toBe(20);
    expect(guard.remainingOutputTokens()).toBe(80);
    const second = guard.reserveCall(10, 50);
    guard.commitFailedOutput(second);
    expect(guard.outputTokenCount()).toBe(70);
  });

  it("reserves aggregate prompt tokens and reconciles estimates with provider usage", () => {
    const guard = new BudgetGuard(0, 0, { now: () => 0 }, 100, 50);
    guard.reserveCall(70);
    expect(guard.inputTokenCount()).toBe(70);
    expect(guard.remainingInputTokens()).toBe(30);
    expect(() => guard.reserveCall(40)).toThrow("tokens budget exhausted");
    guard.reconcileInput(70, 20);
    guard.reserveCall(40);
    expect(guard.inputTokenCount()).toBe(60);
    expect(guard.remainingInputTokens()).toBe(40);
    guard.recordOutput(50);
    expect(guard.outputTokenCount()).toBe(50);
    expect(() => guard.reserveCall(1)).toThrow("tokens budget exhausted");
  });
});

describe("run-scoped services", () => {
  it("shares only bounded token calibration between production runs", () => {
    const a = createProductionServices();
    const b = createProductionServices();
    const isolated = createServices();
    expect(a.tokenCalibration).toBe(b.tokenCalibration);
    expect(a.metrics).not.toBe(b.metrics);
    expect(a.budget).not.toBe(b.budget);
    expect(isolated.tokenCalibration).not.toBe(a.tokenCalibration);
  });

  it("leaves the Codex watchdog on automatic unless a run sets it", () => {
    expect(createServices().codexWatchdogMs).toBe(0);
    expect(createServices({ codexWatchdogMs: 5_000 }).codexWatchdogMs).toBe(5_000);
  });

  it("trackedComplete records metrics and calibration only on the supplied services", async () => {
    const model = {
      id: "m",
      provider: "openai",
      contextWindow: 128000,
    } as Model<Api>;
    const mk = (input: number) =>
      createServices({
        llm: {
          complete: async () =>
            ({
              content: [{ type: "text" as const, text: "ok" }],
              usage: { input, output: 5, cacheRead: 0 },
            }) as any,
        },
      });
    const a = mk(10);
    const b = mk(20);

    await trackedComplete(
      "batch",
      model,
      { systemPrompt: "x", messages: [] } as any,
      { apiKey: "k" } as any,
      a,
    );
    await trackedComplete(
      "batch",
      model,
      { systemPrompt: "x", messages: [] } as any,
      { apiKey: "k" } as any,
      b,
    );

    expect(getMetricsSummary(a).totalInput).toBe(10);
    expect(getMetricsSummary(b).totalInput).toBe(20);
    // The default container must stay untouched — explicit bags only.
    expect(getMetricsSummary(getDefaultServices()).totalCalls).toBe(0);
  });

  it.each([
    ["missing", undefined],
    ["zero-filled", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }],
    ["cached", { input: 0, output: 10, cacheRead: 6030, cacheWrite: 0, totalTokens: 6040 }],
  ] as const)("accounts for a nonempty response with %s usage before admitting another call", async (kind, usage) => {
    const services = createServices({
      llm: { complete: async () => ({
        content: [{ type: "text", text: "generated ".repeat(100) }], usage,
      }) as AssistantMessage },
    });
    services.budget.setLimits(0, 10_000);
    const call = () => trackedComplete("batch", { id: "m", provider: "openai", contextWindow: 128_000 } as Model<Api>,
      { messages: [{ role: "user", content: "input ".repeat(4000), timestamp: 1 }] }, { maxTokens: 500 }, services);
    await call();
    const [metric] = services.metrics.snapshot();
    expect(metric.usageEstimated).toBe(kind !== "cached");
    expect(services.budget.inputTokenCount()).toBe(metric.inputTokens + metric.cacheHitTokens);
    expect(services.budget.inputTokenCount()).toBeGreaterThan(5000);
    expect(services.budget.outputTokenCount()).toBeGreaterThan(0);
    if (kind === "cached") expect(metric).toMatchObject({ inputTokens: 0, cacheHitTokens: 6030, outputTokens: 10 });
    await expect(call()).rejects.toThrow(BudgetExceededError);
  });

  it("conservatively estimates missing provider usage for metrics and budgets", async () => {
    const model = {
      id: "m",
      provider: "openai",
      contextWindow: 128000,
    } as Model<Api>;
    const services = createServices({
      llm: {
        complete: async () =>
          ({
            content: [
              { type: "text" as const, text: "generated ".repeat(200) },
            ],
          }) as any,
      },
    });
    await trackedComplete(
      "batch",
      model,
      {
        systemPrompt: "system ".repeat(50),
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "input ".repeat(100) }],
          },
        ],
      } as any,
      { apiKey: "k", maxTokens: 500 } as any,
      services,
    );
    const metric = services.metrics.snapshot()[0];
    expect(metric.usageEstimated).toBe(true);
    expect(metric.inputTokens).toBeGreaterThan(0);
    expect(metric.outputTokens).toBeGreaterThan(0);
    expect(services.budget.inputTokenCount()).toBe(metric.inputTokens);
    expect(services.budget.outputTokenCount()).toBe(metric.outputTokens);
  });
});

describe("default container", () => {
  it("isolates state between resetDefaultServices calls", () => {
    getDefaultServices().metrics.record({
      phase: "batch",
      model: "m",
      provider: "p",
      inputTokens: 10,
      outputTokens: 5,
      cacheHitTokens: 0,
      cacheWriteTokens: 0,
      latencyMs: 50,
      success: true,
    });
    expect(getDefaultServices().metrics.snapshot().length).toBe(1);
    resetDefaultServices();
    expect(getDefaultServices().metrics.snapshot().length).toBe(0);
  });

  it("setDefaultServices swaps the whole bag for tests", () => {
    const custom = createServices({ metrics: new MetricsSink(2) });
    setDefaultServices(custom);
    expect(getDefaultServices()).toBe(custom);
  });
});
