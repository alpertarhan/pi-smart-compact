import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extensionLinks, standaloneTools } from "../../shared/src/app/extensions.ts";
import { claimSurface } from "../../shared/src/infra/co-install.ts";
import { loadConfig } from "../../shared/src/utils/config.ts";
import { notifyUser } from "../../shared/src/utils/issues.ts";
import { openHandoff, prepareHandoff, registerAnchorCache, registerSession, runHandoff, showAnchorList, showHandoffPanel } from "./index.ts";

export default function smartSessionExtension(pi: ExtensionAPI): void {
  if (!claimSurface(pi, "session")) return;
  const links = extensionLinks(pi);
  registerAnchorCache(pi, { config: loadConfig });
  links.hooks.applyCommand = "smart-session";
  const navigation = registerSession(pi, links.hooks);
  standaloneTools(pi, links, ["smart_navigation"]);
  const session = links.session = {
    ...navigation,
    async openAnchors(ctx) {
      if (!ctx.hasUI || ctx.mode !== "tui") {
        notifyUser(ctx, "The anchors list needs TUI mode. Use smart_navigation to view anchors.", "warning");
        return;
      }
      await showAnchorList(ctx, navigation.panel(ctx));
    },
    async handoff(ctx, note, dryRun) {
      const recall = links.memory?.recall(ctx);
      if (!note && !dryRun && ctx.hasUI && ctx.mode === "tui") {
        const prepared = await showHandoffPanel(ctx, { prepare: text => prepareHandoff(ctx, text, recall, links.compact) });
        if (prepared) await openHandoff(ctx, prepared);
        return;
      }
      await runHandoff(ctx, note, { dryRun, recall, state: links.compact });
    },
  };
  pi.registerCommand("smart-session", {
    description: "View anchors or prepare a handoff: /smart-session handoff [dry-run] [-- note]",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      const input = args.trim();
      if (await navigation.handleCommand(input, ctx)) return;
      if (!input || input === "context") return session.openAnchors(ctx);
      const handoff = /^handoff(?:\s+(dry-run))?(?:\s+--(?:\s+([\s\S]*))?)?$/.exec(input);
      if (handoff) return session.handoff(ctx, handoff[2], !!handoff[1]);
      notifyUser(ctx, "Use /smart-session or /smart-session handoff [dry-run] [-- note].", "warning");
    },
  });
}
