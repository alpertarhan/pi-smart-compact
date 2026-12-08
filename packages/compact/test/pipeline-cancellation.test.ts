import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { runSmartCompact, type ExternalCancellation } from "../src/app/run-smart-compact.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { createSessionRunLock } from "../../shared/src/app/session-run-lock.ts";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import type { CompactConfig } from "../../shared/src/types.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { readMetricsLog } from "../src/utils/cache.ts";
import { countFailures } from "../src/domain/telemetry.ts";
import { buildMetricsReport } from "../src/ui/metrics-report.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { verifyAndPatch } from "../src/app/steps/verify.ts";
import { __resetProcessCalibrationForTests, createServices } from "../src/infra/services.ts";
import { writeVerificationGapHints } from "../src/utils/damage.ts";
import { remediationHintsFile } from "../../shared/src/infra/paths.ts";
import { previewMergedContinuity } from "../src/utils/state.ts";

const originalHome = process.env.HOME;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-cancellation-"));
  process.env.HOME = home;
  resetConfigCache();
});
afterEach(() => {
  resetLlmClient();
  process.env.HOME = originalHome;
  resetConfigCache();
  fs.rmSync(home, { recursive: true, force: true });
});

const model = { id: "cancellation", provider: "openai", api: "openai-responses", contextWindow: 100_000, maxTokens: 8_192 } as Model<Api>;

/** Long alternating turns: enough for a full-tier run. */
function evidenceSession(): SessionManager {
  const manager = SessionManager.inMemory(home);
  for (let i = 0; i < 12; i++) {
    manager.appendMessage({ role: "user", content: "Preserve cancellation evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    });
  }
  return manager;
}

describe("auth-wait cancellation (A10)", () => {
  it.each([
    { source: "host" as const },
    { source: "timeout" as const },
  ])(
    "settles the run and frees the lock when $source abort lands during deferred auth",
    async ({ source }) => {
      const manager = evidenceSession();
      const before = manager.getBranch();
      let releaseAuth!: (value: { ok: true; apiKey: string }) => void;
      let authStarted!: () => void;
      const started = new Promise<void>((resolve) => { authStarted = resolve; });
      const pendingAuth = new Promise<{ ok: true; apiKey: string }>((resolve) => { releaseAuth = resolve; });
      let authCalls = 0;
      let providerCalls = 0;
      let applies = 0;
      const host = new AbortController();
      const cancellationOut: { value: ExternalCancellation | null } = { value: null };
      setLlmClient({
        complete: async () => {
          providerCalls++;
          throw new Error("Provider must not be reached");
        },
      });
      const ctx = {
        cwd: home, hasUI: false, model, sessionManager: manager,
        ui: { notify() { }, setWidget() { }, setStatus() { } },
        modelRegistry: {
          getApiKeyAndHeaders: async () => {
            authCalls++;
            authStarted();
            return pendingAuth;
          },
        },
        getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
        compact: () => { applies++; },
      } as unknown as ExtensionContext;
      const pendingRef = createPendingSlot({ ttlMs: 60_000 });
      const isRunning = { value: false };
      let settled = false;
      const running = runSmartCompact({
        ctx, summaryModel: model, segModel: model, mode: "fast", dryRun: true,
        config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
        pendingRef, isRunning, cancellationOut, abortSignal: host.signal,
      }).then((outcome) => { settled = true; return outcome; });

      await started;
      if (source === "host") host.abort();
      else cancellationOut.value!.abort();
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The abort must settle the whole run promptly: no held lock, no
      // staging, no provider call — even while the registry is still pending.
      expect(settled).toBe(true);
      expect(isRunning.value).toBe(false);
      expect(pendingRef.isPresent()).toBe(false);
      expect(providerCalls).toBe(0);
      expect(applies).toBe(0);
      // Exactly one registry call was in flight when the abort landed.
      expect(authCalls).toBe(1);

      releaseAuth({ ok: true, apiKey: "late-auth" });
      const outcome = await running;
      expect(outcome).toEqual({ kind: "cancelled", source });
      // The late resolution is not applied and the conversation is untouched.
      expect(applies).toBe(0);
      expect(manager.getBranch()).toEqual(before);
    },
  );

  it("consumes a registry rejection that races a synchronous abort without unhandled rejections (A10)", async () => {
    const manager = SessionManager.inMemory(home);
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: "Preserve cancellation evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      });
    }
    const host = new AbortController();
    const cancellationOut: { value: ExternalCancellation | null } = { value: null };
    let providerCalls = 0;
    setLlmClient({
      complete: async () => {
        providerCalls++;
        throw new Error("Provider must not be reached");
      },
    });
    const ctx = {
      cwd: home, hasUI: false, model, sessionManager: manager,
      ui: { notify() { }, setWidget() { }, setStatus() { } },
      // The registry call synchronously aborts the host controller and then
      // rejects: both the race and the rejected promise must be consumed.
      modelRegistry: {
        getApiKeyAndHeaders: async () => {
          host.abort();
          return Promise.reject(new Error("registry aborted"));
        },
      },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
      compact: () => { },
    } as unknown as ExtensionContext;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let outcome: Awaited<ReturnType<typeof runSmartCompact>>;
    try {
      outcome = await runSmartCompact({
        ctx, summaryModel: model, segModel: model, mode: "fast", dryRun: true,
        config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
        pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false },
        cancellationOut, abortSignal: host.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(outcome).toEqual({ kind: "cancelled", source: "host" });
    expect(providerCalls).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it("does not ask the auth registry at all when the run is already aborted (A10)", async () => {
    const manager = SessionManager.inMemory(home);
    let authCalls = 0;
    const host = new AbortController();
    host.abort();
    const ctx = {
      cwd: home, hasUI: false, model, sessionManager: manager,
      ui: { notify() { }, setWidget() { }, setStatus() { } },
      modelRegistry: { getApiKeyAndHeaders: async () => { authCalls++; return { ok: true, apiKey: "offline" }; } },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
      compact: () => { },
    } as unknown as ExtensionContext;
    const result = await runSmartCompact({
      ctx, summaryModel: model, segModel: model, mode: "fast", dryRun: true,
      config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
      pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false },
      abortSignal: host.signal,
    });
    expect(result).toEqual({ kind: "cancelled", source: "host" });
    expect(authCalls).toBe(0);
  });
});

describe("cancelled pipeline outcomes", () => {
  it.each([
    { source: "timeout", dryRun: true, status: "timeout" },
    { source: "host", dryRun: false, status: "cancelled" },
  ] as const)("does not apply or report success after $source (dryRun=$dryRun)", async ({ source, dryRun, status }) => {
    const manager = SessionManager.inMemory(home);
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: "Preserve cancellation evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      });
    }
    const before = manager.getBranch();
    let applyCalls = 0;
    let providerCalls = 0;
    const hostCancellation = new AbortController();
    const cancellationOut: { value: ExternalCancellation | null } = { value: null };
    setLlmClient({
      complete: async () => {
        providerCalls++;
        if (source === "host") hostCancellation.abort();
        else cancellationOut.value!.abort();
        throw new DOMException("Compaction cancelled", "AbortError");
      }
    });
    const ctx = {
      cwd: home, hasUI: false, model, sessionManager: manager,
      ui: { notify() { }, setWidget() { }, setStatus() { } },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline-fixture" }) },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
      compact: () => { applyCalls++; },
    } as unknown as ExtensionContext;
    const pendingRef = createPendingSlot({ ttlMs: 60_000 });
    const isRunning = { value: false };
    const result = await runSmartCompact({
      ctx, summaryModel: model, segModel: model, mode: "fast", dryRun,
      config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
      pendingRef, isRunning, cancellationOut, abortSignal: hostCancellation.signal,
    });
    expect(providerCalls).toBe(1);
    expect(result).toEqual({ kind: "cancelled", source });
    expect(applyCalls).toBe(0);
    expect(pendingRef.isPresent()).toBe(false);
    expect(isRunning.value).toBe(false);
    expect(manager.getBranch()).toEqual(before);
    const metrics = readMetricsLog();
    expect(metrics.map(entry => ({ status: entry.status, failureKind: entry.failureKind }))).toEqual([{ status, failureKind: source === "host" ? "cancelled" : "timeout" }]);
  });
});

describe("run setup failure", () => {
  it("releases the run lock when building the run base throws", async () => {
    const manager = SessionManager.inMemory(home);
    manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    const ctx = {
      cwd: home, hasUI: false, model, sessionManager: manager,
      ui: { notify() { }, setWidget() { }, setStatus() { } },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline" }) },
      getContextUsage: () => { throw new Error("stale ctx"); },
      compact: () => { },
    } as unknown as ExtensionContext;
    const isRunning = { value: false };
    const options = {
      ctx, summaryModel: model, segModel: model, mode: "fast" as const, dryRun: true,
      config: { ...DEFAULT_CONFIG, mode: "fast" as const, minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
      pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning,
    };
    await expect(runSmartCompact(options)).rejects.toThrow("stale ctx");
    expect(isRunning.value).toBe(false);
    await expect(runSmartCompact(options)).rejects.toThrow("stale ctx");
  });
});

describe("cancellation during semantic repair", () => {
  for (const abortIn of ["llm call", "auth resolution"] as const) it("leaves the project verification hints untouched when the abort lands in the " + abortIn, async () => {
    const projectId = "abort-hints";
    writeVerificationGapHints(projectId, ["missing-decision"]);
    const file = remediationHintsFile(projectId);
    const seeded = fs.readFileSync(file);
    const controller = new AbortController();
    let patchCalls = 0;
    const services = createServices({
      llm: { complete: async () => { patchCalls++; controller.abort(); throw new DOMException("Compaction cancelled", "AbortError"); } },
    });
    const extraction = {
      modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [],
      constraints: [{ index: 1, text: "Must publish stable now", category: "requirement", confidence: 1 }],
      topics: [], timeline: [], mainGoal: null, lastUserMessages: [], lastErrors: [], messageCount: 0,
    };
    const previousState = {
      goal: null, decisions: [],
      constraints: [{ id: "c1", text: "Do not publish stable", category: "prohibition", confidence: 1 }],
      modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [], openLoops: [],
      topics: [], nextActions: [], criticalContext: [], sessionType: "implementation", compactionVersion: "8.0.0-rc.3",
    };
    const rc: any = {
      finalSummary: "## Goal\nRelease\n## Constraints & Preferences\n- undecided\n## Progress\n- working\n## Critical Context\n- none",
      extraction, summaries: [], previousState, mode: "thorough", flags: { autoTriggered: true },
      projectId, services, notify: () => { }, vlog: () => { },
      cancellation: { controller, signal: controller.signal, timedOut: false, timeoutId: null },
      summaryModel: model, segModel: model, verifyModel: model,
      ...(abortIn === "llm call" ? { summaryAuth: { apiKey: "k" }, segAuth: { apiKey: "k" }, verifyAuth: { apiKey: "k" } } : {}),
      ctx: {
        cwd: home, hasUI: false, ui: { notify() { }, setWidget() { }, setStatus() { } },
        modelRegistry: { getApiKeyAndHeaders: async () => { controller.abort(); throw new DOMException("Compaction cancelled", "AbortError"); } },
      },
      stage: "synthesized",
    };
    rc.verificationContinuity = previewMergedContinuity(extraction as any, previousState as any, []);
    const error = await verifyAndPatch(rc).then(() => undefined, (e: unknown) => e);
    expect(patchCalls).toBe(abortIn === "llm call" ? 1 : 0);
    expect((error as Error | undefined)?.name).toBe("AbortError");
    expect(controller.signal.aborted).toBe(true);
    expect(fs.readFileSync(file).equals(seeded)).toBe(true);
  });
});

describe("synchronous apply failure", () => {
  it("clears this run's staged summary when ctx.compact throws", async () => {
    const manager = SessionManager.inMemory(home);
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: "Preserve apply evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      });
    }
    setLlmClient({
      complete: async () => ({
        role: "assistant",
        content: [{ type: "text", text: "## Goal\nPreserve apply evidence\n\n## Progress\n### Done\n- None\n### In Progress\n- Preserve apply evidence\n### Blocked\n- None\n\n## Key Decisions\n- Keep the evidence\n\n## Critical Context\n- Apply evidence remains active" }],
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
      }) as never,
    });
    const ctx = {
      cwd: home, hasUI: false, model, sessionManager: manager,
      ui: { notify() { }, setWidget() { }, setStatus() { } },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline" }) },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
      compact: () => { throw new Error("host refused compact"); },
    } as unknown as ExtensionContext;
    const pendingRef = createPendingSlot({ ttlMs: 60_000 });
    await expect(runSmartCompact({
      ctx, summaryModel: model, segModel: model, mode: "fast",
      config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
      pendingRef, isRunning: { value: false },
    })).rejects.toThrow("host refused compact");
    expect(pendingRef.isPresent()).toBe(false);
  });
});

describe("run slot contention", () => {
  const start = (lock: ReturnType<typeof createSessionRunLock>, notices: string[], background = false) => {
    const manager = SessionManager.inMemory(home);
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: "Preserve slot evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      });
    }
    const host = new AbortController();
    let authCalls = 0;
    const ctx = {
      cwd: home, hasUI: true, model, sessionManager: manager,
      ui: { notify: (message: string) => { notices.push(message); }, setWidget() { }, setStatus() { } },
      modelRegistry: { getApiKeyAndHeaders: async () => { authCalls++; host.abort(); return { ok: true, apiKey: "offline" }; } },
      getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
      compact: () => { },
    } as unknown as ExtensionContext;
    const run = runSmartCompact({
      ctx, summaryModel: model, segModel: model, mode: "fast", dryRun: true,
      config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false },
      pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: lock, abortSignal: host.signal, background,
    });
    return { run, authCalls: () => authCalls };
  };

  it("starts a background run only while two slots are free, and makes no model call otherwise", async () => {
    const lock = createSessionRunLock(2, { leaseDir: null });
    expect(lock.acquire("other")).toBe(true);
    const refused = start(lock, [], true);
    expect(await refused.run).toEqual({ kind: "skipped", reason: "already-running" });
    expect(refused.authCalls()).toBe(0);
    lock.release("other");
    const started = start(lock, [], true);
    // Whether it later cancels or skips depends on process-wide calibration; only the slot decision matters here.
    expect(await started.run).not.toEqual({ kind: "skipped", reason: "already-running" });
  });

  it("names a full machine, not the session, when no slot is free", async () => {
    const lock = createSessionRunLock(1, { leaseDir: null });
    expect(lock.acquire("other")).toBe(true);
    const notices: string[] = [];
    const foreground = start(lock, notices);
    expect(await foreground.run).toEqual({ kind: "skipped", reason: "already-running" });
    expect(notices.join(" ")).toContain("other sessions");
    expect(foreground.authCalls()).toBe(0);
  });
});

describe("block engine credentials", () => {
  const originalFlag = process.env.SMART_COMPACT_ENGINE;
  /** Earlier tests train the process-wide token estimate; the pre-run feasibility check reads it. */
  beforeEach(() => {
    process.env.SMART_COMPACT_ENGINE = "block";
    __resetProcessCalibrationForTests();
  });
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.SMART_COMPACT_ENGINE;
    else process.env.SMART_COMPACT_ENGINE = originalFlag;
  });

  /** The registry answers per model, so the map stage can fail alone. */
  const context = (denied: string[], compact: (...args: unknown[]) => void = () => {}) => ({
    cwd: home, hasUI: false, model, sessionManager: evidenceSession(),
    ui: { notify() { }, setWidget() { }, setStatus() { } },
    modelRegistry: { getApiKeyAndHeaders: async (asked: Model<Api>) => denied.includes(asked.id) ? { ok: false } : { ok: true as const, apiKey: "offline", headers: {} } },
    getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
    compact,
  } as unknown as ExtensionContext);
  const run = (ctx: ExtensionContext, segModel: Model<Api>, config: Partial<CompactConfig> = {}) => runSmartCompact({
    ctx, summaryModel: model, segModel, mode: "fast", dryRun: true,
    config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false, ...config },
    pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false }, cancellationOut: { value: null }, abortSignal: new AbortController().signal,
  });

  it("hands over the carried block and notes with no model call when the summary credentials are missing", async () => {
    let providerCalls = 0;
    setLlmClient({ complete: async () => { providerCalls++; throw new Error("Provider must not be reached"); } });
    const outcome = await run(context([model.id]), model);
    if (outcome.kind !== "dry-run") throw new Error("run did not reach a dry run: " + outcome.kind);
    expect(outcome.details).toMatchObject({ summarySource: "fallback", engineRung: 3, llmCalls: 0, generationFallbacks: ["summary credentials unavailable"] });
    expect(providerCalls).toBe(0);
    // The row names the cause. A success row like it is listed with the failures and never among the blocked ones.
    const row = readMetricsLog().find(entry => entry.status === "dry-run")!;
    expect(row).toMatchObject({ failureKind: "authentication", summarySource: "fallback", totalCalls: 0 });
    expect(countFailures([{ ...row, status: "success" }])).toEqual({ authentication: 1 });
    expect(buildMetricsReport([{ ...row, status: "success" }])).toContain("- Blocked: none");
  });

  /** Small batches: more than one, so the maps are needed. */
  const smallBatches: Partial<CompactConfig> = { profiles: { ...DEFAULT_CONFIG.profiles, aggressive: { ...DEFAULT_CONFIG.profiles.aggressive, minChunkTokens: 500, maxChunkTokens: 3_000, batchMaxTokens: 4_000 } } };

  it("marks every batch and runs only the reducer when just the map credentials are missing", async () => {
    const mapModel = { ...model, id: "cancellation-map" } as Model<Api>;
    const reducerReply = JSON.stringify({ ops: [], done: [{ t: "The release checklist is kept", s: "observed" }], inFlight: [], next: [] });
    const requests: string[] = [];
    setLlmClient({
      complete: async (_model: Model<Api>, request: unknown) => {
        requests.push(JSON.stringify(request));
        return { role: "assistant", content: [{ type: "text", text: reducerReply }], stopReason: "stop" } as never;
      },
    });
    // Small batches: more than one, so the maps are needed and their markers can be counted.
    const outcome = await run(context([mapModel.id]), mapModel, smallBatches);
    if (outcome.kind !== "dry-run") throw new Error("run did not reach a dry run: " + outcome.kind);
    const { details } = outcome;
    expect(requests).toHaveLength(1);
    expect(details).toMatchObject({ summarySource: "llm", engineRung: 1, llmCalls: 1, generationFallbacks: [details.chunkCount + " map fallbacks"] });
    expect(requests[0]!.match(/not summarized: map credentials unavailable/g)).toHaveLength(details.chunkCount);
  });
  it("goes straight to the notes when the map credentials are missing and the reducer fails", async () => {
    const mapModel = { ...model, id: "cancellation-map" } as Model<Api>;
    const requests: unknown[] = [];
    setLlmClient({
      complete: async (_model: Model<Api>, request: unknown) => {
        requests.push(request);
        throw new Error("Provider must not be reached");
      },
    });
    // The second rung retries on the map model, which has no credentials: that call cannot succeed.
    const outcome = await run(context([mapModel.id]), mapModel, smallBatches);
    if (outcome.kind !== "dry-run") throw new Error("run did not reach a dry run: " + outcome.kind);
    expect(requests).toHaveLength(1);
    expect(outcome.details).toMatchObject({ summarySource: "fallback", engineRung: 3, llmCalls: 1 });
  });
});