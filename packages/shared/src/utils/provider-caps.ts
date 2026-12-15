import type { Api, Model } from "@earendil-works/pi-ai";
import { REASONING_OUTPUT_HEADROOM_TOKENS } from "../constants.ts";
import type { ProviderCacheCaps, ProviderCapabilities } from "../types.ts";

const PROVIDER_MAP: Record<string, ProviderCapabilities> = {
  // ── Anthropic family ──
  // Explicit per-message breakpoints, 5m/1h TTLs; 1h writes cost 2x base
  // input, reads 0.1x (newer models lower). TTL is measured from request start.
  "zai-anthropic": {
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.5, concurrencyLimit: 3,
    cacheStrategy: "anthropic", timeoutMultiplier: 1.2, singlePassTokenMultiplier: 1.0,
    // No documented marker contract for this Anthropic-compatible route;
    // implicit keeps anchor-cache rewriting active until verified.
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.2 },
  },
  // Moonshot documents a top-level cache_control field for the
  // Anthropic-compatible endpoint and that message-level markers are ignored.
  "kimi-coding": {
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.5, concurrencyLimit: 2,
    cacheStrategy: "anthropic", timeoutMultiplier: 1.5, singlePassTokenMultiplier: 0.95,
    cacheControl: { level: "explicit-toplevel", ttlOptionsMs: [300_000, 3_600_000], writeMultiplier: 2, readMultiplier: 0.1 },
  },
  "anthropic": {
    maxOutputTokens: 8192, supportsTools: true,
    tokenRatioEstimate: 3.5, concurrencyLimit: 3,
    cacheStrategy: "anthropic", timeoutMultiplier: 1.2, singlePassTokenMultiplier: 1.0,
    cacheControl: { level: "explicit-message", ttlOptionsMs: [300_000, 3_600_000], writeMultiplier: 2, readMultiplier: 0.1 },
  },
  // ── OpenAI family ──
  // Implicit caching by default; GPT-5.6+ adds explicit breakpoints on newer
  // request shapes. prompt_cache_key improves routing stickiness.
  "openai": {
    maxOutputTokens: 16384, supportsTools: true,
    tokenRatioEstimate: 4.0, concurrencyLimit: 5,
    cacheStrategy: "openai", timeoutMultiplier: 1.0, singlePassTokenMultiplier: 1.15,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.25 },
  },
  // ── Google family ──
  // Implicit caching is default on 2.5+; explicit cachedContents is a separate
  // server resource, not a wire-level TTL control.
  "google": {
    maxOutputTokens: 8192, supportsTools: true,
    tokenRatioEstimate: 3.8, concurrencyLimit: 3,
    cacheStrategy: "openai", timeoutMultiplier: 1.15, singlePassTokenMultiplier: 1.1,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.25 },
  },
  // ── DeepSeek family ──
  // Automatic disk caching; best-effort hits, entries cleared after hours to
  // days. No developer control surface documented.
  "deepseek": {
    maxOutputTokens: 8192, supportsTools: true,
    tokenRatioEstimate: 3.6, concurrencyLimit: 2,
    cacheStrategy: "none", timeoutMultiplier: 1.5, singlePassTokenMultiplier: 0.85,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.1 },
  },
  // ── MiniMax family ──
  // Passive caching (M3); explicit cache_control exists only on M2.x via the
  // Anthropic-compatible API. Hit price is ~0.2x input.
  "minimax": {
    // 4096 cut the 6000-token balanced summary budget; M2.7/M3 allow 131k+.
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.8, concurrencyLimit: 2,
    cacheStrategy: "anthropic", timeoutMultiplier: 1.6, singlePassTokenMultiplier: 0.8,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.2 },
  },
  // ── Xiaomi family ──
  "xiaomi-token-plan": {
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.3, concurrencyLimit: 2,
    cacheStrategy: "openai", timeoutMultiplier: 1.35, singlePassTokenMultiplier: 0.9,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 1 },
  },
  "xiaomi-mimo": {
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.3, concurrencyLimit: 2,
    cacheStrategy: "anthropic", timeoutMultiplier: 1.35, singlePassTokenMultiplier: 0.9,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 1 },
  },
  // ── CrofAI family ──
  "crofai": {
    maxOutputTokens: 8192, supportsTools: "probe",
    tokenRatioEstimate: 3.8, concurrencyLimit: 3,
    cacheStrategy: "none", timeoutMultiplier: 1.2, singlePassTokenMultiplier: 0.95,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 1 },
  },
  // ── Mistral family ──
  "mistral": {
    maxOutputTokens: 8192, supportsTools: true,
    tokenRatioEstimate: 3.5, concurrencyLimit: 3,
    cacheStrategy: "openai", timeoutMultiplier: 1.2, singlePassTokenMultiplier: 1.0,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 1 },
  },
  // ── xAI / Grok family ──
  // Automatic caching (~0.25x read); x-grok-conv-id improves engine routing.
  "xai": {
    maxOutputTokens: 8192, supportsTools: true,
    tokenRatioEstimate: 3.8, concurrencyLimit: 3,
    cacheStrategy: "openai", timeoutMultiplier: 1.2, singlePassTokenMultiplier: 1.0,
    cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 0.25 },
  },
};

/** Provider alias map for fuzzy matching */
const PROVIDER_ALIASES: Array<{ pattern: RegExp; provider: string }> = [
  { pattern: /anthropic/i, provider: "anthropic" },
  { pattern: /kimi/i, provider: "kimi-coding" },
  { pattern: /zai/i, provider: "zai-anthropic" },
  { pattern: /openai/i, provider: "openai" },
  { pattern: /gpt/i, provider: "openai" },
  { pattern: /google|gemini/i, provider: "google" },
  { pattern: /deepseek/i, provider: "deepseek" },
  { pattern: /minimax/i, provider: "minimax" },
  { pattern: /xiaomi-mimo/i, provider: "xiaomi-mimo" },
  { pattern: /xiaomi/i, provider: "xiaomi-token-plan" },
  { pattern: /crofai/i, provider: "crofai" },
  { pattern: /mistral/i, provider: "mistral" },
  { pattern: /xai|grok/i, provider: "xai" },
];

const DEFAULT_CAPS: ProviderCapabilities = {
  maxOutputTokens: 8192, supportsTools: "probe",
  tokenRatioEstimate: 3.8, concurrencyLimit: 2,
  cacheStrategy: "none", timeoutMultiplier: 1.35, singlePassTokenMultiplier: 0.9,
  // Unknown provider: assume implicit caching but claim no discount, premium
  // or control surface until documentation says otherwise.
  cacheControl: { level: "implicit", ttlOptionsMs: [], writeMultiplier: 1, readMultiplier: 1 },
};

export function getProviderCaps(provider: string): ProviderCapabilities {
  // Exact match first
  if (Object.hasOwn(PROVIDER_MAP, provider)) return PROVIDER_MAP[provider];
  // Fuzzy match via aliases
  for (const { pattern, provider: key } of PROVIDER_ALIASES) {
    if (pattern.test(provider)) return PROVIDER_MAP[key] ?? DEFAULT_CAPS;
  }
  return DEFAULT_CAPS;
}

/** Wire output cap for a visible target; the provider table is a floor when the model advertises more. */
export function outputCeiling(model: Model<Api>, visibleTokens: number): number {
  const limit = Math.max(getProviderCaps(model.provider).maxOutputTokens, model.maxTokens || 0);
  return Math.min(visibleTokens + (model.reasoning ? REASONING_OUTPUT_HEADROOM_TOKENS : 0), limit);
}

/** Documented prompt-cache control surface for a provider; conservative defaults for unknowns. */
export function getProviderCacheCaps(provider: string | undefined): ProviderCacheCaps {
  return (provider ? getProviderCaps(provider) : DEFAULT_CAPS).cacheControl;
}
