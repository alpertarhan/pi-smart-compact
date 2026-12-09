import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HandoffRecall } from "../../shared/src/app/navigation-types.ts";
import { HANDOFF_RECALL_LIMIT } from "../../shared/src/constants.ts";
import { loadConfig } from "../../shared/src/utils/config.ts";
import { bindIssueHost } from "../../shared/src/utils/issues.ts";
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
  // One deadline for the whole recall: the receipt refreshes and the query each get a full request timeout otherwise.
  return async query => (await executeRecall({ query, limit: HANDOFF_RECALL_LIMIT }, AbortSignal.timeout(loadConfig().hindsightTimeoutMs), ctx)).content.map(part => part.text).join("\n");
}
