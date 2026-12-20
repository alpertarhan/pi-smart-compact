/** Content-free metrics fields of a block engine run (spec 9.1), built from counters kept in memory on the rc. */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactMetricsEntry, MetricsSnapshot } from "../../../../shared/src/types.ts";
import type { EngineCounters } from "../../engine/run.ts";
import { compactionUsage } from "../../domain/compaction-usage.ts";
import { BLOCK_ENGINE_ID } from "../../../../shared/src/constants.ts";

/** What runBlockStep leaves on the rc; never persisted. */
export interface EngineRunInfo {
 baseEntryId?: string | null;
 counters?: EngineCounters;
}

type EngineFields = Pick<CompactMetricsEntry, "engine" | "engineRung" | "mapCalls" | "mapFallbacks" | "basesSkipped" | "mapsSkipped" | "peerAnswered" | "peerOpenOver2" | "parseFailures" | "opsApplied" | "opsRejected" | "literalsRejected" | "autoClosed" | "reopened" | "proseUnverified" | "costUsd" | "harm" | "mapInputTokens">;


export function engineFields(info: EngineRunInfo | undefined, batchCalls: number): EngineFields | undefined {
 if (!info) return undefined;
 const { counters } = info;
 if (!counters) return { engine: BLOCK_ENGINE_ID, ...(batchCalls ? { mapCalls: batchCalls } : {}) };
 const { ops, literals } = counters;
 const harm: Record<string, number> = {
  "literalsRejected.no-source": literals.rejectedNoSource,
  "literalsRejected.empty": literals.rejectedEmpty,
  literalsWholeMessage: literals.wholeMessage,
  literalNearMisses: literals.nearMisses,
  literalsRedacted: literals.redacted,
  constraintsLostToLiteral: literals.constraintsLost,
  literalsMalformed: literals.malformed,
  danglingEv: counters.danglingEv,
  neverClosedIssues: counters.neverClosedIssues, freeFormIssuesCarried2: counters.freeFormIssuesCarried2,
  ...Object.fromEntries(Object.entries(counters.customOmitted).map(([type, count]) => ["customOmitted." + type, count])),
  ...(ops ? {
   validOpsDiscarded: ops.validOpsDiscarded,
   opsInvalid: ops.opsInvalid,
   opsSkipped: ops.opsSkipped,
   closeOpsRejectedNoEvidence: ops.closeOpsRejectedNoEvidence,
   supersedeOpsRejected: ops.supersedeOpsRejected,
   userDecisionOpsRejected: ops.userDecisionOpsRejected,
   textOnlyConstraintOpsRejected: ops.textOnlyConstraintOpsRejected,
   "peerOpsRejected.origin-change": ops.originChangeOpsRejected,
   "peerOpsRejected.authority": ops.peerAuthorityOpsRejected,
  } : {}),
 };
 return {
  engine: BLOCK_ENGINE_ID, engineRung: counters.rung, mapCalls: counters.mapCalls, mapFallbacks: counters.mapFallbacks,
  basesSkipped: counters.basesSkipped, mapsSkipped: counters.mapsSkipped, peerAnswered: counters.peerAnswered, peerOpenOver2: counters.peerOpenOver2,
  parseFailures: counters.parseFailures, autoClosed: counters.autoClosed, reopened: counters.reopened,
  literalsRejected: literals.rejectedNoSource + literals.rejectedEmpty,
  ...(ops ? { opsApplied: ops.opsApplied, opsRejected: ops.opsRejected } : {}),
  mapInputTokens: counters.mapInputTokens, proseUnverified: counters.proseUnverified,
  harm,
 };
}

/** Total cost of the run, only when every route has a reported usage, an API bill and a priced model. */
export function runCostUsd(
 snapshot: Pick<MetricsSnapshot, "totalCalls" | "totalInput" | "totalOutput" | "totalCacheHit" | "totalCacheWrite" | "providerRoutes" | "provider" | "model">,
 resolve: (provider: string, model: string) => Model<Api> | undefined,
): number | undefined {
 try {
  const routes = snapshot.providerRoutes ?? [];
  if (!routes.length || routes.some((route) => route.billing === "subscription" || !resolve(route.provider, route.model))) return undefined;
  return compactionUsage(snapshot, resolve)?.cost.total;
 } catch {
  return undefined;
 }
}
