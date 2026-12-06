import { ESTIMATOR_ROUNDING_TOLERANCE_TOKENS, MIN_COMPACTION_SAVING_RATIO, YIELD_TARGET_TOLERANCE_RATIO } from "../constants.ts";
import { YieldGateError, type CompactionYieldEstimate } from "./error-classes.ts";
import type { CompactionWindowPlan } from "../app/run-context.ts";


export { YieldGateError, type CompactionYieldEstimate } from "./error-classes.ts";
/**
 * A summary a few percent over the planned target still frees most of the
 * context; rejecting it discards the run while the context keeps growing.
 */
export function exceedsYieldTarget(afterTokens: number, targetAfterTokens: number): boolean {
  return afterTokens > targetAfterTokens + Math.max(
    ESTIMATOR_ROUNDING_TOLERANCE_TOKENS,
    Math.floor(targetAfterTokens * YIELD_TARGET_TOLERANCE_RATIO),
  );
}

export function verifyCompactionYield(
  totalTokens: number,
  summaryTokens: number,
  plan: CompactionWindowPlan,
): CompactionYieldEstimate {
  const estimatedAfterTokens = plan.fixedContextTokens + plan.retainedTokens + summaryTokens;
  const estimatedSavedTokens = Math.max(0, totalTokens - estimatedAfterTokens);
  const estimatedYield = totalTokens > 0 ? estimatedSavedTokens / totalTokens : 0;
  const estimate: CompactionYieldEstimate = {
    plannedAfterTokens: plan.projectedAfterTokens,
    plannedSavedTokens: plan.projectedSavedTokens,
    plannedYield: plan.projectedYield,
    estimatedAfterTokens,
    estimatedSavedTokens,
    estimatedYield,
    retainedTailTokens: plan.retainedTokens,
    summaryTokens,
    summaryBudgetTokens: plan.summaryBudgetTokens,
    targetAfterTokens: plan.targetAfterTokens,
    relaxedSoftBoundaries: plan.relaxedSoftBoundaries,
    hardBoundaryAdjusted: plan.hardBoundaryAdjusted,
  };
  if (exceedsYieldTarget(estimatedAfterTokens, plan.targetAfterTokens)) {
    throw new YieldGateError("target-miss", estimate);
  }
  if (estimatedYield < MIN_COMPACTION_SAVING_RATIO) {
    throw new YieldGateError("insufficient-saving", estimate);
  }
  return estimate;
}
