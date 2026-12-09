/**
 * Extraction cache, metrics, and cache-aware LLM options.
 *
 * Filesystem writes go through `src/infra/fs.ts` (atomic temp+rename for
 * snapshots, advisory lock for the metrics append log) so that two pi
 * sessions racing to compact the same project cannot corrupt each other's
 * state. All LLM I/O routes through the services bag's `llm` client so tests
 * can swap a fake provider in without resolving the real peer dependency.
 */

import fs from "node:fs";
import path from "node:path";
import type {
 StructuredExtraction,
 ExtractionEvidenceOverflow,
 CachedExtraction,
 CompactMetricsEntry,
 LlmMessage,
} from "../../../shared/src/types.ts";
import {
 flattenToolCallBlock,
 isTransientToolDiagnostic,
 resolvesErrorResult,
 type ToolCallIndex,
} from "./extraction.ts";
import { errorDetail, recordIssue, reportIssue } from "../../../shared/src/utils/issues.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import { extractionCacheFile, metricsLogFile } from "../../../shared/src/infra/paths.ts";
import {
 appendLineLockedAsync,
 readJsonSync,
 writeJsonSync,
} from "../../../shared/src/infra/fs.ts";
import {
 SEVEN_DAYS_MS,
 EXTRACTION_CACHE_PREFIX,
 RUNTIME_LOG_MAX_BYTES,
 ERROR_RETRY_WINDOW,
 ERROR_RESOLVE_WINDOW,
 EXTRACTION_LIMITS,
 VERSION,
} from "../../../shared/src/constants.ts";
import { buildEntryIdFingerprint, hashMessages } from "./id-fingerprint.ts";
import type { SmartCompactServices } from "../infra/services.ts";
import { normalizeToolName, toolOperationSignature } from "../domain/tool-semantics.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { toolCallForResult } from "./extraction.ts";
import { getMetricsSummary } from "./llm-call.ts";
export { effectivePromptInputTokens, getMetricsSummary, trackedComplete } from "./llm-call.ts";

// ── Extraction Cache ──

function getCachePath(sessionId: string): string {
 return extractionCacheFile(sessionId);
}

/**
 * Save extraction cache with entry-id fingerprints for branch-aware
 * invalidation.
 *
 * We store **compact fingerprints** rather than the raw id arrays so the cache
 * file stays a few hundred bytes regardless of session size. The fingerprint
 * carries enough information (count + tail + prefix hash) for the next run to
 * prove that the cached extraction's domain is a strict prefix of the current
 * pruned/unpruned conversation.
 *
 * @param msgCount — Length of the **pruned** llmMessages array. This is the
 *   domain for all index-bearing fields inside `extraction` (topics, errors,
 *   decisions, etc.). It must NOT be the unpruned toCompact length.
 * @param entryIds — FULL ordered list of original toCompact entry IDs. Used
 *   for branch/pivot detection on subsequent incremental runs.
 * @param keptEntryIds — Ordered entry IDs that survived pruning. This is the
 *   index domain used for safe incremental extraction prefix matching.
 */
export function saveCachedExtraction(
 sessionId: string,
 extraction: StructuredExtraction,
 msgCount: number,
 firstEntryId?: string,
 lastEntryId?: string,
 entryIds?: string[],
 keptEntryIds?: string[],
 messages?: readonly LlmMessage[],
): void {
 try {
  const cached: CachedExtraction = {
   lastMessageIndex: msgCount - 1,
   extraction,
   messageCount: msgCount,
   timestamp: Date.now(),
   generation: VERSION,
   messagePrefixHash: messages ? hashMessages(messages) : undefined,
   firstEntryId,
   lastEntryId,
   entryIdsFp: entryIds ? buildEntryIdFingerprint(entryIds) : undefined,
   keptEntryIdsFp: keptEntryIds
    ? buildEntryIdFingerprint(keptEntryIds)
    : undefined,
  };
  writeJsonSync(getCachePath(sessionId), cached);
 } catch (e) {
  recordIssue({ key: "cache.extraction", message: "Extraction cache could not be saved (" + errorDetail(e) + "). The next run re-extracts; nothing is lost.", error: e });
 }
}

export function loadCachedExtraction(
 sessionId: string,
 options: { readOnly?: boolean } = {},
): CachedExtraction | null {
 // Piggyback on every cache load to opportunistically prune sibling caches.
 // The actual scan is deferred to a later event-loop turn; collapse repeated
 // triggers with an in-flight guard.
 if (!options.readOnly) scheduleExtractionCacheCleanup();
 const cached = readJsonSync<CachedExtraction>(getCachePath(sessionId));
 if (!cached) return null;
 return cached;
}

const EXTRACTION_CACHE_PRUNE_MAX_AGE_MS = SEVEN_DAYS_MS;

/**
 * Stale extraction caches (sessions we'll never see again because the user
 * closed pi) accumulate in `~/.pi/agent/cache/` indefinitely. They are
 * pruned on cache loads; files older than the 7-day prune age are unlinked,
 * so abandoned caches cannot grow the directory without bound.
 */
let _extractionPruneInFlight = false;
function scheduleExtractionCacheCleanup(): void {
 if (_extractionPruneInFlight) return;
 _extractionPruneInFlight = true;
 setTimeout(() => {
  try {
   const dir = path.dirname(getCachePath("_")); // any sessionId gives us the dir
   if (!fs.existsSync(dir)) return;
   const now = Date.now();
   for (const name of fs.readdirSync(dir)) {
    if (
     !name.startsWith(EXTRACTION_CACHE_PREFIX) ||
     !(name.endsWith(".json") || name.includes(".json.tmp."))
    )
     continue;
    const fp = path.join(dir, name);
    try {
     const stat = fs.statSync(fp);
     if (now - stat.mtimeMs > EXTRACTION_CACHE_PRUNE_MAX_AGE_MS) {
      try {
       fs.unlinkSync(fp);
      } catch (e) {
       log.debug("extraction-cache prune unlink failed", e);
      }
     }
    } catch (e) {
     log.debug("extraction-cache stat failed", e);
    }
   }
  } catch (e) {
   log.debug("extraction-cache cleanup failed", e);
  } finally {
   _extractionPruneInFlight = false;
  }
 });
}

/**
 * A free-form tool error (key starts with "free", then tool and error class)
 * closes on the next successful result of the same tool in the delta, as in
 * fresh extraction (catalogErrors). A failing result in between is its own
 * entry and does not stop the walk.
 */
function freeFormResolvedIn(
 error: StructuredExtraction["errors"][number],
 deltaMessages: LlmMessage[],
 deltaToolCalls: ToolCallIndex,
 baseMsgCount: number,
): boolean {
 const tool = error.operationSignature?.split("\0")[1];
 for (let j = 0; j < deltaMessages.length; j++) {
  const message = deltaMessages[j];
  if (baseMsgCount + j <= error.index || message.role !== "toolResult" || message.isError) continue;
  const call = toolCallForResult(deltaToolCalls, message.toolCallId ?? "", j);
  if (call && normalizeToolName(call.name) === tool) return true;
 }
 return false;
}

/** Re-check cached unresolved errors against the delta messages for later same-signature retries. */
function reconcileCachedErrors(
 errors: StructuredExtraction["errors"],
 deltaMessages: LlmMessage[],
 deltaToolCalls: ToolCallIndex,
 baseMsgCount: number,
): StructuredExtraction["errors"] {
 return errors.map((error) => {
  if (error.resolved) return { ...error };
  // Legacy cache entries lack the failed call's arguments. Preserve them as
  // unresolved rather than attributing an unrelated successful operation.
  if (!error.operationSignature) return { ...error };
  if (error.operationSignature.startsWith("free\0")) {
   const resolved = freeFormResolvedIn(error, deltaMessages, deltaToolCalls, baseMsgCount);
   // Same flag as fresh extraction: a retry counts only once a success was found.
   return { ...error, retryAttempted: error.retryAttempted || resolved, resolved };
  }
  let retryAttempted = error.retryAttempted;
  let resolved = false;
  for (let j = 0; j < deltaMessages.length; j++) {
   const globalIndex = baseMsgCount + j;
   if (
    globalIndex <= error.index ||
    globalIndex > error.index + ERROR_RETRY_WINDOW
   )
    continue;
   const message = deltaMessages[j];
   if (message.role !== "assistant" || !Array.isArray(message.content))
    continue;
   // Every same-signature retry in this message counts (parallel calls can
   // retry the same operation twice); stopping at the first would keep a
   // later successful sibling invisible, unlike fresh extraction.
   const retries = message.content
    .flatMap(flattenToolCallBlock)
    .filter(
     (call) =>
      toolOperationSignature(call.name, call.arguments) ===
      error.operationSignature,
    );
   if (!retries.length) continue;
   retryAttempted = true;
   for (const retry of retries) {
    // Same classification contract as fresh extraction (resolvesErrorResult):
    // a retry result still carrying a failure signal resolves nothing, and a
    // LATER retry's success must reach this error too, so keep scanning.
    for (
     let k = j + 1;
     k < Math.min(deltaMessages.length, j + ERROR_RESOLVE_WINDOW);
     k++
    ) {
     if (resolvesErrorResult(deltaMessages[k], retry, deltaToolCalls, k)) {
      resolved = true;
      break;
     }
    }
    if (resolved) break;
   }
   if (resolved) break;
  }
  return { ...error, retryAttempted, resolved };
 });
}

interface BoundedEvidence<T> {
 values: T[];
 dropped: number;
}

function boundedTail<T>(items: T[], limit: number): BoundedEvidence<T> {
 const dropped = Math.max(0, items.length - limit);
 return { values: dropped ? items.slice(-limit) : items, dropped };
}

/** Keep the most recent occurrence of every identity while bounding memory. */
function recentUnique(items: string[], limit: number): BoundedEvidence<string> {
 const seen = new Set<string>();
 const newestFirst: string[] = [];
 for (let index = items.length - 1; index >= 0; index--) {
  const item = items[index];
  if (seen.has(item)) continue;
  seen.add(item);
  if (newestFirst.length < limit) newestFirst.push(item);
 }
 return {
  values: newestFirst.reverse(),
  dropped: Math.max(0, seen.size - limit),
 };
}

/**
 * Merge a delta extraction into a base extraction, offsetting all
 * index-bearing fields so they align with the global message array.
 *
 * When `extractStructured` is called on `msgs.slice(cached.lastMessageIndex + 1)`
 * the delta's indexes start at 0 in the slice — but in the full conversation
 * they start at `baseMsgCount` (= `cached.messageCount` = `cached.lastMessageIndex + 1`).
 *
 * Without this offset, incremental extraction produces corrupted indexes that
 * break timeline ordering, topic segmentation, and downstream verification.
 */
export function mergeExtractions(
 base: StructuredExtraction,
 delta: StructuredExtraction,
 baseMsgCount: number,
 deltaMessages: LlmMessage[] = [],
 deltaToolCalls: ToolCallIndex = new Map(),
): StructuredExtraction {
 // Offset every index-bearing field in the suffix into the cached domain.
 const offsetErrors = delta.errors.map((error) => ({
  ...error,
  index: error.index + baseMsgCount,
 }));
 const offsetDecisions = delta.decisions.map((decision) => ({
  ...decision,
  index: decision.index + baseMsgCount,
 }));
 const offsetConstraints = delta.constraints.map((constraint) => ({
  ...constraint,
  index: constraint.index + baseMsgCount,
 }));
 const offsetTopics = delta.topics.map((topic) => ({
  ...topic,
  startIndex: topic.startIndex + baseMsgCount,
  endIndex: topic.endIndex + baseMsgCount,
 }));
 const offsetTimeline = delta.timeline.map((event) => ({
  ...event,
  index: event.index + baseMsgCount,
 }));
 const offsetModifiedFiles = delta.modifiedFiles.map((file) => ({
  ...file,
  lastModifiedIndex: file.lastModifiedIndex + baseMsgCount,
 }));
 const offsetMedia = (delta.mediaAttachments ?? []).map((attachment) => ({
  ...attachment,
  index: attachment.index + baseMsgCount,
 }));

 const modified = new Map(
  base.modifiedFiles.map((file) => [file.path, { ...file }]),
 );
 for (const file of offsetModifiedFiles) {
  const previous = modified.get(file.path);
  modified.set(
   file.path,
   previous
    ? {
     ...file,
     toolCalls: previous.toolCalls + file.toolCalls,
     lastModifiedIndex: Math.max(
      previous.lastModifiedIndex,
      file.lastModifiedIndex,
     ),
    }
    : file,
  );
 }
 const deltaPresent = new Set([
  ...offsetModifiedFiles.map((file) => file.path),
  ...delta.readFiles,
 ]);
 const deltaDeleted = new Set(delta.deletedFiles);
 for (const file of deltaDeleted) modified.delete(file);

 const modifiedFiles = boundedTail(
  [...modified.values()].sort(
   (a, b) => a.lastModifiedIndex - b.lastModifiedIndex,
  ),
  EXTRACTION_LIMITS.MODIFIED_FILES,
 );
 const readFiles = recentUnique(
  [...base.readFiles, ...delta.readFiles].filter(
   (file) => !deltaDeleted.has(file),
  ),
  EXTRACTION_LIMITS.READ_FILES,
 );
 const deletedFiles = recentUnique(
  [...base.deletedFiles, ...delta.deletedFiles].filter(
   (file) => !deltaPresent.has(file),
  ),
  EXTRACTION_LIMITS.DELETED_FILES,
 );
 const referencedFiles = recentUnique(
  [...(base.referencedFiles ?? []), ...(delta.referencedFiles ?? [])],
  EXTRACTION_LIMITS.REFERENCED_FILES,
 );
 const mediaAttachments = boundedTail(
  [...(base.mediaAttachments ?? []), ...offsetMedia],
  EXTRACTION_LIMITS.MEDIA_ATTACHMENTS,
 );
 const reconciledBaseErrors = reconcileCachedErrors(
  base.errors,
  deltaMessages,
  deltaToolCalls,
  baseMsgCount,
 );
 const errors = boundedTail(
  [...reconciledBaseErrors, ...offsetErrors].filter(
   (error) => !isTransientToolDiagnostic(error.message),
  ),
  EXTRACTION_LIMITS.ERRORS,
 );
 const decisions = boundedTail(
  [...base.decisions, ...offsetDecisions],
  EXTRACTION_LIMITS.DECISIONS,
 );
 // Known human proof must survive the bound: when an equal summary copy in
 // the other side evicts the older human record of the same rule, the
 // retained copy keeps the origin. Ordering, text and bounds are unchanged.
 const humanConstraintKeys = new Set(
  [...base.constraints, ...delta.constraints]
   .filter((item) => item.origin === "human")
   .map((item) => normalizeFactKey(item.text)),
 );
 const constraints = boundedTail(
  [...base.constraints, ...offsetConstraints].map((item) =>
   item.origin === "human" ||
   !humanConstraintKeys.has(normalizeFactKey(item.text))
    ? item
    : { ...item, origin: "human" as const },
  ),
  EXTRACTION_LIMITS.CONSTRAINTS,
 );
 const topics = boundedTail(
  [...base.topics, ...offsetTopics],
  EXTRACTION_LIMITS.TOPICS,
 );
 const timeline = boundedTail(
  [...base.timeline, ...offsetTimeline],
  EXTRACTION_LIMITS.TIMELINE,
 );

 const dropped: Partial<Record<keyof ExtractionEvidenceOverflow, number>> = {
  modifiedFiles: modifiedFiles.dropped,
  referencedFiles: referencedFiles.dropped,
  readFiles: readFiles.dropped,
  deletedFiles: deletedFiles.dropped,
  errors: errors.dropped,
  decisions: decisions.dropped,
  constraints: constraints.dropped,
  topics: topics.dropped,
  timeline: timeline.dropped,
  mediaAttachments: mediaAttachments.dropped,
 };
 const evidenceOverflow: ExtractionEvidenceOverflow = {};
 for (const key of Object.keys(dropped) as Array<
  keyof ExtractionEvidenceOverflow
 >) {
  const total =
   (base.evidenceOverflow?.[key] ?? 0) +
   (delta.evidenceOverflow?.[key] ?? 0) +
   (dropped[key] ?? 0);
  if (total > 0) Object.assign(evidenceOverflow, { [key]: total });
 }

 return {
  modifiedFiles: modifiedFiles.values,
  readFiles: readFiles.values,
  deletedFiles: deletedFiles.values,
  referencedFiles: referencedFiles.values,
  mediaAttachments: mediaAttachments.values,
  errors: errors.values,
  decisions: decisions.values,
  constraints: constraints.values,
  topics: topics.values,
  timeline: timeline.values,
  mainGoal: delta.mainGoal ?? base.mainGoal,
  lastUserMessages: [
   ...base.lastUserMessages,
   ...delta.lastUserMessages,
  ].slice(-5),
  lastErrors: errors.values
   .filter((error) => !error.resolved)
   .map((error) => error.message)
   .slice(-3),
  messageCount: baseMsgCount + delta.messageCount,
  ...(Object.keys(evidenceOverflow).length ? { evidenceOverflow } : {}),
 };
}

// ── Metrics log ──
/** Append a metrics entry; the caller supplies every metric field. */
export async function appendMetricsSnapshot(
 sessionId: string,
 snapshot: Omit<CompactMetricsEntry, "ts" | "sessionId">,
): Promise<boolean> {
 try {
  await appendLineLockedAsync(
   metricsLogFile(),
   JSON.stringify({ ts: new Date().toISOString(), sessionId, ...snapshot }),
   RUNTIME_LOG_MAX_BYTES,
  );
  return true;
 } catch (error) {
  recordIssue({ key: "metrics.append", message: "Metrics could not be recorded (" + errorDetail(error) + ").", error });
  return false;
 }
}

export async function appendMetricsLog(
 sessionId: string,
 extra: Partial<Omit<CompactMetricsEntry, "ts" | "sessionId" | keyof ReturnType<typeof getMetricsSummary>>> | undefined,
 services: SmartCompactServices,
): Promise<boolean> {
 try {
  return await appendMetricsSnapshot(sessionId, { ...getMetricsSummary(services), ...extra });
 } catch (error) {
  recordIssue({ key: "metrics.append", message: "Metrics could not be recorded (" + errorDetail(error) + ").", error });
  return false;
 }
}

/**
 * Read the last `limit` valid entries from the metrics log without loading
 * the whole file. We start from the tail, walking backwards in 64 KB chunks
 * until we have enough lines (`limit * 4` raw lines is a generous safety
 * factor against corrupt entries that get filtered out).
 *
 * Behavior guarantees:
 *   - At most `limit` entries returned (always sliced from the tail).
 *   - Corrupt JSON lines are dropped with a warning, NOT counted toward limit.
 *   - Returned in chronological order (oldest -> newest within the window).
 */
export function readMetricsLog(limit = 100): CompactMetricsEntry[] {
 try {
  const logPath = metricsLogFile();
  if (!fs.existsSync(logPath)) return [];
  const stat = fs.statSync(logPath);
  const TAIL_CHUNK = 64 * 1024;
  // Heuristic budget: most lines are ~400 B; reading limit*8 lines worth of
  // bytes gives plenty of headroom while staying well under a 1 MB read for
  // limit=200. Cap by file size so we never read past the start.
  const wantBytes = Math.min(
   stat.size,
   Math.max(TAIL_CHUNK, limit * 8 * 512),
  );
  const startPos = Math.max(0, stat.size - wantBytes);

  const fd = fs.openSync(logPath, "r");
  try {
   const buf = Buffer.alloc(wantBytes);
   const bytesRead = fs.readSync(fd, buf, 0, wantBytes, startPos);
   let text = buf.subarray(0, bytesRead).toString("utf8");
   // Drop the (potentially) partial first line when we didn't start at
   // byte 0; otherwise we'd half-parse it and emit a corrupt warning.
   if (startPos > 0) {
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1);
   }
   const lines = text.split("\n").filter(Boolean);
   const entries: CompactMetricsEntry[] = [];
   for (const line of lines) {
    try {
     entries.push(JSON.parse(line) as CompactMetricsEntry);
    } catch {
     recordIssue({ key: "metrics.corrupt-line", message: "Skipped a corrupt line in the metrics log. Reports may omit one run." });
    }
   }
   return entries.slice(-limit);
  } finally {
   fs.closeSync(fd);
  }
 } catch (e) {
  reportIssue({ key: "metrics.read", message: "Metrics log could not be read (" + errorDetail(e) + "). Reports are empty. Check the Smart Compact cache directory.", error: e });
  return [];
 }
}

