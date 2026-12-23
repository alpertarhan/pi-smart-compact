import { describe, it, expect, beforeEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  buildSuccessMetrics,
  recordFailureMetrics,
} from "../src/app/steps/metrics.ts";
import * as metricsReport from "../src/ui/metrics-report.ts";
import { VERSION } from "../../shared/src/constants.ts";

let cache: typeof import("../src/utils/cache.ts");
let services: typeof import("../src/infra/services.ts");
let home: string;

async function loadWithHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-metrics-"));
  process.env.HOME = home;
  cache = await import(
    "../src/utils/cache.ts?home=" + encodeURIComponent(home) + "-" + Date.now()
  );
  services = await import("../src/infra/services.ts");
  return home;
}

describe("metrics reporting", () => {
  beforeEach(async () => {
    home = await loadWithHome();
  });

  it("writes and summarizes profile/provider comparisons", async () => {
    const totals = cache.getMetricsSummary(services.createServices());
    await cache.appendMetricsSnapshot(
      "s1",
      {
        ...totals,
        profile: "balanced",
        provider: "openai",
        model: "openai/gpt",
        method: "single-pass",
        status: "success",
        durationMs: 1000,
        tokensSaved: 5000,
      },
    );
    await cache.appendMetricsSnapshot(
      "s2",
      {
        ...totals,
        profile: "aggressive",
        provider: "anthropic",
        model: "anthropic/claude",
        method: "eesv",
        status: "timeout",
        durationMs: 2000,
        tokensSaved: 9000,
      },
    );
    const report = metricsReport.buildMetricsReport(cache.readMetricsLog());
    expect(report).toContain("Profile comparison");
    expect(report).toContain("balanced: n=1");
    expect(report).toContain("anthropic: n=1");
    expect(report).toContain("Data Confidence:");
    expect(report).not.toContain("Quality");
    expect(report).not.toContain("Canary");
    expect(report).toContain("Stage provider/model comparison");
  });

  it("counts discarded calls but not their proposed savings or reliability", () => {
    const base = { ...cache.getMetricsSummary(services.createServices()), ts: new Date(0).toISOString(),
      sessionId: "s", provider: "local", totalCalls: 2, tokensSaved: 300, durationMs: 10 };
    const report = metricsReport.buildMetricsReport([
      { ...base, status: "success" },
      { ...base, status: "timeout", tokensSaved: 0 },
      { ...base, status: "discarded", runType: "tool", preparationDiscardReason: "ttl" },
    ]);
    expect(report).toContain("LLM calls: 6");
    expect(report).toContain("Tokens saved: 300t");
    expect(report).toContain("local: n=3, avg=10ms, p95=10ms, saved=300t, reliability=50%");
    expect(report).not.toContain("discarded · saved 300t");
    expect(report).not.toContain("## Preparation policy");
  });

  it("lists the last 30 runs across sessions and the phase timings of the latest run", () => {
    const run = (index: number, sessionId: string) => ({
      ts: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), sessionId, status: "success", method: "llm", mode: "balanced",
      provider: "prov" + index, tokensSaved: 1000 + index, durationMs: 4000,
      phaseTimings: [{ phase: "prune", durationMs: 1000 }, { phase: "prepare", durationMs: 3000 }],
    });
    const entries = Array.from({ length: 35 }, (_, index) => run(index, index % 2 ? "a" : "b")) as never[];
    const report = metricsReport.buildMetricsReport(entries);
    expect(report).toContain("## Recent runs (last 30, all sessions)");
    expect(report).toContain("saved 1,034t");
    expect(report).toContain("saved 1,005t");
    expect(report).not.toContain("saved 1,004t");
    expect(report).toContain("## Latest run phase timings");
    expect(report).toContain("- prepare: 3.0s (75%)");
    expect(report).toContain("- prune: 1.0s (25%)");
  });

  it("keeps every run row on one line at eighty columns", () => {
    const entry = {
      ts: new Date(0).toISOString(), sessionId: "a", status: "cancelled", method: "heuristic", mode: "balanced",
      provider: "anthropic", tokensSaved: 33490, durationMs: 4000,
    };
    const report = metricsReport.buildMetricsReport([entry] as never[]);
    const rows = report.split("\n").filter((line) => /^\s*\d+\. \d\d\/\d\d /.test(line));
    expect(rows.length).toBe(1);
    expect(rows[0].length).toBeLessThanOrEqual(76);
    expect(rows[0]).toContain("balanced · heuristic · cancelled · saved 33,490t");
  });

  it("separates failed provider calls from successful deterministic compaction", () => {
    const report = metricsReport.buildMetricsReport([{
      ts: new Date().toISOString(), sessionId: "synthetic", status: "success", method: "heuristic",
      totalCalls: 2, totalInput: 0, totalOutput: 0, totalCacheHit: 0, avgLatency: 5, cacheHitRate: 0,
      providerRoutes: [{ stage: "reduce", provider: "openai", model: "test", calls: 2, successes: 0, avgLatencyMs: 5, inputTokens: 0, outputTokens: 0, failures: { authentication: 2 } }],
    }]);
    expect(report).toContain("success 1");
    expect(report).toContain("2/2 calls failed");
    expect(report).toContain('"authentication":2');
  });

  it("maps tracked call phases to map and reduce routes", () => {
    const svc = services.createServices();
    for (const phase of ["batch", "assemble"] as const) {
      svc.metrics.record({
        phase,
        provider: "openai",
        model: phase,
        inputTokens: 10,
        outputTokens: 1,
        cacheHitTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: 10,
        success: true,
      });
    }
    const rc = {
        runId: "run-stage-routes",
        services: svc,
        flags: { skipCompact: false, autoTriggered: false },
        phaseTimings: [],
        pipelineStart: Date.now(),
        summaryModel: { provider: "openai", id: "assemble" },
        modelLabel: "openai/assemble",
        profile: "balanced",
        mode: "balanced",
        tier: "full",
        contextPercent: 80,
        toolPercent: 50,
        totalTokens: 1_000,
        tokensSaved: 500,
        chunkCount: 1,
        details: {
          method: "eesv",
          plannedAfterTokens: 600,
          plannedSavedTokens: 400,
          plannedYield: 0.4,
          estimatedAfterTokens: 500,
          estimatedSavedTokens: 500,
          estimatedYield: 0.5,
          retainedTailTokens: 300,
          summaryTokens: 200,
          summaryBudgetTokens: 300,
          targetAfterTokens: 600,
          relaxedSoftBoundaries: ["anchor"],
          hardBoundaryAdjusted: true,
        },
      } as any;
    const snapshot = buildSuccessMetrics(rc, "success");
    expect(snapshot.runId).toBe("run-stage-routes");
    expect(snapshot).toMatchObject({
      tokensSaved: 500,
      estimatedSavedTokens: 500,
      estimatedAfterTokens: 500,
      plannedAfterTokens: 600,
      retainedTailTokens: 300,
      relaxedSoftBoundaries: ["anchor"],
      hardBoundaryAdjusted: true,
    });
    expect(snapshot.providerRoutes?.map((route) => [route.stage, route.model])).toEqual([["map", "batch"], ["reduce", "assemble"]]);
    expect(JSON.stringify(snapshot.providerRoutes)).not.toContain("quality");
  });

  it("persists schema-v2 failure taxonomy without error text", async () => {
    const svc = services.createServices();
    await recordFailureMetrics(
      {
        services: svc,
        cancellation: { timedOut: false },
        flags: { autoTriggered: true },
        summaryModel: { provider: "openai", id: "gpt" },
        profile: "balanced",
        mode: "balanced",
        modelLabel: "openai/gpt",
        pipelineStart: Date.now(),
      } as any,
      Object.assign(new Error("secret provider body"), { status: 429 }),
      {
        sessionId: "failed-session",
        contextPercent: 80,
        toolPercent: 50,
        profile: "balanced",
      },
    );
    const entry = cache.readMetricsLog().at(-1);
    expect(entry?.metricsSchemaVersion).toBe(2);
    expect(entry?.failureKind).toBe("rate-limit");
    expect(JSON.stringify(entry)).not.toContain("secret provider body");
  });

  it("persists content-free yield-gate diagnostics without summary text", async () => {
    const svc = services.createServices();
    const error = Object.assign(
      new Error("Final summary estimate misses target"),
      {
        name: "YieldGateError",
        plannedAfterTokens: 500,
        plannedSavedTokens: 500,
        plannedYield: 0.5,
        estimatedAfterTokens: 700,
        estimatedSavedTokens: 300,
        estimatedYield: 0.3,
        retainedTailTokens: 400,
        summaryTokens: 300,
        summaryBudgetTokens: 100,
        targetAfterTokens: 600,
        relaxedSoftBoundaries: ["anchor"],
        hardBoundaryAdjusted: true,
      },
    );
    await recordFailureMetrics(
      {
        services: svc,
        cancellation: { timedOut: false },
        flags: { autoTriggered: false },
        summaryModel: { provider: "openai", id: "gpt" },
        profile: "balanced",
        mode: "balanced",
        modelLabel: "openai/gpt",
        pipelineStart: Date.now(),
      } as any,
      error,
      { sessionId: "yield-failure", totalTokens: 1_000, profile: "balanced" },
    );
    const entry = cache.readMetricsLog().at(-1);
    expect(entry).toMatchObject({
      failureKind: "yield",
      estimatedAfterTokens: 700,
      estimatedSavedTokens: 300,
      targetAfterTokens: 600,
      relaxedSoftBoundaries: ["anchor"],
      hardBoundaryAdjusted: true,
    });
    expect(JSON.stringify(entry)).not.toContain("Final summary estimate");
  });

  it("caps provider cache hit rate when cacheRead exceeds uncached input", () => {
    const svc = services.createServices();
    svc.metrics.record({
      phase: "batch",
      model: "claude",
      provider: "anthropic",
      inputTokens: 21,
      outputTokens: 100,
      cacheHitTokens: 120248,
      cacheWriteTokens: 0,
      latencyMs: 10,
      success: true,
    });
    const summary = cache.getMetricsSummary(svc);
    expect(summary.cacheHitRate).toBeGreaterThan(0.99);
    expect(summary.cacheHitRate).toBeLessThanOrEqual(1);
    expect(
      cache.effectivePromptInputTokens(
        summary.totalInput,
        summary.totalCacheHit,
        summary.totalCacheWrite,
      ),
    ).toBe(120269);
  });

  it("counts cache reads and writes even when uncached input is larger", () => {
    const svc = services.createServices();
    svc.metrics.record({
      phase: "batch",
      model: "claude",
      provider: "anthropic",
      inputTokens: 60_000,
      outputTokens: 100,
      cacheHitTokens: 40_000,
      cacheWriteTokens: 10_000,
      latencyMs: 10,
      success: true,
    });
    const summary = cache.getMetricsSummary(svc);
    expect(summary.totalCacheWrite).toBe(10_000);
    expect(
      cache.effectivePromptInputTokens(
        summary.totalInput,
        summary.totalCacheHit,
        summary.totalCacheWrite,
      ),
    ).toBe(110_000);
    expect(summary.cacheHitRate).toBeCloseTo(40_000 / 110_000);
  });

  it("skips corrupt jsonl rows instead of dropping all metrics", async () => {
    const totals = cache.getMetricsSummary(services.createServices());
    await cache.appendMetricsSnapshot(
      "s1",
      { ...totals, profile: "balanced", provider: "openai", status: "success" },
    );
    const logPath = path.join(
      home,
      ".pi",
      "agent",
      ".cache",
      "compact-metrics.jsonl",
    );
    fs.appendFileSync(logPath, "{not-json}\n");
    await cache.appendMetricsSnapshot(
      "s2",
      { ...totals, profile: "aggressive", provider: "anthropic", status: "error" },
    );
    const entries = cache.readMetricsLog();
    expect(entries.map((e) => e.sessionId)).toEqual(["s1", "s2"]);
  });

  it("honors readSync bytesRead when the metrics file shrinks during a tail read", () => {
    const logPath = path.join(
      home,
      ".pi",
      "agent",
      ".cache",
      "compact-metrics.jsonl",
    );
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "x".repeat(128));
    const payload = Buffer.from('{"ts":"now","sessionId":"short-read"}\n');
    const originalReadSync = fs.readSync;
    const originalDescriptor = Object.getOwnPropertyDescriptor(fs, "readSync");
    Object.defineProperty(fs, "readSync", {
      configurable: true,
      writable: true,
      value: (_fd: number, buffer: Buffer) => {
        payload.copy(buffer);
        return payload.length;
      },
    });
    try {
      expect(cache.readMetricsLog().map((entry) => entry.sessionId)).toEqual([
        "short-read",
      ]);
    } finally {
      if (originalDescriptor)
        Object.defineProperty(fs, "readSync", originalDescriptor);
      else
        Object.defineProperty(fs, "readSync", {
          configurable: true,
          writable: true,
          value: originalReadSync,
        });
    }
  });

  describe("block engine fields", () => {
    const counters = {
      ops: {
        opsApplied: 4, opsRejected: 1, opsInvalid: 2, opsSkipped: 1, validOpsDiscarded: 0,
        closeOpsRejectedNoEvidence: 1, textOnlyConstraintOpsRejected: 0, supersedeOpsRejected: 0, reopenOpsRejected: 0,
        originChangeOpsRejected: 0, peerAuthorityOpsRejected: 1, userDecisionOpsRejected: 1,
      },
      literals: { nearMisses: 1, wholeMessage: 2, rejectedNoSource: 3, rejectedEmpty: 1, redacted: 1, constraintsLost: 0, malformed: 0 },
      autoClosed: 2, reopened: 1, danglingEv: 5, mapCalls: 3, mapFallbacks: 1, basesSkipped: 1, mapsSkipped: 2, rung: 2 as const, parseFailures: 2,
      mapInputTokens: 7_000, customOmitted: { compaction: 2 }, neverClosedIssues: 1, freeFormIssuesCarried2: 1, proseUnverified: 2, peerAnswered: 1, peerOpenOver2: 2,
    };
    const priced = { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
    const run = (call: Record<string, unknown>, engineRun?: object) => {
      const svc = services.createServices();
      svc.metrics.record({
        phase: "batch", model: "gpt", provider: "openai", inputTokens: 1_000_000, outputTokens: 500_000,
        cacheHitTokens: 0, cacheWriteTokens: 0, latencyMs: 5, success: true, billing: "api", ...call,
      } as any);
      return {
        services: svc, runId: "run-engine", cancellation: { timedOut: false }, flags: { autoTriggered: false },
        ctx: { modelRegistry: { find: () => priced } }, summaryModel: { provider: "openai", id: "gpt" },
        profile: "balanced", mode: "balanced", modelLabel: "openai/gpt", pipelineStart: Date.now(),
        phaseTimings: [], engineRun,
      } as any;
    };

    it("writes the counters, the cost and the harm keys on a success", () => {
      const row = buildSuccessMetrics(run({}, { counters }), "success");
      expect(row).toMatchObject({
        engine: "block/1", engineRung: 2, mapCalls: 3, mapFallbacks: 1, basesSkipped: 1, mapsSkipped: 2, parseFailures: 2, opsApplied: 4, opsRejected: 1,
        literalsRejected: 4, autoClosed: 2, reopened: 1, proseUnverified: 2, peerAnswered: 1, peerOpenOver2: 2, mapInputTokens: 7_000, costUsd: 2,
      });
      expect(row.harm).toMatchObject({
        "literalsRejected.no-source": 3, literalsWholeMessage: 2, literalNearMisses: 1, literalsRedacted: 1,
        constraintsLostToLiteral: 0, validOpsDiscarded: 0, opsInvalid: 2, closeOpsRejectedNoEvidence: 1,
        userDecisionOpsRejected: 1, "peerOpsRejected.authority": 1, danglingEv: 5, neverClosedIssues: 1, freeFormIssuesCarried2: 1, "customOmitted.compaction": 2,
      });
    });

    it("does not report a partial price as the total when a stream failed without usage", () => {
      const rc = run({ success: false, failureKind: "provider", inputTokens: 0, outputTokens: 0 }, { counters });
      rc.services.metrics.record({
        phase: "assemble", model: "gpt", provider: "openai", inputTokens: 500_000, outputTokens: 250_000,
        cacheHitTokens: 0, cacheWriteTokens: 0, latencyMs: 5, success: true, billing: "api", usageEstimated: false,
      });
      const row = buildSuccessMetrics(rc, "success");
      expect(row.totalCalls).toBe(2);
      expect(row.costUsd).toBeUndefined();
    });

    it("omits costUsd for estimated usage and for a subscription route", () => {
      expect(buildSuccessMetrics(run({ usageEstimated: true }, { counters }), "success").costUsd).toBeUndefined();
      expect(buildSuccessMetrics(run({ billing: "subscription" }, { counters }), "success").costUsd).toBeUndefined();
    });

    it("writes no engine field for a run without engine info", () => {
      const row = buildSuccessMetrics(run({}), "success");
      expect(row.engine).toBeUndefined();
      expect(row.costUsd).toBeUndefined();
      expect(row.harm).toBeUndefined();
    });

    it("keeps engine and the counters a failed run has", async () => {
      await recordFailureMetrics(run({}, {}), new Error("boom"), { sessionId: "f1", profile: "balanced" });
      const reduced = { ...run({}, { counters }), details: { engine: "block/1", method: "eesv" } };
      await recordFailureMetrics(reduced, new Error("boom"), { sessionId: "f2", profile: "balanced" });
      const [early, late] = cache.readMetricsLog().slice(-2);
      expect(early).toMatchObject({ engine: "block/1", mapCalls: 1, costUsd: 2 });
      expect(early.engineRung).toBeUndefined();
      expect(late).toMatchObject({ engine: "block/1", method: "block/1", engineRung: 2, opsApplied: 4, mapFallbacks: 1 });
      expect(late.status).toBe("error");
    });

    it("loads old and engine rows from one log", async () => {
      const base = { totalCalls: 1, totalInput: 0, totalOutput: 0, totalCacheHit: 0, avgLatency: 0, cacheHitRate: 0 };
      await cache.appendMetricsSnapshot("s-old", { ...base, runId: "old", method: "eesv" });
      await cache.appendMetricsSnapshot("s-new", { ...base, runId: "new", engine: "block/1", engineRung: 1, harm: { opsInvalid: 1 } });
      const [old, fresh] = cache.readMetricsLog().slice(-2);
      expect(old).toMatchObject({ runId: "old", method: "eesv" });
      expect(old.engine).toBeUndefined();
      expect(fresh).toMatchObject({ runId: "new", engine: "block/1", harm: { opsInvalid: 1 } });
    });
  });

  describe("Engine section", () => {
    const row = (patch: Record<string, unknown>) => ({
      ts: new Date().toISOString(), sessionId: "s", status: "success" as const, totalCalls: 0, totalInput: 0, totalOutput: 0,
      totalCacheHit: 0, avgLatency: 0, cacheHitRate: 0, ...patch,
    });
    const old = row({ runId: "old", durationMs: 9000 });
    const engine = [
      row({ runId: "a", engine: "block/1", engineRung: 1, totalCalls: 4, durationMs: 100, costUsd: 0.5, totalInput: 1000, totalOutput: 200, parseFailures: 0, mapFallbacks: 1, harm: { opsInvalid: 1, validOpsDiscarded: 0 } }),
      row({ runId: "b", engine: "block/1", engineRung: 2, totalCalls: 4, durationMs: 300, costUsd: 1.5, totalInput: 2000, totalOutput: 400, parseFailures: 1, mapFallbacks: 1, harm: { opsInvalid: 3, validOpsDiscarded: 0 } }),
      row({ runId: "c", engine: "block/1", engineRung: 3, totalCalls: 2, durationMs: 200, totalInput: 500, totalOutput: 100, parseFailures: 3, harm: { opsInvalid: 2, validOpsDiscarded: 0 } }),
      row({ runId: "d", engine: "block/1", status: "error", failureKind: "rate-limit", totalCalls: 2, durationMs: 400, totalInput: 300 }),
    ];
    const damage = () => [{ runId: "a", damageScore: 20 }, { runId: "b", damageScore: 70 }, { runId: "old", damageScore: 99 }];

    it("prints nothing for old rows only", () => {
      const report = metricsReport.buildMetricsReport([old, { ...old, runId: "old2" }], undefined, damage);
      expect(report).not.toContain("## Engine");
      expect(report).not.toContain("Strictness harm");
    });

    it("computes the numbers of mixed rows from the engine rows alone", () => {
      const report = metricsReport.buildMetricsReport([old, ...engine], undefined, damage);
      expect(report).toContain("- Runs: 4 · rung 1/2/3: 1/1/1");
      expect(report).toContain("Fallback rate (rung 3): 33% · degraded (rung 2 or map fallbacks): 67%");
      expect(report).toContain("- Parse failures: 33.3 per 100 calls");
      expect(report).toContain("- Blocked: rate-limit=1");
      expect(report).toContain("- Duration: p50 200ms, p95 400ms");
      expect(report).toContain("median $0.5000, total $2.0000 over 2 priced run(s) · tokens (in+out): median 600, total 4500");
      expect(report).toContain("- Damage: 2 joined, 1 at ≥50 (50%), mean 45.0");
    });

    it("shows continuity checks for measured applies only", () => {
      const coverage = {
        rulesShown: 2, rulesOmitted: 1, userRulesOmitted: 1, rulesWithoutSource: 1,
        decisionsShown: 3, decisionsOmitted: 2, decisionsWithheld: 1, decisionsWithoutSource: 2,
        issuesShown: 1, issuesOmitted: 0, grouped: 1, decisionsDropped: 4, blocker: "unmatched" as const,
      };
      const measured = { ...engine[0], coverage };
      const report = metricsReport.buildMetricsReport([old, measured, ...engine, { ...measured, status: "discarded" }], undefined, damage);
      expect(report).toContain("Handoff visibility (1 applied)");
      expect(report).toContain("rules 2/1, decisions 3/2, issues 1/0");
      expect(report).toContain("user rules omitted 1");
      expect(report).toContain("withheld 1, dropped 4");
      expect(report).toContain("unmatched blockers 1");
      expect(metricsReport.buildMetricsReport(engine, undefined, damage)).not.toContain("Handoff visibility");
      for (const invalid of [
        {}, { ...coverage, rulesShown: -1 }, { ...coverage, issuesOmitted: 0.5 }, { ...coverage, blocker: "maybe" },
        { ...coverage, rulesOmitted: 0 }, { ...coverage, rulesWithoutSource: 4 },
        { ...coverage, decisionsWithoutSource: 0 }, { ...coverage, decisionsWithoutSource: 7 },
        { ...coverage, blocker: "linked", issuesShown: 0 },
      ]) {
        const report = metricsReport.buildMetricsReport([row({ engine: "block/1", coverage: invalid })], undefined, damage);
        expect(report).not.toContain("Handoff visibility");
      }
    });

    it("labels an applied fallback without turning it into a failed run", () => {
      const applied = row({ engine: "block/1", engineRung: 3, summarySource: "fallback", failureKind: "authentication" });
      const report = metricsReport.buildMetricsReport([applied, { ...applied, status: "dry-run" }], undefined, () => []);
      expect(report).toContain("success 1, dry-run 1");
      expect(report).toContain("block/1 · applied fallback");
      expect(report).toContain("block/1 · dry-run");
    });

    it("distinguishes an unmeasured applied run from a zero score", () => {
      const none = metricsReport.buildMetricsReport(engine, undefined, () => []);
      expect(none).toContain("- Damage: not measured (3 applied)");
      const report = metricsReport.buildMetricsReport(engine, undefined, () => [
        { runId: "a", damageScore: 25 }, { runId: "a", damageScore: 0 },
        { runId: "d", damageScore: 100 },
      ]);
      expect(report).toContain("- Damage: 1 joined, 0 at ≥50 (0%), mean 0.0 · 2 unmeasured");
    });

    it("lists each harm key per 100 runs", () => {
      const report = metricsReport.buildMetricsReport([old, ...engine], undefined, damage);
      expect(report).toContain("## Strictness harm");
      expect(report).toContain("- opsInvalid: 200.0");
      expect(report).toContain("- validOpsDiscarded: 0.0");
    });
  });

  it("reports nearest-rank p95 latency instead of the slowest run", () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      ts: new Date().toISOString(), sessionId: "s" + index, status: "success" as const,
      totalCalls: 1, totalInput: 0, totalOutput: 0, totalCacheHit: 0, avgLatency: 0, cacheHitRate: 0,
      durationMs: (index + 1) * 100,
    }));
    const report = metricsReport.buildMetricsReport(entries);
    expect(report).toContain("Latency: avg 1050ms, p95 1900ms");
    expect(metricsReport.buildMetricsReport(entries.slice(0, 1))).toContain("p95 100ms");
  });

  it("formats long durations consistently", () => {
    expect(metricsReport.metricMs(1_500)).toBe("1.5s");
    expect(metricsReport.metricMs(90_000)).toBe("1.5m");
  });

  it("clamps displayed ratio percentages", () => {
    expect(metricsReport.metricPct(0.42)).toBe("42%");
    expect(metricsReport.metricPct(2.5)).toBe("100%");
    expect(metricsReport.metricPct(-1)).toBe("0%");
    expect(metricsReport.metricPct(undefined)).toBe("—");
  });
});
