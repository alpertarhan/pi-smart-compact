/**
 * Phase 3: Hierarchical Synthesis.
 */

import type { Model, Api, Context, ProviderHeaders } from "@earendil-works/pi-ai";
import type {
 LlmMessage,
 LlmChunk,
 ChunkSummary,
 StructuredExtraction,
 ExplorationReport,
 ProfileConfig,
 CompactionState,
 ContinuityOverride,
 GoalEvidence,
} from "../types.ts";
import {
 COMPACT_SYSTEM_PREFIX,
 SINGLE_PASS_PREFIX,
 SINGLE_PASS_SUFFIX,
 BATCH_PROMPT_PREFIX,
 BATCH_PROMPT_SUFFIX,
 ASSEMBLY_PROMPT_PREFIX,
 ASSEMBLY_PROMPT_SUFFIX,
 SESSION_TYPE_INSTRUCTIONS,
 TRUNC,
} from "../constants.ts";
import {
 getProviderCaps,
 makeTokenEstimator,
 outputCeiling,
 type TokenEstimator,
} from "../utils/tokens.ts";
import { trackedComplete } from "../utils/cache.ts";
import { clampCompletionMaxTokens } from "../domain/model-capacity.ts";
import { collectVerificationEvidence, patchResponseIsTruncated } from "../phases/verify.ts";
import * as log from "../utils/logger.ts";
import { extractText, ACK_ONLY_RE } from "../utils/extraction.ts";
import { filterToolCalls } from "../utils/type-guards.ts";
import {
 buildExtractionContext,
 buildExplorationContext,
 preProcessSummaries,
 inferSessionType,
} from "../utils/helpers.ts";
import { getDefaultServices, type SmartCompactServices } from "../infra/services.ts";
import { transcriptRole } from "../infra/ai-messages.ts";
import {
 batchCacheKey,
 getCachedBatch,
 setCachedBatch,
} from "../infra/synthesis-cache.ts";
import {
 buildSummaryPathEvidence,
 summaryEvidenceLine,
 renderGoalEvidence,
} from "../domain/summary-parse.ts";

/** Lazily compiled per-field label patterns; labels come from a fixed set. */
const batchFieldPatterns = new Map<string, RegExp>();
function batchFieldPattern(name: string): RegExp {
 let pattern = batchFieldPatterns.get(name);
 if (!pattern) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  pattern = new RegExp(
   "(?:^|\\n)\\*\\*" + escaped + "\\*\\*:\\s*(.+?)(?:\\n|$)",
   "i",
  );
  batchFieldPatterns.set(name, pattern);
 }
 return pattern;
}

/** A provider response completed, but did not satisfy the batch-output contract. */
export class BatchSummaryFormatError extends Error {
 readonly name = "BatchSummaryFormatError";

 constructor(reason: string) {
  super("Malformed batch summary response: " + reason);
 }
}

const BATCH_REQUIRED_FIELDS = [
 "Priority",
 "Summary",
 "Decisions",
 "Modified",
 "Deleted",
 "Read",
] as const;

function assertCompleteBatchResponse(
 stopReason: unknown,
 sectionMap: ReadonlyMap<number, string>,
 duplicateIds: ReadonlySet<number>,
 batchSize: number,
): void {
 const reason = String(stopReason ?? "");
 // `endTurn` is retained for older pi-ai/provider fixtures. Current pi-ai
 // normalizes an ordinary completion to `stop`.
 if (reason !== "stop" && reason !== "endTurn") {
  throw new BatchSummaryFormatError("non-terminal stop reason " + (reason || "unknown"));
 }
 if (duplicateIds.size > 0) {
  throw new BatchSummaryFormatError(
   "duplicate chunk id(s): " + [...duplicateIds].sort((a, b) => a - b).join(", "),
  );
 }
 const unexpected = [...sectionMap.keys()].filter(
  (id) => id < 1 || id > batchSize,
 );
 if (unexpected.length > 0) {
  throw new BatchSummaryFormatError(
   "unexpected chunk id(s): " + unexpected.sort((a, b) => a - b).join(", "),
  );
 }
 const missingSections: number[] = [];
 for (let id = 1; id <= batchSize; id++) {
  if (!sectionMap.has(id)) missingSections.push(id);
 }
 if (missingSections.length > 0) {
  throw new BatchSummaryFormatError(
   "missing chunk section(s): " + missingSections.join(", "),
  );
 }
 for (let id = 1; id <= batchSize; id++) {
  const section = sectionMap.get(id) ?? "";
  const missingFields = BATCH_REQUIRED_FIELDS.filter(
   (field) => !batchFieldPattern(field).test(section),
  );
  if (missingFields.length > 0) {
   throw new BatchSummaryFormatError(
    "chunk " + id + " missing field(s): " + missingFields.join(", "),
   );
  }
 }
 const missing: number[] = [];
 for (let id = 1; id <= batchSize; id++) {
  const section = sectionMap.get(id);
  const summary = section?.match(batchFieldPattern("Summary"))?.[1].trim();
  if (!summary || summary.toLowerCase() === "none") missing.push(id);
 }
 if (missing.length > 0) {
  throw new BatchSummaryFormatError(
   "missing usable Summary for chunk(s): " + missing.join(", "),
  );
 }
}

type JsonCompatibleValue =
 | string
 | number
 | boolean
 | null
 | undefined
 | JsonCompatibleValue[]
 | { [key: string]: JsonCompatibleValue };

function boundedToolArgs(value: unknown, depth = 0): JsonCompatibleValue {
 if (typeof value === "string")
  return value.length > TRUNC.DETAIL
   ? value.slice(0, TRUNC.DETAIL) + "…"
   : value;
 if (
  value == null ||
  typeof value === "number" ||
  typeof value === "boolean"
 ) return value;
 if (typeof value === "bigint") return value.toString();
 if (typeof value !== "object") return undefined;
 if (depth >= 2) return "[bounded]";
 if (Array.isArray(value))
  return value.slice(0, 8).map((item) => boundedToolArgs(item, depth + 1));
 return Object.fromEntries(
  Object.entries(value as Record<string, unknown>)
   .slice(0, 12)
   .map(([key, item]) => [key, boundedToolArgs(item, depth + 1)]),
 );
}

/** The exact per-message representation used by batch prompts and planning. */
function renderBatchMessage(message: LlmMessage): string {
 const content = extractText(message.content).slice(0, TRUNC.PREVIEW_XL);
 const toolCalls = filterToolCalls(message.content)
  .map(
   (call) =>
    call.name +
    " " +
    JSON.stringify(boundedToolArgs(call.arguments)).slice(0, TRUNC.DETAIL),
  )
  .join("; ")
  .slice(0, TRUNC.PREVIEW_XL);
 return (
  "[" +
  transcriptRole(message) +
  "] " +
  content +
  (toolCalls ? "\n[tool_calls] " + toolCalls : "")
 );
}

function estimateChunkTokens(
 msgs: LlmMessage[],
 estimator: TokenEstimator,
): number {
 return estimator.text(msgs.map(renderBatchMessage).join("\n"));
}
function fitChunkBudget(
 messages: LlmMessage[],
 maxTokens: number,
 estimator: TokenEstimator,
): LlmMessage[] {
 let fitted = messages;
 let estimate = estimateChunkTokens(fitted, estimator);
 for (let round = 0; estimate > maxTokens && round < 8; round++) {
  const ratio = Math.max(
   0.02,
   Math.min(0.8, (maxTokens / Math.max(1, estimate)) * 0.75),
  );
  let changed = false;
  fitted = fitted.map((message) => {
   const text = extractText(message.content);
   if (!text || message.role === "assistant") return message;
   const target = Math.max(
    16,
    Math.floor(Math.min(text.length, TRUNC.PREVIEW_XL) * ratio),
   );
   if (text.length <= target) return message;
   const head = Math.max(8, Math.floor(target * 0.6));
   const tail = Math.max(4, target - head);
   changed = true;
   return {
    ...message,
    content:
     text.slice(0, head) +
     "\n[…tool evidence bounded for synthesis…]\n" +
     text.slice(-tail),
   };
  });
  if (!changed) break;
  estimate = estimateChunkTokens(fitted, estimator);
 }
 if (estimate <= maxTokens) return fitted;

 // Last-resort postcondition for a single giant assistant/tool-call payload
 // or a delayed tool-result span whose structural overhead cannot be split.
 const rendered = fitted.map(renderBatchMessage).join("\n");
 const marker = "[…chunk evidence hard-bounded for synthesis…]";
 const candidate = (chars: number): LlmMessage[] => {
  if (chars <= 0) return [{ role: "user", content: marker }];
  const head = Math.ceil(chars * 0.6);
  return [
   {
    role: "user",
    content:
     rendered.slice(0, head) +
     "\n" +
     marker +
     "\n" +
     rendered.slice(-(chars - head)),
   },
  ];
 };
 let best = candidate(0);
 if (estimateChunkTokens(best, estimator) > maxTokens) {
  if (estimateChunkTokens([], estimator) <= maxTokens) return [];
  throw new RangeError(
   "Token estimator cannot represent a chunk within maxChunkTokens",
  );
 }
 let low = 0;
 let high = rendered.length;
 while (low <= high) {
  const middle = Math.floor((low + high) / 2);
  const next = candidate(middle);
  if (estimateChunkTokens(next, estimator) <= maxTokens) {
   best = next;
   low = middle + 1;
  } else {
   high = middle - 1;
  }
 }
 return best;
}

function extendThroughToolResults(
 messages: LlmMessage[],
 start: number,
 proposedEnd: number,
): number {
 const callIndexes = new Map<string, number>();
 for (let index = 0; index < messages.length; index++) {
  if (messages[index].role !== "assistant") continue;
  for (const call of filterToolCalls(messages[index].content)) {
   if (call.id) callIndexes.set(call.id, index);
  }
 }
 let end = Math.max(start + 1, Math.min(proposedEnd, messages.length));
 for (let index = end; index < messages.length; index++) {
  const message = messages[index];
  if (message.role !== "toolResult" || !message.toolCallId) continue;
  const callIndex = callIndexes.get(message.toolCallId);
  if (callIndex !== undefined && callIndex >= start && callIndex < end)
   end = index + 1;
 }
 return end;
}

function splitOversizedChunk(
 ch: LlmChunk,
 maxTokens: number,
 estimator: TokenEstimator,
): LlmChunk[] {
 if (ch.tokenEstimate <= maxTokens) return [ch];
 if (ch.messages.length <= 1) {
  const messages = fitChunkBudget(ch.messages, maxTokens, estimator);
  const tokenEstimate = estimateChunkTokens(messages, estimator);
  if (tokenEstimate > maxTokens)
   throw new RangeError("Chunk budget postcondition failed");
  return [{ ...ch, tokenEstimate, messages }];
 }
 const parts: LlmChunk[] = [];
 let start = 0;
 while (start < ch.messages.length) {
  let proposedEnd = start;
  let tokens = 0;
  while (proposedEnd < ch.messages.length) {
   const next = estimateChunkTokens([ch.messages[proposedEnd]], estimator);
   if (proposedEnd > start && tokens + next > maxTokens) break;
   tokens += next;
   proposedEnd++;
  }
  const end = extendThroughToolResults(ch.messages, start, proposedEnd);
  const messages = fitChunkBudget(
   ch.messages.slice(start, end),
   maxTokens,
   estimator,
  );
  const tokenEstimate = estimateChunkTokens(messages, estimator);
  if (tokenEstimate > maxTokens)
   throw new RangeError("Chunk budget postcondition failed");
  parts.push({
   ...ch,
   startIndex: ch.startIndex + start,
   endIndex: ch.startIndex + end - 1,
   tokenEstimate,
   messages,
  });
  start = end;
 }
 return parts.map((part, index) => ({
  ...part,
  topic: ch.topic + " (part " + (index + 1) + "/" + parts.length + ")",
 }));
}

export function chunkLlmMessages(
 msgs: LlmMessage[],
 boundaries: import("../types.ts").TopicBoundary[],
 pc: ProfileConfig,
 estimator: TokenEstimator = makeTokenEstimator(),
 focus?: string,
): LlmChunk[] {
 if (!msgs.length) return [];
 if (!boundaries.length) {
  const full = {
   startIndex: 0,
   endIndex: msgs.length - 1,
   tokenEstimate: estimateChunkTokens(msgs, estimator),
   topic: "Full conversation",
   priority: "normal" as const,
   messages: msgs,
  };
  const parts = splitOversizedChunk(full, pc.maxChunkTokens, estimator);
  if (focus) {
   const needle = focus.toLowerCase();
   for (const part of parts) {
    const haystack = (
     part.topic +
     " " +
     part.messages.map(renderBatchMessage).join(" ")
    ).toLowerCase();
    if (haystack.includes(needle)) part.priority = "high";
   }
  }
  return parts;
 }

 const sorted = boundaries
  .filter((boundary) => Number.isFinite(boundary.afterIndex))
  .map((boundary) => ({
   ...boundary,
   afterIndex: Math.max(
    0,
    Math.min(Math.trunc(boundary.afterIndex), Math.max(0, msgs.length - 2)),
   ),
  }))
  .sort((a, b) => a.afterIndex - b.afterIndex)
  .filter(
   (boundary, index, all) =>
    index === 0 || boundary.afterIndex !== all[index - 1].afterIndex,
  );
 const chunks: LlmChunk[] = [];
 let start = 0;

 for (const bp of sorted) {
  const end = extendThroughToolResults(msgs, start, bp.afterIndex + 1);
  if (end <= start || end > msgs.length) continue;
  const slice = msgs.slice(start, end);
  chunks.push({
   startIndex: start,
   endIndex: end - 1,
   tokenEstimate: estimateChunkTokens(slice, estimator),
   topic: bp.topic || "Segment " + (chunks.length + 1),
   priority: bp.priority,
   messages: slice,
  });
  start = end;
 }

 if (start < msgs.length) {
  const slice = msgs.slice(start);
  const lastTopic = sorted.length
   ? "After: " + sorted[sorted.length - 1].topic
   : "Full conversation";
  chunks.push({
   startIndex: start,
   endIndex: msgs.length - 1,
   tokenEstimate: estimateChunkTokens(slice, estimator),
   topic: lastTopic,
   priority: "normal",
   messages: slice,
  });
 }

 const merged: LlmChunk[] = [];
 for (const ch of chunks) {
  if (merged.length && ch.tokenEstimate < pc.minChunkTokens) {
   const prev = merged[merged.length - 1];
   prev.endIndex = ch.endIndex;
   prev.tokenEstimate += ch.tokenEstimate;
   prev.messages = msgs.slice(prev.startIndex, prev.endIndex + 1);
   prev.topic = prev.topic + " + " + ch.topic;
  } else {
   merged.push(ch);
  }
 }
 const bounded = merged.flatMap((chunk) =>
  splitOversizedChunk(chunk, pc.maxChunkTokens, estimator),
 );
 if (focus) {
  const needle = focus.toLowerCase();
  for (const chunk of bounded) {
   const haystack = (
    chunk.topic +
    " " +
    chunk.messages.map(renderBatchMessage).join(" ")
   ).toLowerCase();
   if (
    haystack.includes(needle) &&
    (chunk.priority === "normal" || chunk.priority === "low")
   )
    chunk.priority = "high";
  }
 }
 return bounded;
}

export function heuristicTopicBoundaries(extraction: StructuredExtraction) {
 return extraction.topics.map(topic => ({
  afterIndex: topic.endIndex,
  topic: topic.primaryFile ? "Working on " + topic.primaryFile.split("/").pop() : "Segment",
  priority: topic.errorDensity > 2 ? "high" as const : "normal" as const,
  confidence: 0.6,
 }));
}

export interface SynthesisRequest {
 context: Context;
 maxTokens: number;
}

/** The same concrete request is inspected by model selection and sent at runtime. */
// One pass, so a value that contains another placeholder is never substituted again.
function fillTemplate(template: string, values: Record<string, string>): string {
 return template.replace(/\{([A-Z_]+)\}/g, (match, key: string) => values[key] ?? match);
}

export function buildSinglePassRequest(
 convText: string,
 extraction: StructuredExtraction,
 report: ExplorationReport | null,
 prevContext: string,
 model: Model<Api>,
 budgetTokens: number,
 focus?: string,
): SynthesisRequest {
 const extractionCtx = buildExtractionContext(extraction);
 const explorationCtx = report ? buildExplorationContext(report) : "";
 // Session-aware prompt adaptation
 const sessionType = inferSessionType(extraction, report);
 const sessionInstruction =
  SESSION_TYPE_INSTRUCTIONS[sessionType] ??
  SESSION_TYPE_INSTRUCTIONS.implementation;
 const adaptedPrefix =
  SINGLE_PASS_PREFIX +
  "\nTarget summary length: " + budgetTokens + " tokens. Finish every required section; condense repetition rather than ending mid-section.\n" +
  "\nSession-specific instructions:\n" +
  sessionInstruction;
 const dynamicSuffix =
  (focus
   ? "## User Focus\nPreserve extra detail about: " + focus + "\n\n"
   : "") +
  fillTemplate(SINGLE_PASS_SUFFIX, {
   PREV_CONTEXT: prevContext,
   EXTRACTION_CONTEXT: extractionCtx,
   EXPLORATION_CONTEXT: explorationCtx,
   CONVERSATION: convText,
  });

 return {
  context: {
   systemPrompt: COMPACT_SYSTEM_PREFIX,
   messages: [
    {
     role: "user" as const,
     content: [{ type: "text" as const, text: adaptedPrefix }],
     timestamp: Date.now(),
    },
    {
     role: "user" as const,
     content: [{ type: "text" as const, text: dynamicSuffix }],
     timestamp: Date.now(),
    },
   ],
  },
  // The summary target is not a safe hard cutoff for completing the format.
  maxTokens: outputCeiling(model, budgetTokens * 2),
 };
}

export async function singlePassCompact(
 request: SynthesisRequest,
 model: Model<Api>,
 auth: { apiKey: string; headers?: ProviderHeaders },
 signal?: AbortSignal,
 services?: SmartCompactServices,
): Promise<{ summary: string; llmCalls: 1 }> {
 const resp = await trackedComplete("single-pass", model, request.context, {
  apiKey: auth.apiKey, headers: auth.headers, maxTokens: request.maxTokens, signal,
 }, services);
 const summary = resp.content
  .filter(
   (c): c is import("@earendil-works/pi-ai").TextContent => c.type === "text",
  )
  .map((c) => c.text)
  .join("\n")
  .trim();
 if (!summary.startsWith("##")) throw new Error("Single-pass malformed output");
 // Same completion contract as the batch/patch paths: a length-cut or
 // fence-dangling response is not a summary, and the step's catch must fall
 // back deterministically instead of caching the partial text.
 if (patchResponseIsTruncated(summary, resp.stopReason))
  throw new Error("Single-pass truncated output");
 return { summary, llmCalls: 1 };
}

export function buildBatchRequest(
 batch: LlmChunk[],
 extraction: StructuredExtraction,
 model: Model<Api>,
 maxOutputTokens?: number,
): SynthesisRequest & { dynamicSuffix: string } {
 const range = {
  start: batch[0].startIndex,
  end: batch[batch.length - 1].endIndex,
 };
 const extractionCtx = buildExtractionContext(extraction, range);
 // Decision propagation: inject decisions from before this batch's range
 const activeDecisions = extraction.decisions
  .filter((d) => d.index < range.start)
  .map(
   (d) =>
    "- " +
    d.summary.slice(0, TRUNC.OPEN_LOOP_SUMMARY) +
    (d.userResponse
     ? " → " + d.userResponse.slice(0, TRUNC.DECISION_DETAIL)
     : ""),
  );
 const decisionCtx = activeDecisions.length
  ? "\n## Active Decisions from previous segments (honour these):\n" +
  activeDecisions.join("\n")
  : "";

 // Stabil chunk IDs for robust parsing (index-based mapping breaks if LLM skips/adds sections)
 const text = batch
  .map((ch, i) => {
   const id = i + 1;
   return (
    "--- CHUNK " +
    id +
    ": " +
    ch.topic +
    " (" +
    ch.priority +
    ") ---\n" +
    ch.messages.map(renderBatchMessage).join("\n")
   );
  })
  .join("\n\n");

 const visibleTokens = maxOutputTokens ?? Math.min(Math.max(1_000, batch.length * 250), 4_096, getProviderCaps(model.provider).maxOutputTokens);
 const promptPrefix = BATCH_PROMPT_PREFIX +
  "\nTarget at most " + visibleTokens + " output tokens across all " + batch.length +
  " chunk sections. Keep prose concise; do not omit sections or required fields.\n";

 const dynamicSuffix = fillTemplate(BATCH_PROMPT_SUFFIX, {
  EXTRACTION_CONTEXT: extractionCtx + decisionCtx,
  TEXT: text,
 });
 return {
  dynamicSuffix,
  context: {
   systemPrompt: COMPACT_SYSTEM_PREFIX,
   messages: [
    { role: "user", content: [{ type: "text", text: promptPrefix }], timestamp: Date.now() },
    { role: "user", content: [{ type: "text", text: dynamicSuffix }], timestamp: Date.now() },
   ],
  },
  maxTokens: outputCeiling(model, visibleTokens),
 };
}

export async function summarizeBatch(
 batch: LlmChunk[],
 extraction: StructuredExtraction,
 model: Model<Api>,
 auth: { apiKey: string; headers?: ProviderHeaders },
 signal?: AbortSignal,
 services?: SmartCompactServices,
 maxOutputTokens?: number,
 cacheScope?: string,
): Promise<ChunkSummary[]> {
 const { context, dynamicSuffix, maxTokens } = buildBatchRequest(batch, extraction, model, maxOutputTokens);
 const cacheKey = cacheScope
  ? batchCacheKey({
   scope: cacheScope,
   provider: model.provider,
   model: model.id,
   dynamicSuffix,
   maxOutputTokens: maxOutputTokens ?? null,
   thinkingLevel: services?.thinkingLevels.summaryThinkingLevel ?? null,
  })
  : null;
 const cached = cacheKey ? getCachedBatch(cacheKey) : null;
 if (cached) return cached;

 const svc = services ?? getDefaultServices();
 const baseOpts = { apiKey: auth.apiKey, headers: auth.headers, maxTokens, signal };

 const attempt = async (
  reasoning?: "minimal",
  outputTokens = maxTokens,
 ): Promise<Map<number, string>> => {
  const resp = await trackedComplete(
   "batch",
   model,
   context,
   reasoning === undefined ? baseOpts : { ...baseOpts, reasoning, maxTokens: outputTokens },
   services,
  );
  const output = resp.content
   .filter(
    (c): c is import("@earendil-works/pi-ai").TextContent =>
     c.type === "text",
   )
   .map((c) => c.text)
   .join("\n");

  // ID-based parsing: map chunk number -> section content
  const sectionMap = new Map<number, string>();
  const duplicateIds = new Set<number>();
  const sections = output.split(/^### /m).filter((s) => s.trim());
  for (const sec of sections) {
   const m = sec.match(/^CHUNK\s+(\d+):\s*(.*?)\n/i);
   if (m) {
    const id = parseInt(m[1], 10);
    if (sectionMap.has(id)) duplicateIds.add(id);
    else sectionMap.set(id, sec);
   }
  }
  assertCompleteBatchResponse(
   resp.stopReason,
   sectionMap,
   duplicateIds,
   batch.length,
  );
  return sectionMap;
 };

 let sectionMap: Map<number, string>;
 try {
  sectionMap = await attempt();
 } catch (err) {
  // Minimal thinking can still truncate prose. Retry once with output headroom,
  // without changing configured reasoning or spending the final assembly call.
  const initialMaxTokens = clampCompletionMaxTokens(model, maxTokens)!;
  // A reasoning model's first attempt already carries thinking headroom above the table: retry at that
  // cap with minimal reasoning instead of doubling it, which would outlast the call watchdog.
  const retryCeiling = Math.max(getProviderCaps(model.provider).maxOutputTokens, model.reasoning ? initialMaxTokens : 0);
  const retryMaxTokens = Math.min(
   clampCompletionMaxTokens(model, maxTokens * 2)!,
   retryCeiling,
   svc.budget.remainingOutputTokens(),
  );
  if (
   err instanceof BatchSummaryFormatError &&
   /non-terminal stop reason length/.test(err.message) &&
   retryMaxTokens >= initialMaxTokens &&
   (retryMaxTokens > initialMaxTokens || svc.thinkingLevels.summaryThinkingLevel !== "minimal") &&
   svc.budget.remainingCalls() > 1
  ) {
   log.debug(
    "Batch synthesis exhausted its output limit; retrying once with minimal reasoning and " + retryMaxTokens + " output tokens",
   );
   sectionMap = await attempt("minimal", retryMaxTokens);
  } else {
   throw err;
  }
 }

 const result = batch.map((ch, i) => {
  const id = i + 1;
  const sec = sectionMap.get(id) ?? "";
  const f = (n: string) => {
   const m = sec.match(batchFieldPattern(n));
   return m ? m[1].trim() : "";
  };
  const l = (n: string) => {
   const v = f(n);
   return !v || v === "None"
    ? []
    : v
     .split(",")
     .map((s) => s.trim())
     .filter(Boolean);
  };
  const prio = f("Priority").toLowerCase();
  const sectionFallback = sec
   .split("\n")
   .slice(1)
   .join("\n")
   .trim()
   .slice(0, TRUNC.PREVIEW_XL);
  const chunkFallback = ch.messages
   .map(
    (m) =>
     "[" +
     (transcriptRole(m) ?? "unknown") +
     "] " +
     extractText(m?.content).slice(0, TRUNC.CHUNK_FALLBACK),
   )
   .join("\n")
   .slice(0, TRUNC.PREVIEW_XL);
  return {
   topic: ch.topic,
   startIndex: ch.startIndex,
   endIndex: ch.endIndex,
   summary:
    f("Summary") ||
    sectionFallback ||
    chunkFallback ||
    "No summary generated for this segment.",
   keyDecisions: l("Decisions"),
   filesModified: l("Modified"),
   filesRead: l("Read"),
   filesDeleted: l("Deleted"),
   priority: ["critical", "high", "normal", "low"].includes(prio)
    ? (prio as ChunkSummary["priority"])
    : ch.priority,
  };
 });
 if (cacheKey) setCachedBatch(cacheKey, result);
 return result;
}

function deterministicFileEvidence(
 extraction: StructuredExtraction,
 budgetTokens: number,
 continuity: CompactionState | null = null,
): { modified: string[]; read: string[]; deleted: string[] } {
 const modifiedPaths = extraction.modifiedFiles.map((file) => file.path);
 const readPaths = extraction.readFiles;
 const deletedPaths = Array.from(
  new Set([...extraction.deletedFiles, ...(continuity?.deletedFiles ?? [])]),
 );
 const evidence = buildSummaryPathEvidence(
  [...modifiedPaths, ...readPaths, ...deletedPaths],
  budgetTokens,
 );
 return {
  modified: modifiedPaths
   .map((path) => evidence.get(path))
   .filter((path): path is string => Boolean(path)),
  read: readPaths
   .map((path) => evidence.get(path))
   .filter((path): path is string => Boolean(path)),
  deleted: deletedPaths
   .map((path) => evidence.get(path))
   .filter((path): path is string => Boolean(path)),
 };
}

export async function assembleLLM(
 summaries: ChunkSummary[],
 extraction: StructuredExtraction,
 report: ExplorationReport | null,
 model: Model<Api>,
 auth: { apiKey: string; headers?: ProviderHeaders },
 budget: number,
 prevContext: string,
 signal?: AbortSignal,
 services?: SmartCompactServices,
 focus?: string,
 continuity: CompactionState | null = null,
): Promise<string> {
 const pp = preProcessSummaries(summaries, budget, focus);
 const files = deterministicFileEvidence(extraction, budget, continuity);
 const detModified = files.modified;
 const detRead = files.read;
 const detDeleted = files.deleted;
 const explorationCtx = report ? buildExplorationContext(report) : "";
 const dynamicSuffix = fillTemplate(ASSEMBLY_PROMPT_SUFFIX, {
  DECISIONS: pp.decisions.join("; ") || "None",
  MODIFIED: detModified.join(", ") || "None",
  READ: detRead.join(", ") || "None",
  DELETED: detDeleted.join(", ") || "None",
  EXPLORATION_CONTEXT: explorationCtx,
  PREV_CONTEXT: prevContext,
  SUMMARIES: pp.text,
 });

 const resp = await trackedComplete(
  "assemble",
  model,
  {
   systemPrompt: COMPACT_SYSTEM_PREFIX,
   messages: [
    {
     role: "user" as const,
     content: [{ type: "text" as const, text: ASSEMBLY_PROMPT_PREFIX +
      "\nTarget summary length: " + budget + " tokens. Finish every required section; condense repetition rather than ending mid-section.\n" }],
     timestamp: Date.now(),
    },
    {
     role: "user" as const,
     content: [{ type: "text" as const, text: dynamicSuffix }],
     timestamp: Date.now(),
    },
   ],
  },
  {
   apiKey: auth.apiKey,
   headers: auth.headers,
   maxTokens: outputCeiling(model, budget * 2),
   signal,
  },
  services,
 );
 const assembled = resp.content
  .filter(
   (c): c is import("@earendil-works/pi-ai").TextContent => c.type === "text",
  )
  .map((c) => c.text)
  .join("\n")
  .trim();
 // Final assembly follows the same completion contract as every other
 // LLM text: reject before the step can cache a truncated summary.
 if (patchResponseIsTruncated(assembled, resp.stopReason))
  throw new Error("Assembly truncated output");
 return assembled;
}

/**
 * Deterministic quality floor. Its Goal, Constraints, Key Decisions, Blocked
 * and Critical Context sections render exactly the evidence the verifier
 * requires ({@link collectVerificationEvidence}: live, high-confidence,
 * non-retired constraints; explicit decisions collapsed to one active answer;
 * continuity-merged errors and goal). A line the verifier does not require
 * is a line it may score as a contradiction, which is not deterministically
 * repairable; the floor therefore adds nothing of its own to those sections.
 */
export function assembleFallback(
 summaries: ChunkSummary[],
 extraction: StructuredExtraction,
 steering: { focus?: string; note?: string } = {},
 budgetTokens: number = 6_000,
 continuity: CompactionState | null = null,
 factOverrides: readonly ContinuityOverride[] = [],
 goalEvidence?: GoalEvidence | null,
): string {
 const safe = (value: string, max: number = TRUNC.PREVIEW_MID) =>
  summaryEvidenceLine(value, max);
 // Required evidence is written whole. Extraction already bounds constraints,
 // decisions and the goal; the one unbounded input is the user's steering
 // note, which is their directive verbatim. Cutting a required line can drop
 // a trailing "do not", and the verifier rightly fails that as altered.
 const whole = (value: string) => summaryEvidenceLine(value, value.length);
 const files = deterministicFileEvidence(extraction, budgetTokens, continuity);
 const detModified = files.modified;
 const detRead = files.read;
 const detDeleted = files.deleted;
 const required = collectVerificationEvidence(extraction, continuity, {
  steering,
  factOverrides,
  goalEvidence: goalEvidence ?? undefined,
 });
 const unresolved = required.unresolved
  .map((error) => safe(error.message, TRUNC.PREVIEW))
  .filter(Boolean);
 const constraints = required.constraints
  .map((item) => "- " + whole(item.text))
  .filter((line) => line !== "- ");
 // One active answer per question: the fallback must not render a stale
 // answer beside the latest one and then fail its own verification gate.
 const decisions = required.decisions
  .map((item) => {
   const summary = whole(item.summary);
   const response = item.answer ? whole(item.answer) : "";
   return summary
    ? "- **" + summary + "**" + (response ? " → " + response : "")
    : "";
  })
  .filter(Boolean);
 const inProgress = summaries
  .filter((item) => item.priority === "critical" || item.priority === "high")
  .map((item) => safe(item.summary, TRUNC.PREVIEW))
  .filter(Boolean)
  .map((item) => "- [ ] " + item);
 if (!inProgress.length) {
  inProgress.push(
   ...extraction.lastUserMessages
    .slice(-3)
    .map((message) => safe(message, TRUNC.PREVIEW))
    .filter(Boolean)
    .map((message) => "- [ ] " + message),
  );
 }
 inProgress.push(
  ...detModified.slice(-5).map((file) => "- [ ] Continue work in " + file),
 );
 const next =
  safe(
   extraction.lastUserMessages.at(-1) ??
   extraction.timeline.at(-1)?.summary ??
   "",
   TRUNC.PREVIEW,
  ) || "Continue from the latest preserved context.";
 const goal = whole(required.goal ?? "") || "Continue the current task.";
 // Owned honest-label rendering (pair or single evidence label); falls back
 // to today's plain line when there is no raw labeled value, so default
 // callers without goalEvidence stay byte-identical.
 const goalSection = (goalEvidence && renderGoalEvidence(goalEvidence)) || goal;
 const overflow = Object.entries(extraction.evidenceOverflow ?? {})
  .filter(([, count]) => typeof count === "number" && count > 0)
  .map(
   ([kind, count]) =>
    "- Safety bound omitted " +
    count +
    " older " +
    kind +
    " item(s) from the human summary.",
  );
 const critical = [
  ...required.unresolved.map(
   (error) => "- Unresolved error: " + safe(error.message, TRUNC.TOPIC_LABEL),
  ),
  ...required.resolved.map(
   (error) => "- Resolved error: " + safe(error.message, TRUNC.TOPIC_LABEL),
  ),
 ].filter((line) => !/: $/.test(line));
 return [
  "## Goal",
  goalSection,
  "",
  "## Constraints & Preferences",
  ...(constraints.length ? constraints : ["- None recorded."]),
  "",
  "## Progress",
  "### Done",
  "- No explicit completion recorded.",
  "### In Progress",
  ...(inProgress.length ? inProgress : ["- Continue current work."]),
  "### Blocked",
  ...(unresolved.length
   ? unresolved.map((error) => "- " + error)
   : ["- None recorded."]),
  "",
  "## Key Decisions",
  ...(decisions.length ? decisions : ["- None recorded."]),
  "",
  "## Files Modified",
  ...(detModified.length
   ? detModified.map((file) => "- " + file)
   : ["- None recorded."]),
  "",
  "## Files Read",
  ...(detRead.length
   ? detRead.map((file) => "- " + file)
   : ["- None recorded."]),
  "",
  "## Files Deleted",
  ...(detDeleted.length
   ? detDeleted.map((file) => "- " + file)
   : ["- None recorded."]),
  "",
  "## Next Steps",
  "1. " + next,
  "",
  "## Critical Context",
  ...(critical.length ? critical : ["- None recorded."]),
  "",
  "## Topics Covered",
  // Coverage disclosure lives here, outside the sections the contradiction
  // scan reads, because it is floor-authored text rather than evidence.
  ...overflow,
  ...(summaries.length
   ? summaries.map((item) => {
    const topic = safe(item.topic, TRUNC.TOPIC_LABEL) || "Segment";
    return (
     "- **" + topic + "** [" + item.priority + "]: " + safe(item.summary)
    );
   })
   : extraction.topics.map(
    (topic, index) =>
     "- Topic " + (index + 1) + ": " + safe(topic.primaryFile ?? topic.type),
   )),
 ].join("\n");
}

/**
 * Build a placeholder {@link ChunkSummary} when a batch never got an LLM
 * summary, so the assembly step still has something deterministic to merge
 * rather than dropping the segment silently. Co-located with
 * `assembleFallback` so both fallback contracts live in the algorithm layer
 * (no I/O, trivially testable).
 *
 * The placeholder text comes from the chunk's structured evidence (user
 * requests, modified files, decisions, unresolved errors in its index range),
 * not from raw transcript output. `cause` decides the label: a failed batch
 * call stays visible as "[Failed]"; a call-budget fallback is not a failure
 * and carries no failure marker.
 */
export function fallbackChunkSummary(
 ch: LlmChunk,
 extraction: StructuredExtraction,
 cause: "batch-failed" | "budget",
): ChunkSummary {
 const inRange = (index: number) =>
  index >= ch.startIndex && index <= ch.endIndex;
 const line = (text: string) => summaryEvidenceLine(text, TRUNC.TOPIC_LABEL);
 const requests = extraction.timeline
  .filter(
   (item) =>
    item.event === "user_request" &&
    inRange(item.index) &&
    // Bare acknowledgements ("ok", "devam et") are not requests and only
    // consume the evidence budget.
    !ACK_ONLY_RE.test(item.summary),
  )
  .map((item) => line(item.summary))
  .filter(Boolean)
  .slice(-3);
 const modified = extraction.modifiedFiles
  .filter((file) => inRange(file.lastModifiedIndex))
  .map((file) => file.path)
  .slice(0, 5);
 const decisions = extraction.decisions
  .filter((item) => inRange(item.index))
  .map((item) => line(item.summary))
  .filter(Boolean)
  .slice(0, 2);
 const unresolved = extraction.errors
  .filter((item) => !item.resolved && inRange(item.index))
  .map((item) => line(item.message))
  .filter(Boolean)
  .slice(0, 2);
 const evidence = [
  ...requests.map((item) => "User: " + item),
  modified.length ? "Modified: " + modified.join(", ") : "",
  ...decisions.map((item) => "Decision: " + item),
  ...unresolved.map((item) => "Unresolved: " + item),
 ]
  .filter(Boolean)
  .join("; ");
 const summary =
  // summaryEvidenceLine cuts without splitting a path token; a raw slice
  // could end mid-path and fabricate a reference the verifier flags.
  summaryEvidenceLine(evidence, TRUNC.DETAIL) ||
  summaryEvidenceLine(
   ch.messages.map((m) => extractText(m.content)).join("\n"),
   TRUNC.DETAIL,
  ) ||
  // Non-text (object) content and no in-range evidence still leave the
  // placeholder non-empty, as the [Failed] prefix used to guarantee.
  "No extractable evidence in this segment.";
 return {
  topic: ch.topic,
  startIndex: ch.startIndex,
  endIndex: ch.endIndex,
  summary: cause === "batch-failed" ? "[Failed] " + summary : summary,
  keyDecisions: decisions,
  filesModified: modified,
  filesRead: [],
  filesDeleted: [],
  priority: ch.priority,
 };
}
