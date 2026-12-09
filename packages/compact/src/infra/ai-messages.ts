/**
 * Boundary adapters between the project's loose `LlmMessage` type and
 * pi-ai's strict `Message` type.
 *
 * Why these exist: pi-ai's `Context.messages` is typed `Message[]` with no
 * permissive input variant, and `AssistantMessage` requires response
 * metadata (`api` / `provider` / `model` / `usage` / `stopReason`). Several
 * call sites hold data that is *genuinely* a `Message` at runtime but is
 * typed looser (`unknown` for raw branch entries, `LlmMessage[]` for the
 * pruned pipeline). Rather than scatter blind `as` casts, each boundary
 * upcast lives here with a comment documenting the data's provenance so a
 * reader can verify soundness without re-deriving it.
 *
 * Note: the explore-tool feedback loop does NOT use these — it builds its
 * conversation buffer in native `Message[]` directly (see `phases/explore.ts`),
 * which is the preferred pattern for any new code that talks to a provider.
 */

import { contentText, type Message } from "@earendil-works/pi-ai";
import type { LlmMessage, SessionMessageEntry } from "../../../shared/src/types.ts";
import { buildSessionProjection, convertToLlm, serializeConversation, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SecretScrubber } from "../../../shared/src/domain/scrub.ts";
import { EXTENSION_MESSAGE_LABEL, RESTORE_CUSTOM_TYPE } from "../../../shared/src/constants.ts";

/** Project a full selected branch, preserving source IDs and intentional edits. */
export function contextMessageEntries(entries: readonly SessionEntry[]): SessionMessageEntry[] {
  // SAFETY: getBranch() returns host SessionManager entries in ancestry order.
  // The host's projection declares a mutable array and only reads it.
  const projection = buildSessionProjection(entries as SessionEntry[]);
  const editedIds = new Set(projection.entries.flatMap(({ sourceEntry }) =>
    sourceEntry.type === "context_edit" ? [sourceEntry.targetId] : [],
  ));
  // One message at a time: convertToLlm turns custom messages into user turns and drops customType.
  return projection.entries.flatMap(({ sourceEntry, messages }) => messages.flatMap(source =>
    convertToLlm([source]).map(message => ({
      type: "message" as const, id: sourceEntry.id, message,
      // Exempt: a restore (utils/backups.ts buildRestoreMessage) re-injects the user's own transcript at their request.
      ...(source.role === "custom" && source.customType !== RESTORE_CUSTOM_TYPE ? { customType: source.customType || "custom" } : {}),
      ...(editedIds.has(sourceEntry.id) ? { contextEdited: true } : {}),
    })),
  ));
}

/** Text transcript without the host summarizer's implicit 2,000-character tool-result cap. */
export function serializeConversationText(messages: LlmMessage[]): string {
  return messages.map(source => {
    const [message] = asSerializableMessages([source]);
    if (message.role === "toolResult") return "[Tool result]: " + contentText(message.content, "");
    if (!source.customType) return serializeConversation([message]);
    // Pi would print "[User]:" and present injected text as the user's; same shape, empty text skipped.
    const text = contentText(message.content, "");
    return text && "[" + transcriptRole(source) + "]: " + text;
  }).filter(Boolean).join("\n\n");
}

/** Role tag for LLM-facing transcripts: a custom message names its extension, never "user". */
export function transcriptRole(message: LlmMessage | undefined): string | undefined {
  return message?.customType ? EXTENSION_MESSAGE_LABEL + ": " + message.customType : message?.role;
}

/**
 * Upcast a raw branch entry's `message` to a `Message` for `convertToLlm`.
 *
 * Provenance: pi-coding-agent's `SessionMessageEntry.message` is typed
 * `AgentMessage`, and pi-ai's `Message` (`UserMessage | AssistantMessage |
 * ToolResultMessage`) is a subset of `AgentMessage` — so casting through
 * `Message` is sound and assignable to `convertToLlm`'s `AgentMessage[]`
 * parameter. A branch only ever stores real messages produced by Pi.
 */
export function asBranchMessage(message: unknown): Message {
  return message as Message;
}

/**
 * Re-widen pruned `LlmMessage[]` to `Message[]` for `serializeConversation`.
 *
 * Provenance: the messages were produced by `convertToLlm` (real `Message`s)
 * and pruning only rewrites tool-result `content` via an object spread that
 * preserves `role`, `toolCallId`, `toolName`, `isError`, and `timestamp` —
 * every field `Message` requires. `serializeConversation` reads only
 * `role` + `content` to render text, so the upcast is sound.
 */
function asSerializableMessages(msgs: LlmMessage[]): Message[] {
  // SAFETY: `convertToLlm` produced these messages and pruning preserves every
  // discriminant/identity field required by the corresponding Pi message type.
  return msgs as unknown as Message[];
}

/**
 * Clone and structurally redact messages before any host serializer flattens
 * secret-bearing argument keys into ordinary text.
 */
export function scrubLlmMessages(msgs: LlmMessage[], scrubber: SecretScrubber): LlmMessage[] {
  return scrubber.scrubValue(msgs).value;
}
