/**
 * Step 1: prepare a run (`RcBase` → `PreparedRc`). Credentials are resolved
 * later by `resolveStageAuth()`, right before each stage's first network call.
 */

import type { RcBase, PreparedRc } from "../run-context.ts";
import { advance } from "../run-context.ts";
import { resolveRunBudgets } from "../mode-policy.ts";
import { DEFAULT_CONFIG } from "../../../packages/shared/src/constants.ts";
import { getProviderCaps, makeReaderTokenEstimator } from "../../../packages/shared/src/utils/tokens.ts";
import { loadConfig } from "../../../packages/shared/src/utils/config.ts";
import { preparePreflightProfile } from "../preflight.ts";
import { createUsagePricing } from "../context-usage.ts";
import { readerSignature } from "../pending-slot.ts";
import * as log from "../../../packages/shared/src/utils/logger.ts";
import { SecretScrubber } from "../../../packages/shared/src/domain/scrub.ts";
import { BudgetGuard } from "../../infra/services.ts";

export async function prepareRun(rc: RcBase): Promise<PreparedRc> {
 const config = rc.config ?? loadConfig();
 const { profileCfg, estimator, adapted, damageMedian } =
  preparePreflightProfile({
   cwd: rc.ctx.cwd,
   summaryModel: rc.summaryModel,
   mode: rc.mode,
   tokenCalibration: rc.services.tokenCalibration,
   config,
  });
 if (adapted) {
  rc.notify(
   "Adaptive damage policy: median " +
   damageMedian +
   "/100 — preserving more recent context",
   "info",
  );
 }
 const providerCaps = getProviderCaps(rc.summaryModel.provider);
 // Reader-domain pricing for everything the ACTIVE model replays: the window
 // walk, the native split, and the final-yield check. Summary requests keep
 // rc.estimator (the summarizer's own domain).
 const readerEstimator = rc.ctx.model
  ? makeReaderTokenEstimator(
    { provider: rc.ctx.model.provider, id: rc.ctx.model.id, api: rc.ctx.model.api, input: rc.ctx.model.input },
    rc.services.tokenCalibration,
   )
  : estimator;
 const usagePricing = createUsagePricing(
  rc.ctx.model
   ? { provider: rc.ctx.model.provider, id: rc.ctx.model.id, api: rc.ctx.model.api, input: rc.ctx.model.input }
   : { provider: rc.summaryModel.provider, id: rc.summaryModel.id, api: rc.summaryModel.api, input: rc.summaryModel.input },
  rc.services.tokenCalibration,
 );
 rc.services.thinkingLevels = {
  summaryThinkingLevel: config.summaryThinkingLevel,
  segmentationThinkingLevel: config.segmentationThinkingLevel,
 };
 rc.services.codexWatchdogMs =
  config.codexMaxCallMs ?? DEFAULT_CONFIG.codexMaxCallMs;
 rc.services.scrubber = new SecretScrubber(
  config.scrubSecrets,
  config.scrubPii,
 );
 if (config.maxLatencyMs > 0) {
  rc.timeoutMs =
   rc.timeoutMs > 0
    ? Math.min(rc.timeoutMs, config.maxLatencyMs)
    : config.maxLatencyMs;
 }
 const budgets = resolveRunBudgets(config, rc.mode, rc);
 rc.services.budget = new BudgetGuard(
  budgets.calls,
  rc.timeoutMs,
  rc.services.clock,
  budgets.input,
  budgets.output,
 );

 if (rc.timeoutMs > 0) {
  rc.cancellation.timeoutId = setTimeout(() => {
   rc.cancellation.timedOut = true;
   rc.cancellation.controller.abort();
   rc.notify(
    "Smart compact exceeded " +
    rc.timeoutMs +
    "ms; stopped without applying a Smart Compact summary. Review the latency budget or retry when ready.",
    "warning",
   );
  }, rc.timeoutMs);
 }

 log.debug("prepareRun: profile=" + rc.profile + " model=" + rc.modelLabel);

 // Mutate in place; advance() checks the stage fields before typing the result.
 Object.assign(rc, {
  readerSignature: readerSignature(rc.ctx),
  config,
  profileCfg,
  providerCaps,
  estimator,
  readerEstimator,
  usagePricing,
  adapted,
 });
 return advance<RcBase, PreparedRc>(rc, "_prepared");
}
