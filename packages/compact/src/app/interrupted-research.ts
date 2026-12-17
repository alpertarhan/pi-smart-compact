import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ToolCall } from "@earendil-works/pi-ai";
import { isUnresolvedSessionId } from "../../../shared/src/infra/session-identity.ts";
import { isPlainObject } from "../../../shared/src/utils/type-guards.ts";
import { classifyToolOperation, extractToolPath, isReadOnlyResearchTool, normalizeToolName } from "../domain/tool-semantics.ts";
import { isInjectedMessage } from "../utils/extraction.ts";
import { CONTEXT_CONTROL_TYPE, inspectContext } from "./context-operations.ts";
import type { TieredRc } from "./run-context.ts";

// Keep only the original control entry's identity in memory, not the full staged branch.
function checkpointGuard(sessionId: string, entryId: string) {
 return (entries: unknown[]) => {
  const branch = entries as SessionEntry[];
  const { checkpoint, checkpointIndex } = inspectContext(branch, sessionId);
  return !!checkpoint && branch[checkpointIndex]?.id === entryId;
 };
}

/** The checkpoint may be in the retained tail. Only the original branch can prove call/result provenance. */
export function interruptedResearch(rc: TieredRc) {
 const branch = rc.branch as SessionEntry[];
 if (!rc.sessionId || isUnresolvedSessionId(rc.sessionId)
  || !branch.some(entry => entry?.type === "custom" && entry.customType === CONTEXT_CONTROL_TYPE)) return;
 const { checkpoint, checkpointIndex } = inspectContext(branch, rc.sessionId);
 if (!checkpoint) return;

 const scrub = (text: string) => rc.services.scrubber.scrubText(text).value;
 const topic = scrub(checkpoint.label).replace(/[<>\p{C}\s]+/gu, " ").trim().slice(0, 80);
 const edited = new Set(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
 const calls = new Map<string, ToolCall>();
 const seen = new Set<string>();
 const results = new Map<string, string>();
 for (const entry of branch.slice(checkpointIndex + 1)) {
  if (entry.type !== "message") continue;
  const message = entry.message;
  const original = !edited.has(entry.id) && !("customType" in entry) && !("contextEdited" in entry);
  if (message.role === "assistant") {
   calls.clear();
   if (!original || !["stop", "toolUse"].includes(message.stopReason) || !Array.isArray(message.content) || isInjectedMessage(message)) continue;
   for (const call of message.content) {
    if (call?.type !== "toolCall" || typeof call.id !== "string" || !call.id) continue;
    if (seen.has(call.id)) {
     calls.delete(call.id);
     results.delete(call.id);
    } else {
     seen.add(call.id);
     calls.set(call.id, call);
    }
   }
  } else if (message.role === "toolResult") {
   const id = message.toolCallId;
   const call = calls.get(id);
   calls.delete(id);
   if (!call) { seen.add(id); results.delete(id); continue; }
   const tool = normalizeToolName(call.name);
   if (!original || message.isError !== false || message.nestedCalls || call.name !== message.toolName
    || call.argumentsError || call.namespace || !isPlainObject(call.arguments) || tool === "smart_context"
    || !isReadOnlyResearchTool(tool, call.arguments) || ["execute", "mutate", "delete"].includes(classifyToolOperation(call.arguments, tool))
    || typeof entry.id !== "string" || !/^[\w.:-]{1,48}$/.test(entry.id) || scrub(entry.id) !== entry.id
    || isInjectedMessage(message)) continue;
   const path = extractToolPath(call.arguments);
   if (tool === "read" && !path?.trim()) continue;
   const safePath = path && /^[\w.-][\w./-]{0,63}$/.test(path) && !path.includes("..") && scrub(path) === path;
   results.set(id, tool + (safePath ? " " + path : "") + " [" + entry.id + "]");
  }
 }
 return { topic, refs: [...results.values()].slice(-3).reverse(), isCurrent: checkpointGuard(rc.sessionId, branch[checkpointIndex].id) };
}
