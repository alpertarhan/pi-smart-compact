/**
 * Smart Compact Extension for Pi Coding Agent (EESV Architecture)
 *
 * Root composition: the compact application, session and memory packages are
 * registered here, behind the co-install guard.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handoffRecall, registerMemory } from "../packages/memory/src/index.ts";
import { registerAnchorCache, registerSession } from "../packages/session/src/index.ts";
import { registerCompact } from "../packages/compact/src/index.ts";
import { guardCoInstall } from "./co-install-guard.ts";

export { findModelById, resolveModels } from "../packages/compact/src/index.ts";

export default function smartCompactExtension(pi: ExtensionAPI): void {
  guardCoInstall(pi, guarded => registerCompact(guarded, { registerAnchorCache, registerMemory, registerSession, handoffRecall }));
}
