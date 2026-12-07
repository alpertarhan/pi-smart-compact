import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HANDOFF_RECALL_LIMIT } from "../../shared/src/constants.ts";
import { bindIssueHost } from "../../shared/src/utils/issues.ts";
import type { HandoffRecall } from "../../session/src/index.ts";
import { executeRecall, registerMemoryTools } from "./app/register-memory-tools.ts";

export { resolveHindsightTarget } from "./app/hindsight-memory.ts";
export { describeMemoryBackendReadiness, type MemoryBackendReadiness } from "./app/memory-backend.ts";
export { mnemopiTarget } from "./app/mnemopi-memory.ts";
export { isValidHindsightBankId, normalizeHindsightBaseUrl } from "./infra/hindsight-client.ts";

/** Registers smart_recall, smart_save_memory and the Hindsight receipt tracking. */
export function registerMemory(pi: ExtensionAPI): void {
  bindIssueHost(pi.events);
  registerMemoryTools(pi);
}

/** Project-memory recall for a session handoff, bounded like a smart_recall call. */
export function handoffRecall(ctx: ExtensionContext): HandoffRecall {
  return async query => (await executeRecall({ query, limit: HANDOFF_RECALL_LIMIT }, undefined, ctx)).content.map(part => part.text).join("\n");
}
