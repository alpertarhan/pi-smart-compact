/**
 * Shared error classes for the compaction/session split (seam-prep #2).
 * Leaf module: only imports types + constants. Old locations keep
 * re-exporting these classes with identical names/messages so instanceof
 * identity stays single across packages.
 */

import type { LLMCallMetric } from "../../../shared/src/types.ts";

type RelaxedSoftBoundary = "recent-user-turn" | "anchor" | "topical";

export interface CompactionYieldEstimate {
  plannedAfterTokens: number;
  plannedSavedTokens: number;
  plannedYield: number;
  estimatedAfterTokens: number;
  estimatedSavedTokens: number;
  estimatedYield: number;
  retainedTailTokens: number;
  summaryTokens: number;
  summaryBudgetTokens: number;
  targetAfterTokens: number;
  relaxedSoftBoundaries: RelaxedSoftBoundary[];
  hardBoundaryAdjusted: boolean;
}

/** Content-free failure raised before any compaction side effect. */
export class YieldGateError extends Error implements CompactionYieldEstimate {
  readonly name = "YieldGateError";

  constructor(public readonly reason: "target-miss" | "insufficient-saving", estimate: CompactionYieldEstimate) {
    super(reason === "target-miss"
      ? "Final summary estimate misses the planned compaction target"
      : "Final summary estimate does not meet the minimum saving policy");
    Object.assign(this, estimate);
  }

  plannedAfterTokens!: number;
  plannedSavedTokens!: number;
  plannedYield!: number;
  estimatedAfterTokens!: number;
  estimatedSavedTokens!: number;
  estimatedYield!: number;
  retainedTailTokens!: number;
  summaryTokens!: number;
  summaryBudgetTokens!: number;
  targetAfterTokens!: number;
  relaxedSoftBoundaries!: CompactionYieldEstimate["relaxedSoftBoundaries"];
  hardBoundaryAdjusted!: boolean;
}

export class ModelCapacityError extends Error {
  constructor(readonly phase: LLMCallMetric["phase"], reason: string) {
    super(reason);
    this.name = "ModelCapacityError";
  }
}
