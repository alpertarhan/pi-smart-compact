import { CHARS_PER_TOKEN, TUNING } from "../constants.ts";
import { lruGet, lruSet } from "./lru.ts";
import { getProviderCaps } from "./provider-caps.ts";

type CalibrationBasis = "text" | "request";
type RouteCalibration = Partial<Record<CalibrationBasis, number>> & {
  trend?: { size: number; usage: number; variance: number; covariance: number; slope?: number };
};

/**
 * Bounded per-(provider,model) calibration factors smoothed by EMA.
 * Provider/model tokenization is process-wide knowledge rather than session
 * content, so production runs share one store while tests can inject isolated
 * stores. LRU bounding prevents dynamic route names from growing it forever.
 */
export class TokenCalibrationStore {
  private readonly factors = new Map<string, RouteCalibration>();

  constructor(private readonly maxEntries = 128) {}

  clear(): void { this.factors.clear(); }

  get(provider?: string, model?: string, basis: CalibrationBasis = "text"): number {
    if (!provider) return 1.0;
    const exactKey = calibrationKey(provider, model);
    const exact = lruGet(this.factors, exactKey)?.[basis];
    if (exact !== undefined) return exact;
    // Fall back to the provider-wide bucket so a fresh model still benefits
    // from sibling calibration until it builds up its own samples.
    return lruGet(this.factors, calibrationKey(provider))?.[basis] ?? 1.0;
  }

  // Provider framing is charged once per request, not once per reader message.
  requestTokens(serialized: string, provider: string, model: string): number {
    return estimateTokensAtFactor(serialized, provider, this.get(provider, model, "request"));
  }

  // Only the slope of usage vs. request size belongs to the transcript. Until sizes vary, keep the full price.
  transcriptFactor(provider: string, model: string): number {
    const full = Math.max(1, this.get(provider, model, "request"));
    const slope = this.factors.get(calibrationKey(provider, model))?.trend?.slope;
    return Math.max(1, Math.min(full, slope ?? full));
  }

  calibrate(estimated: number, actual: number, provider?: string, model?: string, basis: CalibrationBasis = "text"): void {
    if (!Number.isFinite(actual) || !Number.isFinite(estimated) || actual <= 0 || estimated <= 0 || !provider) return;
    const key = calibrationKey(provider, model);
    const route = lruGet(this.factors, key) ?? {};
    const prev = route[basis] ?? 1.0;
    // `estimated` already includes the previous factor. Convert the observed
    // actual/estimated correction back into an absolute target factor before
    // EMA smoothing; otherwise repeated calibration converges to sqrt(target).
    const target = prev * actual / estimated;
    const clamped = Math.max(TUNING.CALIBRATION_CLAMP_MIN, Math.min(TUNING.CALIBRATION_CLAMP_MAX, target));
    route[basis] = prev * TUNING.EMA_PREV + clamped * TUNING.EMA_SAMPLE;
    if (basis === "request") {
      // Exponentially weighted regression, using the same decay as the request price.
      const size = estimated / prev;
      const trend = route.trend ??= { size, usage: actual, variance: 0, covariance: 0 };
      const dx = size - trend.size, dy = actual - trend.usage;
      trend.size += TUNING.EMA_SAMPLE * dx;
      trend.usage += TUNING.EMA_SAMPLE * dy;
      trend.variance = TUNING.EMA_PREV * (trend.variance + TUNING.EMA_SAMPLE * dx * dx);
      trend.covariance = TUNING.EMA_PREV * (trend.covariance + TUNING.EMA_SAMPLE * dx * dy);
      // Repeated same-size requests leave only rounding noise, not a new slope.
      if (trend.variance >= 1) trend.slope = trend.covariance > 0 ? trend.covariance / trend.variance : undefined;
    }
    lruSet(this.factors, key, route, Math.max(1, this.maxEntries));
  }

  size(): number { return this.factors.size; }
}

export const _fallbackCalibration = new TokenCalibrationStore();

function calibrationKey(provider: string, model?: string): string {
  return model ? provider + "/" + model : provider + "/*";
}

/** JSON-density tuning knobs (named, not inline magic numbers). */
const JSON_PENALTY = 0.85;
const JSON_DENSITY_THRESHOLD = 0.05;
/** Cap the density scan so a multi-MB conversation serialization can't pause the pipeline. */
const JSON_DENSITY_SCAN_CAP = 8192;

export function estimateTokensAtFactor(text: string, provider: string | undefined, factor: number): number {
  const baseRatio = provider ? getProviderCaps(provider).tokenRatioEstimate : CHARS_PER_TOKEN;
  // Structurally dense text (JSON tool arguments/results, serialized code)
  // tokenizes to more tokens per character. The scan is capped so a multi-MB
  // serialization can't pause the pipeline. Prose inside a JSON message wrapper
  // must stay unaffected: density is measured on content, not the wrapper, so
  // there is deliberately no leading-brace shortcut — every serialized message
  // starts with '{'.
  let jsonPenalty = 1.0;
  if (text.length > 0) {
    const sample = text.length > JSON_DENSITY_SCAN_CAP ? text.slice(0, JSON_DENSITY_SCAN_CAP) : text;
    let structural = 0;
    for (let i = 0; i < sample.length; i++) {
      const c = sample.charCodeAt(i);
      // 34 "  91 [  93 ]  123 {  125 }
      if (c === 34 || c === 91 || c === 93 || c === 123 || c === 125) structural++;
    }
    if (structural / sample.length > JSON_DENSITY_THRESHOLD) jsonPenalty = JSON_PENALTY;
  }
  // Turkish/CE characters tokenize differently (multi-byte in some tokenizers).
  // Scan the same capped sample as the JSON-density check — an uncapped regex
  // over a multi-MB conversation serialization walks the whole string.
  const langSample = text.length > JSON_DENSITY_SCAN_CAP ? text.slice(0, JSON_DENSITY_SCAN_CAP) : text;
  const langPenalty = /[çğıöşüÇĞİÖŞÜ]/.test(langSample) ? 0.9 : 1.0;
  // Denser content means MORE tokens per character, so the density penalties
  // shrink the chars/token ratio — they must not reduce the token count.
  return Math.ceil((text.length / (baseRatio * jsonPenalty * langPenalty)) * factor);
}

export function estimateTokens(text: string, provider?: string, model?: string, calibration = _fallbackCalibration): number {
  return estimateTokensAtFactor(text, provider, calibration.get(provider, model));
}

export function calibrateFromResponse(estimated: number, actual: number, provider?: string, model?: string, calibration = _fallbackCalibration): void {
  calibration.calibrate(estimated, actual, provider, model);
}
