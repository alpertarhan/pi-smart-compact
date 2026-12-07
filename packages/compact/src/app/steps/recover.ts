/**
 * Step 3: convert the window to LLM messages.
 *
 * Stage: `WindowedRc` → `RecoveredRc`.
 *
 * Drops Smart Compact's own context-pressure hints and tags custom messages
 * with their provenance.
 */

import type { WindowedRc, RecoveredRc } from "../run-context.ts";
import { advance } from "../run-context.ts";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { asBranchMessage } from "../../infra/ai-messages.ts";
import type { LlmMessage } from "../../../../shared/src/types.ts";
import { ATTENTION_CUSTOM_TYPE } from "../context-operations.ts";

/** Read-only source recovery shared by preflight and execution. */
export function recoverSourceMessages(
 entries: WindowedRc["toCompact"],
): { messages: Array<{ entryId: string; message: LlmMessage }> } {
 // Our own context-pressure hints describe a past moment of this session, never work to carry.
 const hints = new Set(entries.flatMap(entry => entry.id && entry.customType === ATTENTION_CUSTOM_TYPE ? [entry.id] : []));
 // Provenance rides on the message so extraction never mines a custom message as user intent.
 const customTypes = new Map(entries.flatMap(entry => entry.id && entry.customType ? [[entry.id, entry.customType] as const] : []));
 const withProvenance = (entryId: string, message: LlmMessage): LlmMessage => {
  const customType = customTypes.get(entryId);
  return customType ? { ...message, customType } : message;
 };
 const resolved = entries.flatMap(entry => {
  if (!entry.id || hints.has(entry.id)) return [];
  return (convertToLlm([asBranchMessage(entry.message)]) as LlmMessage[])
   .map(message => ({ entryId: entry.id, message: withProvenance(entry.id, message) }));
 });

 return { messages: resolved };
}

export async function recoverSessionLog(rc: WindowedRc): Promise<RecoveredRc> {
 const { messages: resolved } = recoverSourceMessages(rc.toCompact);

 Object.assign(rc, {
  llmMessages: resolved.map(item => item.message),
  llmEntryIds: resolved.map(item => item.entryId),
 });
 return advance<WindowedRc, RecoveredRc>(rc, "_recovered");
}
