/**
 * Step 10: record metrics for the run.
 *
 *   - `recordSuccessMetrics` runs after a full pipeline completion.
 *   - `recordFailureMetrics` runs from the orchestrator's catch block, possibly
 *     before stage data exists; missing `fields` fall through to undefined.
 *
 * Writes are append-only and idempotent, and never throw past the cache.ts boundary.
 */

import type { RcBase, StatedRc } from "../run-context.ts";
import type {
 CompactionMode,
 MetricsSnapshot,
 VerificationGap,
 VerificationGateStage,
} from "../../../../shared/src/types.ts";
import type { CompactionYieldEstimate, VerificationGateError } from "../../domain/error-classes.ts";
import { aggregateProviderRoutes } from "../../domain/provider-evaluation.ts";
import { classifyTelemetryFailure, summarySourceOf } from "../../domain/telemetry.ts";
import { engineFields, runCostUsd } from "./engine-metrics.ts";
import { VERSION } from "../../../../shared/src/constants.ts";
import {
 appendMetricsLog,
 appendMetricsSnapshot,
 getMetricsSummary,
 effectivePromptInputTokens,
} from "../../utils/cache.ts";

const KNOWN_VERIFICATION_GAP_KINDS = {
 "missing-section": true,
 "missing-file": true,
 "missing-read-file": true,
 "missing-deleted-file": true,
 "missing-error": true,
 "missing-constraint": true,
 "missing-decision": true,
 "missing-goal": true,
 "missing-prior-goal": true,
 "fabricated-file": true,
 inconsistency: true,
 "missing-open-loops": true,
 "unsupported-claim": true,
} as const satisfies Record<VerificationGap["kind"], true>;

function runType(rc: Pick<RcBase, "flags">): "manual" | "auto" | "tool" {
 return rc.flags.skipCompact
  ? "tool"
  : rc.flags.autoTriggered
   ? "auto"
   : "manual";
}

function providerRoutesWithQuality(rc: StatedRc) {
 const routes = aggregateProviderRoutes(rc.services.metrics.snapshot());
 const synthesisRoutes = routes.filter(
  (route) => route.stage === "synthesize" && route.successes > 0,
 );
 const initialScore = rc.verificationProvenance?.initialScore;
 // A summary partly built by deterministic fallback says nothing about the route's own quality.
 if (
  rc.generationFallbacks?.length ||
  synthesisRoutes.length !== 1 ||
  typeof initialScore !== "number" ||
  !Number.isFinite(initialScore)
 )
  return routes;
 return routes.map((route) =>
  route === synthesisRoutes[0]
   ? {
    ...route,
    qualityScore: Math.max(0, Math.min(100, initialScore)),
    qualityBasis: "pre-repair-verification" as const,
   }
   : route,
 );
}

/** Engine fields of a run, with the cost priced from the run's own usage. */
function engineExtras(rc: RcBase, totals: Parameters<typeof runCostUsd>[0]) {
 const fields = engineFields(
  rc.engineRun,
  rc.services.metrics.snapshot().filter((call) => call.phase === "batch").length,
 );
 if (!fields) return {};
 const modelRegistry = rc.ctx?.modelRegistry;
 const costUsd = runCostUsd(totals, (provider, model) => modelRegistry?.find(provider, model));
 return { ...fields, ...(costUsd !== undefined ? { costUsd } : {}) };
}

export function buildSuccessMetrics(
 rc: StatedRc,
 status: "success" | "dry-run" | "cancelled",
): MetricsSnapshot {
 const ecs = rc.services.extractionCacheStats.snapshot();
 const details = rc.details ?? ({} as StatedRc["details"]);
 return {
  ...getMetricsSummary(rc.services),
  ...engineExtras(rc, { ...getMetricsSummary(rc.services), providerRoutes: aggregateProviderRoutes(rc.services.metrics.snapshot()), provider: rc.summaryModel.provider, model: rc.modelLabel }),
  runId: rc.runId,
  metricsSchemaVersion: 2,
  version: VERSION,
  providerRoutes: providerRoutesWithQuality(rc),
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
  verificationScore: rc.verificationScore,
  verificationGaps: rc.verificationGaps.length,
  initialVerificationScore:
   rc.verificationProvenance?.initialScore ?? rc.verificationScore,
  deterministicPatchCount:
   rc.verificationProvenance?.deterministicPatched.length ?? 0,
  llmPatched: rc.verificationProvenance?.llmPatched ?? false,
  qualityFloorUsed: rc.verificationProvenance?.qualityFloorUsed ?? false,
  remainingVerificationGaps:
   rc.verificationProvenance?.remainingGaps.length ??
   rc.verificationGaps.length,
  verificationGapKinds: Array.from(
   new Set([
    ...(rc.verificationProvenance?.deterministicPatched ?? []).map(
     (gap) => gap.kind,
    ),
    ...(rc.verificationProvenance?.remainingGaps ?? []).map(
     (gap) => gap.kind,
    ),
   ]),
  ),
  method: rc.methodForMetrics,
  // The block engine states its own source: a notes-only handoff is a fallback whatever the method says.
  summarySource: details.engine ? details.summarySource : summarySourceOf({
   method: rc.methodForMetrics,
   qualityFloorUsed: rc.verificationProvenance?.qualityFloorUsed,
  }),
  ...(rc.failureKind ? { failureKind: rc.failureKind } : {}),
  generationFallbacks: rc.generationFallbacks?.length ? [...rc.generationFallbacks] : undefined,
  model: rc.modelLabel,
  provider: rc.summaryModel.provider,
  runType: runType(rc),
  status,
  phaseTimings: rc.phaseTimings,
  durationMs: Date.now() - rc.pipelineStart,
  extractionCacheHits: ecs.hits,
  extractionCacheMisses: ecs.misses,
  extractionCacheHitRate: ecs.hitRate,
  extractionCacheMissReason: rc.extractionCacheMissReason,
  fallbackReason: rc.services.budget.reason()
   ? "budget-" + rc.services.budget.reason()
   : undefined,
  redactions: rc.services.scrubber.count(),
 };
}

export async function recordSuccessMetrics(
 rc: StatedRc,
 status: "success" | "dry-run" | "cancelled",
): Promise<void> {
 await appendMetricsSnapshot(rc.sessionId, buildSuccessMetrics(rc, status));
 const ecs = rc.services.extractionCacheStats.snapshot();
 const ms = getMetricsSummary(rc.services);
 if (status === "success" && ms.totalCalls > 0) {
  const providerCacheRate = Math.round(ms.cacheHitRate * 100);
  const extractionCacheRate = Math.round(ecs.hitRate * 100);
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
   "% (internal phases disabled), extraction-cache " +
   extractionCacheRate +
   "%, " +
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
 methodForMetrics?: string;
 profile: string;
 mode?: CompactionMode;
}

export async function recordFailureMetrics(
 rc: RcBase | StatedRc,
 err: unknown,
 fields: FailureSummaryFields,
): Promise<void> {
 const failureKind = classifyTelemetryFailure(err, rc.cancellation.timedOut);
 type GateFields = Partial<
  CompactionYieldEstimate &
   Pick<
    VerificationGateError,
    "score" | "initialScore" | "gapKinds" | "stage" | "gapCount"
   >
 >;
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
 const gapKinds = Array.isArray(gate?.gapKinds)
  ? gate.gapKinds.filter(
   (kind): kind is VerificationGap["kind"] =>
    typeof kind === "string" &&
    Object.hasOwn(KNOWN_VERIFICATION_GAP_KINDS, kind),
  )
  : undefined;
 const verificationStage: VerificationGateStage | undefined =
  gate?.stage === "post-synthesis" || gate?.stage === "post-state"
   ? gate.stage
   : undefined;
 const verificationScore =
  typeof gate?.score === "number" && Number.isFinite(gate.score)
   ? gate.score
   : undefined;
 const initialVerificationScore =
  typeof gate?.initialScore === "number" && Number.isFinite(gate.initialScore)
   ? gate.initialScore
   : undefined;
 const verificationGaps =
  typeof gate?.gapCount === "number" &&
   Number.isInteger(gate.gapCount) &&
   gate.gapCount >= 0
   ? gate.gapCount
   : undefined;
 await appendMetricsLog(
  fields.sessionId ?? "unknown",
  {
   runId: rc.runId,
   metricsSchemaVersion: 2,
   version: VERSION,
   failureKind,
   providerRoutes: aggregateProviderRoutes(rc.services.metrics.snapshot()),
   ...engineExtras(rc, { ...getMetricsSummary(rc.services), providerRoutes: aggregateProviderRoutes(rc.services.metrics.snapshot()) }),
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
   method: fields.methodForMetrics,
   model: rc.modelLabel,
   provider: rc.summaryModel.provider,
   runType: runType(rc),
   status: rc.cancellation.timedOut ? "timeout" : failureKind === "cancelled" ? "cancelled" : "error",
   fallbackReason: "failure:" + failureKind,
   verificationScore,
   initialVerificationScore,
   verificationGaps,
   remainingVerificationGaps: verificationGaps,
   verificationGapKinds: gapKinds,
   verificationStage,
   phaseTimings: rc.phaseTimings,
   durationMs: Date.now() - rc.pipelineStart,
  },
  rc.services,
 );
}
