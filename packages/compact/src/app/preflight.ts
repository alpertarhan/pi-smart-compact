import { contextUsage, createUsagePricing, estimateReaderMessageTokens } from "./context-usage.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { PROFILES } from "../../../shared/src/constants.ts";
import type {
  CompactConfig,
  EffectiveCompactionMode,
  ProfileConfig,
  ProviderCapabilities,
  SessionMessageEntry,
} from "../../../shared/src/types.ts";
import { computeToolCharPercentage } from "../utils/helpers.ts";
import {
  getProviderCaps,
  makeTokenEstimator,
  safeContextPercent,
  type TokenCalibrationStore,
  type TokenEstimator,
} from "../../../shared/src/utils/tokens.ts";
import { MODE_POLICIES } from "./mode-policy.ts";
import { contextMessageEntries } from "../infra/ai-messages.ts";
import type { CompactionWindowPlan } from "./run-context.ts";
import {
  estimateFinalSummaryAllowance,
  planCompactionWindow,
} from "./steps/window.ts";

interface PreparedPreflightProfile {
  profileCfg: ProfileConfig;
  estimator: TokenEstimator;
  providerCaps: ProviderCapabilities;
}

/** Shared deterministic preparation used by both the preview and the real run. */
export function preparePreflightProfile(input: {
  summaryModel: Model<Api>;
  mode: EffectiveCompactionMode;
  tokenCalibration: TokenCalibrationStore;
  config: CompactConfig;
}): PreparedPreflightProfile {
  const config = input.config;
  const profile = MODE_POLICIES[input.mode].profile;
  const profileCfg = {
    ...PROFILES[profile],
    ...(config.profiles?.[profile] ?? {}),
  };
  return {
    profileCfg,
    estimator: makeTokenEstimator(
      input.summaryModel.provider,
      input.summaryModel.id,
      input.tokenCalibration,
    ),
    providerCaps: getProviderCaps(input.summaryModel.provider),
  };
}

interface ManualPreflightContext {
  branch: unknown[];
  msgs: SessionMessageEntry[];
  messageTokens: number[];
  /** Reader-domain estimator for the ACTIVE model; summaries keep their own domain. */
  readerEstimator: TokenEstimator;
  totalTokens: number;
  modelContextWindow?: number;
  contextPercent: number;
  toolPercent: number;
}

/** Mode-independent session scan shared by all three preview plans. */
export function prepareManualPreflightContext(
  ctx: ExtensionContext,
  summaryModel: Model<Api>,
  tokenCalibration: TokenCalibrationStore,
): ManualPreflightContext {
  const branch = ctx.sessionManager.getBranch();
  const msgs = contextMessageEntries(branch);
  // Run-scoped pricing snapshot: the basis reprices a stale cross-model
  // measurement in the ACTIVE reader's domain, never the summarizer's.
  const usagePricing = createUsagePricing(
    ctx.model
      ? { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api, input: ctx.model.input }
      : { provider: summaryModel.provider, id: summaryModel.id, api: summaryModel.api, input: summaryModel.input },
    tokenCalibration,
  );
  const totalTokens = contextUsage(ctx, usagePricing)?.tokens ?? 0;
  const modelContextWindow = ctx.model?.contextWindow;
  const readerEstimator = ctx.model
    ? usagePricing.estimate
    : makeTokenEstimator(summaryModel.provider, summaryModel.id, tokenCalibration);
  return {
    branch,
    msgs,
    messageTokens: estimateReaderMessageTokens(readerEstimator, msgs),
    readerEstimator,
    totalTokens,
    modelContextWindow,
    contextPercent: safeContextPercent(totalTokens, modelContextWindow),
    toolPercent: computeToolCharPercentage(msgs),
  };
}

export function planManualPreflight(
  shared: ManualPreflightContext,
  mode: EffectiveCompactionMode,
  prepared: PreparedPreflightProfile,
): CompactionWindowPlan | null {
  const { branch, msgs, messageTokens, totalTokens, modelContextWindow } = shared;
  return msgs.length < 3 ? null : planCompactionWindow({
    msgs,
    branch,
    messageTokens,
    totalTokens,
    modelContextWindow,
    mode,
    profileCfg: prepared.profileCfg,
    force: true,
    finalSummaryAllowanceTokens: estimateFinalSummaryAllowance(
      prepared.profileCfg,
      shared.readerEstimator,
      prepared.providerCaps,
    ),
  });
}
