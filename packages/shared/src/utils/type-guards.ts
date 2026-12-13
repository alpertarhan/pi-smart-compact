/**
 * Type guards and utility functions for content block inspection.
 * Extracted from types.ts to keep type definitions pure.
 */

import { BLOCK_ENGINE_ID } from "../constants.ts";
import { COMPRESSION_PROFILES, EFFECTIVE_COMPACTION_MODES, type SmartCompactDetails } from "../types.ts";

/** Any non-null object, arrays included. Take isPlainObject where an array must not pass. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A non-null object that is not an array. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

/** True when `value` is one of `values`; narrows it to their element type. */
export function isOneOf<const T extends readonly string[]>(values: T, v: unknown): v is T[number] {
  return values.includes(v as T[number]);
}

/** A finite number: null, undefined, NaN and infinities do not pass. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Type guard for text content blocks */
export function isTextBlock(c: unknown): c is { type: "text"; text: string } {
  return isRecord(c) && c.type === "text" && typeof c.text === "string";
}

/** Type guard for tool call content blocks */
export function isToolCallBlock(c: unknown): c is { type: "toolCall"; id?: string; name: string; arguments: Record<string, unknown> } {
  return isRecord(c) && c.type === "toolCall" && typeof c.name === "string" && isRecord(c.arguments);
}

/** Get tool call names from unknown content */
export function getToolCallNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter(isToolCallBlock).map(b => b.name);
}

/** Filter tool call blocks from unknown content */
export function filterToolCalls(content: unknown): Array<{ type: "toolCall"; id?: string; name: string; arguments: Record<string, unknown> }> {
  if (!Array.isArray(content)) return [];
  return content.filter(isToolCallBlock);
}

/**
 * Field validators. We deliberately accept anything reasonable rather than
 * strict-checking every field so that older v7.x entries with slightly
 * different shapes still pass — the goal is "safe to feed into
 * `detectDamage` and the dashboard", not "perfectly matches the current
 * TypeScript interface".
 */
const KNOWN_METHODS = new Set(["eesv", "single-pass", "heuristic", "native"]);
const KNOWN_PROFILES = new Set<string>(COMPRESSION_PROFILES);
/** `aggressive` is the mode name that sessions compacted before the current names recorded. */
const KNOWN_MODES = new Set<string>([...EFFECTIVE_COMPACTION_MODES, "aggressive"]);
const NON_NEGATIVE_DETAIL_FIELDS = [
  "chunkCount", "totalMessages", "totalTokensSummarized", "llmCalls", "tokensSaved",
  "explorationRounds", "explorationBoundaries", "tokensBefore", "plannedAfterTokens",
  "plannedSavedTokens", "estimatedAfterTokens", "estimatedSavedTokens", "retainedTailTokens",
  "summaryTokens", "summaryBudgetTokens", "targetAfterTokens",
] as const;
const YIELD_DETAIL_FIELDS = ["plannedYield", "estimatedYield"] as const;

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(x => typeof x === "string");
}

/**
 * Best-effort runtime validator for `SmartCompactDetails` payloads that we
 * read back from compaction entries on the branch.
 *
 * The branch can contain compactions written by:
 *  - an older version of this extension (different shape),
 *  - a completely different compaction extension (arbitrary shape),
 *  - a corrupted session file.
 *
 * Damage detection passes these straight to `new Set([...])`, so a `null` or a
 * non-array `modifiedFiles` would crash the post-success path. We narrow the
 * shape just enough for `detectDamage` and refuse anything that fails.
 */
export function isValidSmartCompactDetails(d: unknown): d is SmartCompactDetails {
  if (!d || typeof d !== "object") return false;
  const r = d as Record<string, unknown>;

  // Required array fields: these are the ones `detectDamage` iterates so a
  // missing/non-array value here is an immediate runtime crash risk.
  if (!isStringArray(r.modifiedFiles)) return false;
  if (!isStringArray(r.readFiles)) return false;
  if (!isStringArray(r.topics)) return false;

  // Required enum fields with a narrow set of valid values. detectDamage and
  // the dashboard both branch on these; an unexpected string is preferable
  // to `undefined.toLowerCase()` somewhere downstream.
  if (typeof r.method !== "string" || !KNOWN_METHODS.has(r.method)) return false;
  if (typeof r.profile !== "string" || !KNOWN_PROFILES.has(r.profile)) return false;

  // Required numeric fields with a sane lower bound. We coerce silently if
  // they're missing on legacy entries (handled in `sanitizeSmartCompactDetails`).
  const unscored = r.engine === BLOCK_ENGINE_ID && r.verified === false && r.qualityScore === undefined;
  if (!unscored && !Number.isFinite(r.qualityScore)) return false;
  if (!isNonNegativeFinite(r.totalMessages)) return false;

  // Optional but commonly accessed fields. We don't reject when missing
  // (legacy entries omit them) but we do reject if present-and-wrong-type.
  if (r.gaps !== undefined && !isStringArray(r.gaps)) return false;
  if (r.verified !== undefined && typeof r.verified !== "boolean") return false;
  if (r.backupPath !== undefined && r.backupPath !== null && typeof r.backupPath !== "string") return false;
  if (r.mode !== undefined && (typeof r.mode !== "string" || !KNOWN_MODES.has(r.mode))) return false;
  if (r.runId !== undefined && (typeof r.runId !== "string" || r.runId.length < 8 || r.runId.length > 100)) return false;
  if (r.version !== undefined && typeof r.version !== "string") return false;
  if (NON_NEGATIVE_DETAIL_FIELDS.some(key => r[key] !== undefined && !isNonNegativeFinite(r[key]))) return false;
  if (YIELD_DETAIL_FIELDS.some(key => r[key] !== undefined
    && (!isNonNegativeFinite(r[key]) || (r[key] as number) > 1))) return false;
  if (r.hardBoundaryAdjusted !== undefined && typeof r.hardBoundaryAdjusted !== "boolean") return false;
  if (r.relaxedSoftBoundaries !== undefined && (!Array.isArray(r.relaxedSoftBoundaries)
    || r.relaxedSoftBoundaries.some(kind => !["recent-user-turn", "anchor", "topical"].includes(kind)))) return false;
  if (r.providerRoutes !== undefined) {
    if (!r.providerRoutes || typeof r.providerRoutes !== "object") return false;
    const routes = r.providerRoutes as Record<string, unknown>;
    if (["explore", "synthesize", "verify"].some(key => typeof routes[key] !== "string")) return false;
  }

  return true;
}

/**
 * Normalize an arbitrary details-ish object so it is safe to feed into damage
 * detection regardless of provenance. Anything that fails the validator gets
 * coerced to an empty-but-typed shape; the caller can then skip work without
 * crashing.
 */
export function sanitizeSmartCompactDetails(d: unknown): SmartCompactDetails | null {
  if (isValidSmartCompactDetails(d)) return d;

  // Best-effort recovery: if the object has the *array* fields that
  // `detectDamage` actually iterates, synthesize the remaining required
  // fields with safe defaults. Anything that's still wrong gets filtered
  // out one level up by the validator on the returned value.
  if (!d || typeof d !== "object") return null;
  const r = d as Record<string, unknown>;
  if (!isStringArray(r.modifiedFiles) || !isStringArray(r.readFiles) || !isStringArray(r.topics)) return null;

  const repaired: SmartCompactDetails = {
    method: KNOWN_METHODS.has(r.method as string) ? (r.method as SmartCompactDetails["method"]) : "heuristic",
    chunkCount: isNonNegativeFinite(r.chunkCount) ? r.chunkCount : 0,
    topics: r.topics,
    readFiles: r.readFiles,
    modifiedFiles: r.modifiedFiles,
    totalMessages: isNonNegativeFinite(r.totalMessages) ? r.totalMessages : 0,
    totalTokensSummarized: isNonNegativeFinite(r.totalTokensSummarized) ? r.totalTokensSummarized : 0,
    llmCalls: isNonNegativeFinite(r.llmCalls) ? r.llmCalls : 0,
    profile: KNOWN_PROFILES.has(r.profile as string) ? (r.profile as SmartCompactDetails["profile"]) : "balanced",
    ...(KNOWN_MODES.has(r.mode as string) ? { mode: r.mode as SmartCompactDetails["mode"] } : {}),
    backupPath: typeof r.backupPath === "string" ? r.backupPath : null,
    tokensSaved: isNonNegativeFinite(r.tokensSaved) ? r.tokensSaved : 0,
    verified: typeof r.verified === "boolean" ? r.verified : false,
    gaps: isStringArray(r.gaps) ? r.gaps : [],
    explorationRounds: isNonNegativeFinite(r.explorationRounds) ? r.explorationRounds : 0,
    explorationBoundaries: isNonNegativeFinite(r.explorationBoundaries) ? r.explorationBoundaries : 0,
    model: typeof r.model === "string" ? r.model : "unknown",
    qualityScore: typeof r.qualityScore === "number" ? r.qualityScore : 0,
    tokensBefore: isNonNegativeFinite(r.tokensBefore) ? r.tokensBefore : 0,
    ...Object.fromEntries(NON_NEGATIVE_DETAIL_FIELDS
      .filter(key => !["chunkCount", "totalMessages", "totalTokensSummarized", "llmCalls", "tokensSaved", "explorationRounds", "explorationBoundaries", "tokensBefore"].includes(key)
        && isNonNegativeFinite(r[key]))
      .map(key => [key, r[key]])),
    ...Object.fromEntries(YIELD_DETAIL_FIELDS
      .filter(key => isNonNegativeFinite(r[key]) && (r[key] as number) <= 1)
      .map(key => [key, r[key]])),
    ...(Array.isArray(r.relaxedSoftBoundaries) && r.relaxedSoftBoundaries.every(kind => ["recent-user-turn", "anchor", "topical"].includes(kind))
      ? { relaxedSoftBoundaries: r.relaxedSoftBoundaries as SmartCompactDetails["relaxedSoftBoundaries"] } : {}),
    ...(typeof r.hardBoundaryAdjusted === "boolean" ? { hardBoundaryAdjusted: r.hardBoundaryAdjusted } : {}),
  };
  return isValidSmartCompactDetails(repaired) ? repaired : null;
}
