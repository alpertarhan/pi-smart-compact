import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HandoffRecall } from "../../shared/src/app/navigation-types.ts";
import { HANDOFF_RECALL_LIMIT } from "../../shared/src/constants.ts";
import { bindIssueHost } from "../../shared/src/utils/issues.ts";
import { executeRecall, registerMemoryTools } from "./app/register-memory-tools.ts";

export { resolveHindsightTarget } from "./app/hindsight-memory.ts";
export { describeMemoryBackendReadiness, type MemoryBackendReadiness } from "./app/memory-backend.ts";
export { mnemopiTarget } from "./app/mnemopi-memory.ts";
export { isValidHindsightBankId, normalizeHindsightBaseUrl } from "./infra/hindsight-client.ts";

/** Registers smart_recall, smart_save_memory and the Hindsight receipt tracking. */
export function registerMemory(pi: ExtensionAPI): (ctx: ExtensionContext) => HandoffRecall {
  bindIssueHost(pi.events);
  // Receipt checks can outlive the tool or handoff that requested them, but not the session.
  let session = new AbortController();
  pi.on("session_shutdown", () => {
    session.abort();
    session = new AbortController();
  });
  registerMemoryTools(pi, () => session.signal);
  return ctx => handoffRecall(ctx, session.signal);
}

/** Each backend applies its own deadline, just as it does for smart_recall. */
export function handoffRecall(ctx: ExtensionContext, signal?: AbortSignal): HandoffRecall {
  return async query => (await executeRecall({ query, limit: HANDOFF_RECALL_LIMIT }, signal, ctx)).content.map(part => part.text).join("\n");
}
