/**
 * Token estimation with provider-specific ratios and EMA calibration.
 */

import { isFiniteNumber } from "./type-guards.ts";
export { getProviderCacheCaps, getProviderCaps, outputCeiling } from "./provider-caps.ts";
export { TokenCalibrationStore, calibrateFromResponse, estimateTokens } from "./token-calibration.ts";
export { makeReaderTokenEstimator, makeTokenEstimator, thinkingRetentionKnown, type ReaderIdentity, type TokenEstimator } from "./reader-tokens.ts";

/** Finite context usage percentage; invalid/unknown window metadata is 0%. */
export function safeContextPercent(totalTokens: number | null | undefined, contextWindow: number | null | undefined): number {
  if (!isFiniteNumber(totalTokens) || !isFiniteNumber(contextWindow)) return 0;
  if (totalTokens <= 0 || contextWindow <= 0) return 0;
  return totalTokens / contextWindow * 100;
}

/**
 * Window for automatic trigger/preparation percentages: maxContextTokens when
 * set (>0) and below a valid model window, else the model window unchanged.
 * Hard headroom checks must keep using model.contextWindow.
 */
export function effectiveContextWindow(
  model: { contextWindow: number } | undefined,
  config: { maxContextTokens?: number },
): number | undefined {
  const window = model?.contextWindow;
  const cap = config.maxContextTokens;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return window;
  return typeof cap === "number" && Number.isFinite(cap) && cap > 0 && cap < window ? cap : window;
}
