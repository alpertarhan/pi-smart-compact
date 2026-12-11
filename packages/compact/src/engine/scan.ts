/** Batch primitives of the synthesizer pipeline; the block engine's scan sizes and renders its own batches. */

import type { LlmMessage } from "../../../shared/src/types.ts";
import type { TokenEstimator } from "../../../shared/src/utils/tokens.ts";
import { TRUNC } from "../../../shared/src/constants.ts";
import { extractText } from "../utils/extraction.ts";
import { boundedJsonPreview } from "../domain/tool-semantics.ts";
import { filterToolCalls } from "../../../shared/src/utils/type-guards.ts";
import { transcriptRole } from "../infra/ai-messages.ts";

const TOOL_ARGS_LIMITS = { string: TRUNC.DETAIL, array: 8, keys: 12, depth: 2 };

/** The exact per-message representation used by batch prompts and planning. */
export function renderBatchMessage(message: LlmMessage): string {
 const content = extractText(message.content).slice(0, TRUNC.PREVIEW_XL);
 const toolCalls = filterToolCalls(message.content)
  .map(
   (call) =>
    call.name +
    " " +
    JSON.stringify(boundedJsonPreview(call.arguments, TOOL_ARGS_LIMITS)).slice(0, TRUNC.DETAIL),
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

export function estimateChunkTokens(
 msgs: LlmMessage[],
 estimator: TokenEstimator,
): number {
 return estimator.text(msgs.map(renderBatchMessage).join("\n"));
}
export function fitChunkBudget(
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

export function extendThroughToolResults(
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
