/** Content-free metrics fields of a block engine run (spec 9.1), built from counters kept in memory on the rc. */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactMetricsEntry, MetricsSnapshot } from "../../../../shared/src/types.ts";
import type { EngineCounters } from "../../engine/run.ts";
import { compactionUsage } from "../../domain/compaction-usage.ts";

/** What runBlockStep leaves on the rc; never persisted. */
export interface EngineRunInfo {
 counters?: EngineCounters;
 proseUnverified?: number;
}

type EngineFields = Pick<CompactMetricsEntry, "engine" | "engineRung" | "mapCalls" | "mapFallbacks" | "parseFailures" | "opsApplied" | "opsRejected" | "literalsRejected" | "autoClosed" | "reopened" | "proseUnverified" | "costUsd" | "harm">;

/** Path or command tokens marked in the rendered summary; the anchor and auto-close notes carry the same label and are not tokens. */
export function countProseUnverified(summary: string): number {
 return summary.match(/(?<!Anchors|success) \(unverified\)/g)?.length ?? 0;
}

export function engineFields(info: EngineRunInfo | undefined, batchCalls: number): EngineFields | undefined {
 if (!info) return undefined;
 const { counters } = info;
 if (!counters) return { engine: "block/1", ...(batchCalls ? { mapCalls: batchCalls } : {}) };
 const { ops, literals } = counters;
 const harm: Record<string, number> = {
  "literalsRejected.no-source": literals.rejectedNoSource,
  "literalsRejected.empty": literals.rejectedEmpty,
  literalsWholeMessage: literals.wholeMessage,
  literalNearMisses: literals.nearMisses,
  literalsRedacted: literals.redacted,
  constraintsLostToLiteral: literals.constraintsLost,
  danglingEv: counters.danglingEv,
  ...(ops ? {
   validOpsDiscarded: ops.validOpsDiscarded,
   opsInvalid: ops.opsInvalid,
   opsSkipped: ops.opsSkipped,
   closeOpsRejectedNoEvidence: ops.closeOpsRejectedNoEvidence,
   supersedeOpsRejected: ops.supersedeOpsRejected,
   textOnlyConstraintOpsRejected: ops.textOnlyConstraintOpsRejected,
   "peerOpsRejected.origin-change": ops.originChangeOpsRejected,
   "peerOpsRejected.authority": ops.peerAuthorityOpsRejected,
  } : {}),
 };
 return {
  engine: "block/1", engineRung: counters.rung, mapCalls: counters.mapCalls, mapFallbacks: counters.mapFallbacks,
  parseFailures: counters.parseFailures, autoClosed: counters.autoClosed, reopened: counters.reopened,
  literalsRejected: literals.rejectedNoSource + literals.rejectedEmpty,
  ...(ops ? { opsApplied: ops.opsApplied, opsRejected: ops.opsRejected } : {}),
  ...(info.proseUnverified !== undefined ? { proseUnverified: info.proseUnverified } : {}),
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
