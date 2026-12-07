/**
 * Standalone pi-smart-session entry: anchor cache, smart_navigation and the session
 * lifecycle handlers, without the compact application. An earlier-loaded extension
 * that already owns the session surface keeps it and this one registers nothing.
 *
 * Absent compact hooks (the options registerCompact passes): no automatic-trigger or
 * status overrides (settings come straight from loadConfig), no compaction run lock
 * (mutationBlocked), no context-pressure badge (the early-anchor gate fails closed),
 * and no cleanup controller (anchors report "no cleanup controller attached"; context
 * edits invalidate nothing). Issues have no owner here: bindIssueHost emits, nobody
 * claims, and shared/utils/issues handles them locally.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimSurface } from "../../shared/src/infra/co-install.ts";
import { loadConfig } from "../../shared/src/utils/config.ts";
import { registerAnchorCache, registerSession } from "./index.ts";

export default function smartSessionExtension(pi: ExtensionAPI): void {
  if (!claimSurface(pi, "session")) return;
  registerAnchorCache(pi, { config: loadConfig });
  // Without the root's /smart-compact, a queued pivot needs its own command to apply.
  const navigation = registerSession(pi, { config: loadConfig, applyCommand: "smart-session" });
  pi.registerCommand("smart-session", {
    description: "Smart Session: applies a context pivot queued by smart_navigation.",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      await navigation.handleCommand(args.trim(), ctx);
    },
  });
}
