/**
 * Shared error classes for the compaction/session split (seam-prep #2).
 * Leaf module: only imports types + constants. Old locations keep
 * re-exporting these classes with identical names/messages so instanceof
 * identity stays single across packages.
 */

import type { LLMCallMetric, VerificationGap, VerificationGateStage, VerificationResult } from "../../packages/shared/src/types.ts";
import { TRUNC } from "../../packages/shared/src/constants.ts";
import { canonicalHeading } from "../../packages/shared/src/domain/summary-schema.ts";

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

export function formatVerificationGap(gap: VerificationGap): string {
 switch (gap.kind) {
  case "missing-section":
   return "Missing section: " + canonicalHeading(gap.section);
  case "missing-file":
   return "Missing modified file: " + gap.path;
  case "missing-read-file":
   return "Missing read file: " + gap.path;
  case "missing-deleted-file":
   return "Missing deleted file: " + gap.path;
  case "missing-error":
   return (
    (gap.resolved ? "Missing resolved error history: " : "Missing error: ") +
    gap.message.slice(0, TRUNC.SNIPPET)
   );
  case "missing-constraint":
   return "Missing constraint: " + gap.text.slice(0, TRUNC.TOPIC_LABEL) + (gap.origin ? " [" + gap.origin + "]" : "");
  case "missing-decision":
   return (
    "Missing decision: " +
    gap.summary.slice(0, TRUNC.TOPIC_LABEL) +
    (gap.answer ? " \u2192 " + gap.answer.slice(0, TRUNC.TOPIC_LABEL) : "")
   );
  case "missing-goal":
   return "Main goal may be missing from summary";
  case "missing-prior-goal":
   return "Historical prior goal missing from fallback Goal section";
  case "fabricated-file":
   return "Potentially fabricated file: " + gap.ref;
  case "inconsistency":
   return "Inconsistency: " + gap.detail;
  case "missing-open-loops":
   return (
    "Missing Open Loops section despite " +
    gap.unresolvedCount +
    " unresolved errors"
   );
  case "unsupported-claim":
   return "Unsupported outcome claim: " + gap.claim.slice(0, TRUNC.SNIPPET);
 }
}

export function verificationFailureMessage(
 result: VerificationResult,
): string | null {
 if (result.ok) return null;
 const findings = result.gaps
  .slice(0, 3)
  .map((gap) => formatVerificationGap(gap).replace(/\s+/g, " ").slice(0, 160))
  .join("; ");
 return (
  "Verification gate rejected summary (" +
  result.score +
  "/100, " +
  result.gaps.length +
  (result.gaps.length === 1 ? " unresolved gap)" : " unresolved gaps)") +
  (findings ? ": " + findings : "")
 );
}
