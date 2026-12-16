import type { SessionManager, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { CONTEXT_CONTROL_TYPE } from "../src/app/context-operations.ts";
import { fingerprintContext } from "../src/app/pending-slot.ts";
import { contextMessageEntries } from "../src/infra/ai-messages.ts";

export function contextHistory(api: AssistantMessage["api"]) {
  let sequence = 0;
  function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
    return {
      role: "assistant", content, api, provider: "test", model: "test", stopReason, timestamp: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
  }

  type RecordedCall = { name: string; args: ToolCall["arguments"] | null | undefined; text: string; isError?: boolean };
  function batch(session: SessionManager, calls: RecordedCall[], extra: AssistantMessage["content"] = []) {
    const ids = calls.map(() => "call-" + sequence++);
    // Damaged history can contain null or missing arguments despite the host type.
    session.appendMessage(assistant([...extra, ...calls.map((item, index) => ({
      type: "toolCall" as const, id: ids[index], name: item.name, arguments: item.args as ToolCall["arguments"],
    }))], "toolUse"));
    calls.forEach((item, index) => session.appendMessage({
      role: "toolResult", toolName: item.name, toolCallId: ids[index], content: [{ type: "text", text: item.text }], isError: item.isError ?? false, timestamp: 1,
    }));
    return ids;
  }

  function call(session: SessionManager, name: string, args: RecordedCall["args"], text: string, extra?: AssistantMessage["content"], isError = false) {
    return batch(session, [{ name, args, text, isError }], extra)[0];
  }
  return { assistant, batch, call };
}

export function apply(session: SessionManager, entries: SessionBoundaryDraft[]) {
  for (const entry of entries) {
    if (entry.type === "context_edit") session.appendContextEdit(entry.targetId, entry.replacement);
    else if (entry.type === "custom") session.appendCustomEntry(entry.customType, entry.data);
    else if (entry.type === "custom_message") session.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details);
    else throw new Error("Unexpected draft " + entry.type);
  }
}

export function checkpoint(session: SessionManager, id: string, label = id) {
  session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "checkpoint", checkpoint: {
    id, label, sessionId: session.getSessionId(), originId: session.getLeafId(), snapshot: fingerprintContext(contextMessageEntries(session.getBranch())),
  } });
}

export const resultEntryId = (session: SessionManager, callId: string) => session.getBranch()
  .find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === callId)!.id;

export const big = (label: string) => (label + " output line\n").repeat(400); // > MIN_TRIM_CHARS
