/** Only bounded token calibration crosses runs; session data and the model runtime stay local. */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { Clock } from "./clock.ts";
import { systemClock } from "./clock.ts";
import type { LlmClient, LlmModelRuntime } from "./llm-client.ts";
import { createModelRuntimeLlmClient, getLlmClient } from "./llm-client.ts";
import crypto from "node:crypto";
import type { CompactConfig, LLMCallMetric } from "../../../shared/src/types.ts";
import { DEFAULT_CONFIG, METRICS_BUFFER_MAX } from "../../../shared/src/constants.ts";
import { TokenCalibrationStore } from "../../../shared/src/utils/tokens.ts";
import { SecretScrubber } from "../../../shared/src/domain/scrub.ts";

/**
 * Per-run metrics sink. Capped at `maxEntries`, trimmed from the front, so
 * `summary()` stays O(maxEntries).
 */
export class MetricsSink {
  private readonly buf: LLMCallMetric[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = METRICS_BUFFER_MAX) { this.maxEntries = maxEntries; }

  record(metric: LLMCallMetric): void {
    this.buf.push(metric);
    if (this.buf.length > this.maxEntries) {
      // Trim from the front so the most recent calls are always available
      // to the result screen and the metrics dashboard.
      this.buf.splice(0, this.buf.length - Math.floor(this.maxEntries / 2));
    }
  }

  snapshot(): LLMCallMetric[] { return [...this.buf]; }
  clear(): void { this.buf.length = 0; }

  summary(): {
    totalCalls: number; totalInput: number; totalOutput: number;
    totalCacheHit: number; totalCacheWrite: number; avgLatency: number; cacheHitRate: number;
  } {
    const n = this.buf.length;
    if (!n) return { totalCalls: 0, totalInput: 0, totalOutput: 0, totalCacheHit: 0, totalCacheWrite: 0, avgLatency: 0, cacheHitRate: 0 };
    let totalInput = 0, totalOutput = 0, totalCacheHit = 0, totalCacheWrite = 0, totalLatency = 0;
    for (const m of this.buf) {
      totalInput += m.inputTokens;
      totalOutput += m.outputTokens;
      totalCacheHit += m.cacheHitTokens;
      totalCacheWrite += m.cacheWriteTokens ?? 0;
      totalLatency += m.latencyMs;
    }
    const promptInput = totalInput + totalCacheHit + totalCacheWrite;
    const cacheHitRate = promptInput > 0 ? totalCacheHit / promptInput : 0;
    return {
      totalCalls: n, totalInput, totalOutput, totalCacheHit, totalCacheWrite,
      avgLatency: Math.round(totalLatency / n), cacheHitRate,
    };
  }
}

export class BudgetExceededError extends Error {
  constructor(readonly reason: "calls" | "latency" | "tokens") {
    super("Smart Compact " + reason + " budget exhausted");
    this.name = "BudgetExceededError";
  }
}

/** Atomic per-run reservation guard; safe for concurrent batch wave launches. */
export class BudgetGuard {
  private calls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private reservedOutputTokens = 0;
  private startedAt: number;
  private lastReason: "calls" | "latency" | "tokens" | null = null;

  constructor(
    private maxCalls = 0,
    private readonly maxLatencyMs = 0,
    private readonly clock: Clock = systemClock,
    private maxInputTokens = 0,
    private maxOutputTokens = 0,
  ) {
    this.startedAt = clock.now();
  }

  reserveCall(estimatedInputTokens = 0, expectedOutputTokens = 0): number {
    if (this.maxLatencyMs > 0 && this.clock.now() - this.startedAt >= this.maxLatencyMs) {
      this.lastReason = "latency";
      throw new BudgetExceededError("latency");
    }
    if (this.maxCalls > 0 && this.calls >= this.maxCalls) {
      this.lastReason = "calls";
      throw new BudgetExceededError("calls");
    }
    const outputReservation = Math.max(0, expectedOutputTokens);
    if ((this.maxInputTokens > 0 && this.inputTokens + estimatedInputTokens > this.maxInputTokens) ||
        (this.maxOutputTokens > 0 && (
          this.outputTokens + this.reservedOutputTokens >= this.maxOutputTokens
          || this.outputTokens + this.reservedOutputTokens + outputReservation > this.maxOutputTokens
        ))) {
      this.lastReason = "tokens";
      throw new BudgetExceededError("tokens");
    }
    this.calls++;
    this.inputTokens += estimatedInputTokens;
    this.reservedOutputTokens += outputReservation;
    return outputReservation;
  }

  reconcileInput(estimated: number, actual: number): void {
    this.inputTokens = Math.max(0, this.inputTokens - estimated + actual);
    if (this.maxInputTokens > 0 && this.inputTokens >= this.maxInputTokens) this.lastReason = "tokens";
  }

  reconcileOutput(reserved: number, actual: number): void {
    this.reservedOutputTokens = Math.max(0, this.reservedOutputTokens - Math.max(0, reserved));
    this.outputTokens += Math.max(0, actual);
    if (this.maxOutputTokens > 0 && this.outputTokens + this.reservedOutputTokens >= this.maxOutputTokens) this.lastReason = "tokens";
  }

  /** Failed streams may have emitted unreported output; charge the reservation. */
  commitFailedOutput(reserved: number): void {
    const amount = Math.max(0, reserved);
    this.reservedOutputTokens = Math.max(0, this.reservedOutputTokens - amount);
    this.outputTokens += amount;
    if (this.maxOutputTokens > 0 && this.outputTokens >= this.maxOutputTokens) this.lastReason = "tokens";
  }

  /** Compatibility path for callers that do not reserve output. */
  recordOutput(actual: number): void { this.reconcileOutput(0, actual); }

  setLimits(maxCalls: number, maxInputTokens: number, maxOutputTokens = 0): void {
    this.maxCalls = maxCalls;
    this.maxInputTokens = maxInputTokens;
    this.maxOutputTokens = maxOutputTokens;
  }

  callCount(): number { return this.calls; }
  remainingCalls(): number { return this.maxCalls > 0 ? Math.max(0, this.maxCalls - this.calls) : Number.POSITIVE_INFINITY; }
  inputTokenCount(): number { return this.inputTokens; }
  remainingInputTokens(): number {
    return this.maxInputTokens > 0 ? Math.max(0, this.maxInputTokens - this.inputTokens) : Number.POSITIVE_INFINITY;
  }
  outputTokenCount(): number { return this.outputTokens; }
  remainingOutputTokens(): number {
    return this.maxOutputTokens > 0
      ? Math.max(0, this.maxOutputTokens - this.outputTokens - this.reservedOutputTokens)
      : Number.POSITIVE_INFINITY;
  }
  reason(): "calls" | "latency" | "tokens" | null { return this.lastReason; }
}

/** The full per-run service bag. */
export interface SmartCompactServices {
  clock: Clock;
  llm: LlmClient;
  metrics: MetricsSink;
  tokenCalibration: TokenCalibrationStore;
  budget: BudgetGuard;
  scrubber: SecretScrubber;
  /** Config snapshot used to select generic reasoning levels for each phase. */
  thinkingLevels: Pick<CompactConfig, "summaryThinkingLevel" | "segmentationThinkingLevel">;
  /** 0 derives the ChatGPT Codex watchdog from each call's requested output cap. */
  codexWatchdogMs: number;
  /** Per-run prompt-cache namespace for providers that support prompt caching. */
  compactSessionId: string;
  /** Whether a route authenticates via OAuth (subscription); stamps the metrics billing basis. */
  isUsingOAuth?: (model: Model<Api>) => boolean;
}

export function makeCompactSessionId(): string {
  return "sc-" + Date.now().toString(36) + "-" + crypto.randomBytes(4).toString("hex");
}

/** Construction inputs: service overrides plus the session model runtime requests go through. */
type ServiceOverrides = Partial<SmartCompactServices> & { modelRuntime?: LlmModelRuntime };

const noRuntimeClient: LlmClient = {
  complete: async () => {
    throw new Error("Smart Compact: no session model runtime for provider requests");
  },
};

export function createServices(overrides: ServiceOverrides = {}): SmartCompactServices {
  const runtimeClient = overrides.modelRuntime
    ? createModelRuntimeLlmClient(overrides.modelRuntime)
    : noRuntimeClient;
  return {
    clock: overrides.clock ?? systemClock,
    // Lazy delegate: a `setLlmClient` test override installed after this bag
    // was created must still take precedence over the session runtime.
    llm: overrides.llm ?? { complete: (...args) => (getLlmClient() ?? runtimeClient).complete(...args) },
    metrics: overrides.metrics ?? new MetricsSink(),
    tokenCalibration: overrides.tokenCalibration ?? new TokenCalibrationStore(),
    budget: overrides.budget ?? new BudgetGuard(),
    scrubber: overrides.scrubber ?? new SecretScrubber(),
    thinkingLevels: overrides.thinkingLevels ?? {
      summaryThinkingLevel: DEFAULT_CONFIG.summaryThinkingLevel,
      segmentationThinkingLevel: DEFAULT_CONFIG.segmentationThinkingLevel,
    },
    codexWatchdogMs: overrides.codexWatchdogMs ?? 0,
    compactSessionId: overrides.compactSessionId ?? makeCompactSessionId(),
    ...(overrides.isUsingOAuth ? { isUsingOAuth: overrides.isUsingOAuth } : {}),
  };
}

const processTokenCalibration = new TokenCalibrationStore();

export function createProductionServices(overrides: ServiceOverrides = {}): SmartCompactServices {
  return createServices({
    tokenCalibration: processTokenCalibration,
    ...overrides,
  });
}

/** The shared production calibration store createProductionServices uses; gate helpers price against it. */
export function getProcessTokenCalibration(): TokenCalibrationStore {
  return processTokenCalibration;
}

/** @internal Test-only: forget process-wide calibration learned from reported usage. */
export function __resetProcessCalibrationForTests(): void {
 processTokenCalibration.clear();
}

// ── Process-default registry ─────────────────────────────────────────────────
//
// Production runs use the run-scoped services injected through RunContext.
// This process-default registry exists only for legacy direct callers and test
// seams whose public signatures still allow an omitted services bag. Production
// orchestration never resets or mutates it.

let _default: SmartCompactServices = createServices();

export function getDefaultServices(): SmartCompactServices { return _default; }

/** Swap the default container; tests use this to inject a clock/llm. */
export function setDefaultServices(services: SmartCompactServices): void { _default = services; }

/** Reset the legacy/test default container. Production runs do not call this. */
export function resetDefaultServices(): void { _default = createServices(); }
