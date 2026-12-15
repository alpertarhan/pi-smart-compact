/**
 * Record metrics for the run.
 *
 *   - `recordSuccessMetrics` runs after a full pipeline completion.
 *   - `recordFailureMetrics` runs from the orchestrator's catch block, possibly
 *     before stage data exists; missing `fields` fall through to undefined.
 *
 * Writes are append-only and idempotent, and never throw past the cache.ts boundary.
 */

import type { RcBase, ReducedRc } from "../run-context.ts";
import type {
 CompactionMode,
 MetricsSnapshot,
 PendingCompaction,
} from "../../../../shared/src/types.ts";
import type { CompactionYieldEstimate } from "../../domain/error-classes.ts";
import { aggregateProviderRoutes } from "../../domain/provider-evaluation.ts";
import { classifyTelemetryFailure, summarySourceOf } from "../../domain/telemetry.ts";
import { engineFields, runCostUsd } from "./engine-metrics.ts";
import { VERSION } from "../../../../shared/src/constants.ts";
import {
 appendMetricsSnapshot,
 getMetricsSummary,
 effectivePromptInputTokens,
} from "../../utils/cache.ts";

function runType(rc: Pick<RcBase, "flags">): "manual" | "auto" | "tool" {
 return rc.flags.skipCompact
  ? "tool"
  : rc.flags.autoTriggered
   ? "auto"
   : "manual";
}

/** Engine fields of a run, with the cost priced from the run's own usage. */
function runMetrics(rc: RcBase) {
 const calls = rc.services.metrics.snapshot();
 const totals = {
  ...getMetricsSummary(rc.services),
  providerRoutes: aggregateProviderRoutes(calls),
  provider: rc.summaryModel.provider,
  model: rc.modelLabel,
 };
 const fields = engineFields(rc.engineRun, calls.filter(call => call.phase === "batch").length);
 if (!fields) return totals;
 const modelRegistry = rc.ctx?.modelRegistry;
 const costUsd = runCostUsd(totals, (provider, model) => modelRegistry?.find(provider, model));
 return { ...totals, ...fields, ...(costUsd !== undefined ? { costUsd } : {}) };
}

export function buildSuccessMetrics(
 rc: ReducedRc,
 status: "success" | "dry-run" | "cancelled",
): MetricsSnapshot {
 const details = rc.details ?? ({} as ReducedRc["details"]);
 return {
  ...runMetrics(rc),
  runId: rc.runId,
  metricsSchemaVersion: 2,
  version: VERSION,
  profile: rc.profile,
  mode: rc.mode,
  tier: rc.tier,
  contextPercent: Math.round(rc.contextPercent),
  toolPercent: rc.toolPercent,
  tokensBefore: rc.totalTokens,
  tokensSaved: rc.tokensSaved,
  plannedAfterTokens: details.plannedAfterTokens,
  plannedSavedTokens: details.plannedSavedTokens,
  plannedYield: details.plannedYield,
  estimatedAfterTokens: details.estimatedAfterTokens,
  estimatedSavedTokens: details.estimatedSavedTokens,
  estimatedYield: details.estimatedYield,
  retainedTailTokens: details.retainedTailTokens,
  summaryTokens: details.summaryTokens,
  summaryBudgetTokens: details.summaryBudgetTokens,
  targetAfterTokens: details.targetAfterTokens,
  relaxedSoftBoundaries: details.relaxedSoftBoundaries,
  hardBoundaryAdjusted: details.hardBoundaryAdjusted,
  pruneSavedTokens: rc.pruning?.prunedTokenSaving,
  chunkCount: rc.chunkCount || 1,
  method: details.engine ?? details.method,
  summarySource: summarySourceOf(details),
  ...(rc.failureKind ? { failureKind: rc.failureKind } : {}),
  generationFallbacks: rc.generationFallbacks?.length ? [...rc.generationFallbacks] : undefined,
  runType: runType(rc),
  status,
  phaseTimings: rc.phaseTimings,
  durationMs: Date.now() - rc.pipelineStart,
  fallbackReason: rc.services.budget.reason()
   ? "budget-" + rc.services.budget.reason()
   : undefined,
  redactions: rc.services.scrubber.count(),
 };
}

/** Foreground spend belongs in neither background reuse nor applied savings. */
export function toolExpiryMetrics(pending: PendingCompaction): MetricsSnapshot | null {
 const snapshot = pending.metricsSnapshot;
 if (!snapshot || snapshot.runType !== "tool" || pending.applyRequested) return null;
 return {
  ...snapshot,
  status: "discarded",
  tokensSaved: 0,
  preparationDiscardReason: "ttl",
  fallbackReason: "tool-stage:ttl",
 };
}

export async function recordSuccessMetrics(
 rc: ReducedRc,
 status: "success" | "dry-run" | "cancelled",
): Promise<void> {
 const ms = buildSuccessMetrics(rc, status);
 await appendMetricsSnapshot(rc.sessionId, ms);
 if (status === "success" && ms.totalCalls > 0) {
  const providerCacheRate = Math.round(ms.cacheHitRate * 100);
  const promptInput = effectivePromptInputTokens(
   ms.totalInput,
   ms.totalCacheHit,
   ms.totalCacheWrite,
  );
  const inputLabel =
   ms.totalCacheHit > 0
    ? promptInput +
    "t prompt (" +
    ms.totalInput +
    "t new, " +
    ms.totalCacheHit +
    "t cached)"
    : ms.totalInput + "t in";
  rc.notify(
   "Metrics: " +
   ms.totalCalls +
   " calls, " +
   inputLabel +
   ", " +
   ms.totalOutput +
   "t out, provider-cache " +
   providerCacheRate +
   "% (internal phases disabled), " +
   ms.avgLatency +
   "ms avg",
   "info",
  );
 }
}

/**
 * Partial summary that the orchestrator accumulates as steps complete. The
 * failure path uses whatever is present at the moment of the throw.
 */
interface FailureSummaryFields {
 sessionId?: string;
 tier?: string;
 contextPercent?: number;
 toolPercent?: number;
 totalTokens?: number;
 profile: string;
 mode?: CompactionMode;
}

export async function recordFailureMetrics(
 rc: RcBase | ReducedRc,
 err: unknown,
 fields: FailureSummaryFields,
): Promise<void> {
 const failureKind = classifyTelemetryFailure(err, rc.cancellation.timedOut);
 type GateFields = Partial<CompactionYieldEstimate>;
 const gate = err && typeof err === "object" ? (err as GateFields) : null;
 const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
 const softKinds = new Set(["recent-user-turn", "anchor", "topical"]);
 const relaxedSoftBoundaries = Array.isArray(gate?.relaxedSoftBoundaries)
  ? gate.relaxedSoftBoundaries.filter(
   (kind): kind is "recent-user-turn" | "anchor" | "topical" =>
    typeof kind === "string" && softKinds.has(kind),
  )
  : undefined;
 await appendMetricsSnapshot(
  fields.sessionId ?? "unknown",
  {
   runId: rc.runId,
   metricsSchemaVersion: 2,
   version: VERSION,
   failureKind,
   ...runMetrics(rc),
   profile: fields.profile,
   mode: fields.mode,
   tier: fields.tier,
   contextPercent:
    fields.contextPercent != null
     ? Math.round(fields.contextPercent)
     : undefined,
   toolPercent: fields.toolPercent,
   tokensBefore: fields.totalTokens,
   plannedAfterTokens: finite(gate?.plannedAfterTokens),
   plannedSavedTokens: finite(gate?.plannedSavedTokens),
   plannedYield: finite(gate?.plannedYield),
   estimatedAfterTokens: finite(gate?.estimatedAfterTokens),
   estimatedSavedTokens: finite(gate?.estimatedSavedTokens),
   estimatedYield: finite(gate?.estimatedYield),
   retainedTailTokens: finite(gate?.retainedTailTokens),
   summaryTokens: finite(gate?.summaryTokens),
   summaryBudgetTokens: finite(gate?.summaryBudgetTokens),
   targetAfterTokens: finite(gate?.targetAfterTokens),
   relaxedSoftBoundaries,
   hardBoundaryAdjusted:
    typeof gate?.hardBoundaryAdjusted === "boolean"
     ? gate.hardBoundaryAdjusted
     : undefined,
   method: "details" in rc ? rc.details.engine ?? rc.details.method : undefined,
   runType: runType(rc),
   status: rc.cancellation.timedOut ? "timeout" : failureKind === "cancelled" ? "cancelled" : "error",
   fallbackReason: "failure:" + failureKind,
   phaseTimings: rc.phaseTimings,
   durationMs: Date.now() - rc.pipelineStart,
  },
 );
}
