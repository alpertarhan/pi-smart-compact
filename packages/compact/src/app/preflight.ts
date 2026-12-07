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
  makeReaderTokenEstimator,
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

export interface ManualPreflight {
  mode: EffectiveCompactionMode;
  plan: CompactionWindowPlan | null;
  reason: CompactionWindowPlan["reason"] | "not-enough-messages";
  profileCfg: ProfileConfig;
  totalTokens: number;
  rawEstimatedMessageTokens: number;
  estimatorScale: number;
  contextWindowTokens: number;
  contextPercent: number;
  toolPercent: number;
  overflowedContext: boolean;
}

interface ManualPreflightContext {
  branch: unknown[];
  msgs: SessionMessageEntry[];
  messageTokens: number[];
  /** Reader-domain estimator for the ACTIVE model; summaries keep their own domain. */
  readerEstimator: TokenEstimator;
  totalTokens: number;
  rawEstimatedMessageTokens: number;
  modelContextWindow?: number;
  contextWindowTokens: number;
  contextPercent: number;
  toolPercent: number;
  overflowedContext: boolean;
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
  const contextWindowTokens =
    Number.isFinite(modelContextWindow) && (modelContextWindow ?? 0) > 0
      ? (modelContextWindow as number)
      : 0;
  const contextPercent = safeContextPercent(totalTokens, modelContextWindow);
  const toolPercent = computeToolCharPercentage(msgs);
  const overflowedContext =
    contextWindowTokens > 0 && totalTokens > contextWindowTokens;
  const estimator = makeTokenEstimator(
    summaryModel.provider,
    summaryModel.id,
    tokenCalibration,
  );
  // The window plan describes the ACTIVE model's replay, not the summarizer's.
  const readerEstimator = ctx.model
    ? makeReaderTokenEstimator(
      { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api, input: ctx.model.input },
      tokenCalibration,
    )
    : estimator;
  const messageTokens = estimateReaderMessageTokens(readerEstimator, msgs);
  return {
    branch,
    msgs,
    messageTokens,
    readerEstimator,
    totalTokens,
    rawEstimatedMessageTokens: messageTokens.reduce(
      (sum, tokens) => sum + tokens,
      0,
    ),
    modelContextWindow,
    contextWindowTokens,
    contextPercent,
    toolPercent,
    overflowedContext,
  };
}

export function planManualPreflight(
  ctx: ExtensionContext,
  summaryModel: Model<Api>,
  mode: EffectiveCompactionMode,
  tokenCalibration: TokenCalibrationStore,
  config: CompactConfig,
  shared: ManualPreflightContext = prepareManualPreflightContext(
    ctx,
    summaryModel,
    tokenCalibration,
  ),
): ManualPreflight {
  const prepared = preparePreflightProfile({
    summaryModel,
    mode,
    tokenCalibration,
    config,
  });
  const {
    branch,
    msgs,
    messageTokens,
    totalTokens,
    rawEstimatedMessageTokens,
    modelContextWindow,
    contextWindowTokens,
    contextPercent,
    toolPercent,
    overflowedContext,
  } = shared;
  if (msgs.length < 3) {
    return {
      mode,
      plan: null,
      reason: "not-enough-messages",
      profileCfg: prepared.profileCfg,
      totalTokens,
      rawEstimatedMessageTokens,
      estimatorScale: 1,
      contextWindowTokens,
      contextPercent,
      toolPercent,
      overflowedContext,
    };
  }
  const plan = planCompactionWindow({
    msgs,
    branch: branch as unknown[],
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
  const normalizedMessages = plan.compactTokens + plan.retainedTokens;
  return {
    mode,
    plan,
    reason: plan.reason,
    profileCfg: prepared.profileCfg,
    totalTokens,
    rawEstimatedMessageTokens,
    estimatorScale:
      rawEstimatedMessageTokens > 0
        ? normalizedMessages / rawEstimatedMessageTokens
        : 1,
    contextWindowTokens,
    contextPercent,
    toolPercent,
    overflowedContext,
  };
}
