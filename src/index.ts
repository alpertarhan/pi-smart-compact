/**
 * Smart Compact Extension for Pi Coding Agent (EESV Architecture)
 *
 * Root composition: registers the compact application, which composes the
 * session and memory packages in their original registration order.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handoffRecall, registerMemory } from "../packages/memory/src/index.ts";
import { registerAnchorCache, registerSession } from "../packages/session/src/index.ts";
import { registerCompact } from "../packages/compact/src/index.ts";

export { findModelById, resolveModels } from "../packages/compact/src/index.ts";

export default function smartCompactExtension(pi: ExtensionAPI): void {
  registerCompact(pi, { registerAnchorCache, registerMemory, registerSession, handoffRecall });
}
