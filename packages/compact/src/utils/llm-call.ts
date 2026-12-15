import type { LLMCallMetric, CacheAwareOptions } from "../../../shared/src/types.ts";
import { calibrateFromResponse, estimateTokens, getProviderCaps } from "../../../shared/src/utils/tokens.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import type { Model, Api, AssistantMessage, Context } from "@earendil-works/pi-ai";
import { getDefaultServices, type SmartCompactServices } from "../infra/services.ts";
import { classifyTelemetryFailure } from "../domain/telemetry.ts";
import { clampCompletionMaxTokens, modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { ModelCapacityError } from "../domain/error-classes.ts";

// ── Cache Options ──

// Prompt-cache namespace id comes from the services bag's `compactSessionId`
// (set once per run by `createServices`).
/** One-shot phases that should not pay a provider prompt-cache write cost. */
const INTERNAL_PHASES: ReadonlySet<LLMCallMetric["phase"]> = new Set(["batch", "assemble"]);

function cacheOpts(
 opts: CacheAwareOptions,
 provider: string | undefined,
 phase: LLMCallMetric["phase"] | undefined,
 services: SmartCompactServices,
): CacheAwareOptions & { sessionId?: string } {
 // pi-ai/provider retries would bypass the run call budget and can replay a
 // six-figure prompt. Phase fallbacks are cheaper and already deterministic.
 const safeOpts = {
  ...opts,
  maxRetries: opts.maxRetries ?? 0,
  codexWatchdogMs: opts.codexWatchdogMs ?? services.codexWatchdogMs,
 };
 if (phase && INTERNAL_PHASES.has(phase)) {
  return { ...safeOpts, cacheRetention: "none" as const };
 }

 const strategy = provider ? getProviderCaps(provider).cacheStrategy : "none";
 const retention =
  strategy === "none"
   ? ("none" as const)
   : (opts.cacheRetention ?? ("short" as const));
 if (retention === "none") {
  return { ...safeOpts, cacheRetention: "none" as const };
 }
 return {
  ...safeOpts,
  sessionId: services.compactSessionId,
  cacheRetention: retention,
 };
}

// ── Metrics ──
//
// Metrics live on the per-run services container, injected explicitly by
// every caller (orchestrator threads `rc.services`; overlays receive it as a
// parameter). No hidden `getDefaultServices()` fallback on this surface: a
// missing bag is a compile error, not a silent cross-session leak. The one
// sanctioned fallback lives at the top of `trackedComplete` — the deep
// phases seam — and is resolved exactly once there.

export function effectivePromptInputTokens(
 inputTokens: number,
 cacheHitTokens: number,
 cacheWriteTokens = 0,
): number {
 // pi-ai normalizes supported providers so `usage.input` excludes cache
 // reads and writes. The complete wire prompt is therefore always the sum.
 return (
  Math.max(0, inputTokens || 0) +
  Math.max(0, cacheHitTokens || 0) +
  Math.max(0, cacheWriteTokens || 0)
 );
}

/** Share of the complete wire prompt served from the provider cache, capped at 1. */
function cacheHitRateOf(inputTokens: number, cacheHitTokens: number, cacheWriteTokens: number): number {
 const denominator = effectivePromptInputTokens(inputTokens, cacheHitTokens, cacheWriteTokens);
 return denominator > 0 ? Math.min(1, cacheHitTokens / denominator) : 0;
}

export function getMetricsSummary(services: SmartCompactServices): {
 totalCalls: number;
 totalInput: number;
 totalOutput: number;
 totalCacheHit: number;
 totalCacheWrite: number;
 avgLatency: number;
 cacheHitRate: number;
} {
 const sum = services.metrics.summary();
 // The services container computes a structurally identical summary but
 // uses a slightly different cache-hit denominator. Keep the previously
 // published denominator (capped at <=1) so dashboards don't show >100%.
 return {
  ...sum,
  cacheHitRate: cacheHitRateOf(sum.totalInput, sum.totalCacheHit, sum.totalCacheWrite),
 };
}

// ── Tracked complete wrapper ──
// The services bag resolves the LLM client on every call, so tests which call
// `setLlmClient` mid-suite see their fake immediately.

export async function trackedComplete(
 phase: LLMCallMetric["phase"],
 model: Model<Api>,
 reqBody: Context,
 opts: CacheAwareOptions,
 services?: SmartCompactServices,
): Promise<AssistantMessage> {
 // Single sanctioned fallback point: direct callers (legacy tests, REPL)
 // may omit services; everything downstream of here receives the resolved
 // bag explicitly.
 const svc = services ?? getDefaultServices();
 const safeRequest = svc.scrubber.scrubValue(reqBody).value;
 const rawRequest = JSON.stringify(safeRequest);
 const estimatedInput = estimateTokens(
  rawRequest,
  model.provider,
  model.id,
  svc.tokenCalibration,
 );
 const maxTokens = clampCompletionMaxTokens(model, opts.maxTokens);
 const capacityReason = modelRequestCapacityReason(model, estimatedInput, maxTokens);
 if (capacityReason) throw new ModelCapacityError(phase, capacityReason);
 const outputReservation = svc.budget.reserveCall(
  estimatedInput,
  maxTokens ?? 0,
 );
 const start = Date.now();
 // Resolved once for the billing basis stamp on success and failure metrics.
 const oauth = svc.isUsingOAuth?.(model) ?? false;
 try {
  const boundedOpts =
   maxTokens === opts.maxTokens ? opts : { ...opts, maxTokens };
  const configuredReasoning = phase === "batch"
    ? svc.thinkingLevels.segmentationThinkingLevel
    : svc.thinkingLevels.summaryThinkingLevel;
  const callOpts =
   boundedOpts.reasoning !== undefined || configuredReasoning === null
    ? boundedOpts
    : { ...boundedOpts, reasoning: configuredReasoning };
  const resolvedOpts = cacheOpts(callOpts, model.provider, phase, svc);
  const resp = await svc.llm.complete(model, safeRequest, resolvedOpts);
  const latency = Date.now() - start;
  const usage = resp.usage;
  // A stream that never received its usage chunk can leave zeroes in every counter.
  const placeholder = usage?.input === 0 && usage.output === 0 && !usage.cacheRead && !usage.cacheWrite && !usage.totalTokens;
  const hasInputUsage =
   !placeholder && typeof usage?.input === "number" && Number.isFinite(usage.input);
  const hasOutputUsage =
   !placeholder && typeof usage?.output === "number" && Number.isFinite(usage.output);
  const inputT = hasInputUsage ? Math.max(0, usage.input) : estimatedInput;
  const outputT = hasOutputUsage
   ? Math.max(0, usage.output)
   : estimateTokens(
    JSON.stringify(resp.content),
    model.provider,
    model.id,
    svc.tokenCalibration,
   );
  // Cache counters are meaningful only alongside provider-reported input.
  // When input usage is absent, `estimatedInput` already covers the complete
  // wire prompt and adding partial cache counters would double count it.
  const cacheT = hasInputUsage ? Math.max(0, usage?.cacheRead ?? 0) : 0;
  const cacheWriteT = hasInputUsage ? Math.max(0, usage?.cacheWrite ?? 0) : 0;
  const usageEstimated = !hasInputUsage || !hasOutputUsage;
  svc.budget.reconcileInput(
   estimatedInput,
   effectivePromptInputTokens(inputT, cacheT, cacheWriteT),
  );
  svc.budget.reconcileOutput(outputReservation, outputT);
  svc.metrics.record({
   phase,
   model: model.id,
   provider: model.provider,
   inputTokens: inputT,
   outputTokens: outputT,
   cacheHitTokens: cacheT,
   cacheWriteTokens: cacheWriteT,
   latencyMs: latency,
   success: true,
   usageEstimated,
   billing: oauth ? "subscription" : "api",
  });
  try {
   if (hasInputUsage && inputT > 0) {
    const calibration = svc.tokenCalibration;
    calibrateFromResponse(
     estimateTokens(rawRequest, model.provider, model.id, calibration),
     effectivePromptInputTokens(inputT, cacheT, cacheWriteT),
     model.provider,
     model.id,
     calibration,
    );
   }
  } catch (e) {
   log.debug("token calibration failed", e);
  }
  return resp;
 } catch (err) {
  svc.budget.commitFailedOutput(outputReservation);
  svc.metrics.record({
   phase,
   model: model.id,
   provider: model.provider,
   inputTokens: 0,
   outputTokens: 0,
   cacheHitTokens: 0,
   cacheWriteTokens: 0,
   latencyMs: Date.now() - start,
   success: false,
   failureKind: classifyTelemetryFailure(err),
   billing: oauth ? "subscription" : "api",
  });
  throw err;
 }
}
