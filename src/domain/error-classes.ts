/**
 * Shared error classes for the compaction/session split (seam-prep #2).
 * Leaf module: only imports types + constants. Old locations keep
 * re-exporting these classes with identical names/messages so instanceof
 * identity stays single across packages.
 */

import type { LLMCallMetric, VerificationGap, VerificationGateStage, VerificationResult } from "../types.ts";

export type RelaxedSoftBoundary = "recent-user-turn" | "anchor" | "topical";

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

function verificationFailureMessage(result: VerificationResult): string | null {
  return result.gaps?.length
    ? [
        "Verification gate rejected summary",
        result.score + "/100, " +
        result.gaps.length +
        (result.gaps.length === 1 ? " unresolved gap)" : " unresolved gaps)"),
      ].filter(Boolean).join(" ")
    : null;
}

/** Content-free diagnostics survive the throw without leaking evidence to telemetry. */
export class VerificationGateError extends Error {
  readonly score: number;
  readonly initialScore: number;
  readonly gapKinds: VerificationGap["kind"][];
  readonly stage: VerificationGateStage;
  readonly gapCount: number;

  constructor(
    result: VerificationResult,
    initialScore: number,
    stage: VerificationGateStage,
  ) {
    super(
      verificationFailureMessage(result) ?? "Verification gate rejected summary",
    );
    this.name = "VerificationGateError";
    this.score = result.score;
    this.initialScore = initialScore;
    this.stage = stage;
    this.gapKinds = Array.from(new Set(result.gaps.map((gap) => gap.kind)));
    this.gapCount = result.gaps.length;
  }
}
