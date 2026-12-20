import type { CompactionMode, CompressionProfile, EffectiveCompactionMode, ProfileConfig } from "../../../shared/src/types.ts";
import { AUTO_TRIGGER_MAX_LLM_CALLS, MODE_FOR_PROFILE, PROFILES, REASONING_OUTPUT_HEADROOM_TOKENS } from "../../../shared/src/constants.ts";

interface ModePolicy {
  profile: CompressionProfile;
  maxLlmCalls: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  targetContextPercent: number;
}

export const MODE_POLICIES: Readonly<Record<EffectiveCompactionMode, ModePolicy>> = {
  fast: {
    profile: "aggressive", maxLlmCalls: 3, maxInputTokens: 100_000, maxOutputTokens: 20_000,
    targetContextPercent: 30,
  },
  balanced: {
    profile: "balanced", maxLlmCalls: 6, maxInputTokens: 200_000, maxOutputTokens: 40_000,
    targetContextPercent: 40,
  },
  thorough: {
    profile: "light", maxLlmCalls: 8, maxInputTokens: 300_000, maxOutputTokens: 80_000,
    targetContextPercent: 50,
  },
};

/** A lowered batch limit is a request to split, even if the one-pass preset would fit. */
export function blockSinglePassLimit(profile: CompressionProfile, cfg: ProfileConfig): number {
  return cfg.batchMaxTokens < PROFILES[profile].batchMaxTokens ? 0 : cfg.singlePassMaxTokens;
}

export function modeFromLegacyProfile(profile?: CompressionProfile): EffectiveCompactionMode {
  return profile && Object.hasOwn(MODE_FOR_PROFILE, profile) ? MODE_FOR_PROFILE[profile] : "balanced";
}

/** Cheap preflight choice: pressure alone picks the mode. */
export function resolveMode(requested: CompactionMode, contextPercent: number): EffectiveCompactionMode {
  if (requested !== "auto") return requested === "aggressive" ? MODE_FOR_PROFILE.aggressive : requested;
  if (contextPercent >= 85 || contextPercent < 70) return "fast";
  return "balanced";
}

export function adaptiveKeepTarget(keepRecentTokens: number, modelContextWindow?: number): number {
  return modelContextWindow
    ? Math.min(keepRecentTokens * 2, Math.max(keepRecentTokens, modelContextWindow * 0.04))
    : keepRecentTokens;
}

export function effectiveBudget(configured: number, modeDefault: number, override?: number): number {
  if (override !== undefined && override > 0) return override;
  if (configured <= 0) return modeDefault;
  return Math.min(configured, modeDefault);
}

/** The call, input and output limits of a run, shared by preparation and auto-mode refinement. */
export function resolveRunBudgets(
  config: { maxLlmCalls: number; maxLlmInputTokens: number },
  mode: EffectiveCompactionMode,
  rc: {
    maxLlmCalls?: number;
    maxLlmInputTokens?: number;
    flags: { autoTriggered?: boolean; skipCompact?: boolean };
    summaryModel: { reasoning?: boolean };
    segModel: { reasoning?: boolean };
  },
): { calls: number; input: number; output: number } {
  const calls = resolveCallBudget(config.maxLlmCalls, mode, rc.maxLlmCalls, rc.flags.autoTriggered && !rc.flags.skipCompact);
  return {
    calls,
    input: effectiveBudget(config.maxLlmInputTokens, MODE_POLICIES[mode].maxInputTokens, rc.maxLlmInputTokens),
    output: resolveOutputBudget(mode, calls, [rc.summaryModel, rc.segModel]),
  };
}

/** Shared by initial preparation and auto-mode refinement. Zero means preset, never unlimited. */
export function resolveCallBudget(configured: number, mode: EffectiveCompactionMode, override?: number, automatic = false): number {
  const budget = effectiveBudget(configured, MODE_POLICIES[mode].maxLlmCalls, override);
  return automatic ? Math.min(budget, AUTO_TRIGGER_MAX_LLM_CALLS) : budget;
}

/** Shared like resolveCallBudget. Any reasoning model on the run's routes (summary, segmentation)
 *  reserves thinking headroom on its calls, so the run budget covers it on every call. */
export function resolveOutputBudget(
  mode: EffectiveCompactionMode,
  callBudget: number,
  models: readonly ({ reasoning?: boolean } | undefined)[],
): number {
  const reasoning = models.some(model => model?.reasoning);
  return MODE_POLICIES[mode].maxOutputTokens + (reasoning ? callBudget * REASONING_OUTPUT_HEADROOM_TOKENS : 0);
}
