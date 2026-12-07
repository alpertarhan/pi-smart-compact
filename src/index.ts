/**
 * Smart Compact Extension for Pi Coding Agent (EESV Architecture)
 *
 * Root composition: registers the compact application, which composes the
 * session and memory packages in their original registration order. A surface
 * that an earlier-loaded extension already owns is left to that extension.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handoffRecall, registerMemory } from "../packages/memory/src/index.ts";
import { registerAnchorCache, registerSession } from "../packages/session/src/index.ts";
import { registerCompact } from "../packages/compact/src/index.ts";
import { claimSurface } from "../packages/shared/src/infra/co-install.ts";

export { findModelById, resolveModels } from "../packages/compact/src/index.ts";

export default function smartCompactExtension(pi: ExtensionAPI): void {
  if (!claimSurface(pi, "compact")) return;
  const session = claimSurface(pi, "session");
  const memory = claimSurface(pi, "memory");
  registerCompact(pi, {
    registerAnchorCache: session ? registerAnchorCache : () => {},
    registerSession: session ? registerSession : () => undefined,
    registerMemory: memory ? registerMemory : () => {},
    handoffRecall,
  });
}
