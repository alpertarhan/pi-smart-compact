import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactConfig } from "../../../shared/src/types.ts";
import type { FooterStatusParts } from "../../../shared/src/ui/footer-status.ts";
import { recentIssues } from "../../../shared/src/utils/issues.ts";
import type { NavigationController } from "../../../session/src/index.ts";
import { contextPressure } from "./background-preparation.ts";
import type { SmartCompactPolicy } from "./smart-compact-policy.ts";

/** 41300 reads 41.3K and 9100 reads 9.1K: one decimal below 100K keeps both precise. */
function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 100_000) return (count / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  if (count < 1_000_000) return Math.round(count / 1000) + "K";
  return (count / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
}

/** The last run's token change, from the entry Pi holds for it. A run without details was not ours. */
function lastRun(ctx: ExtensionContext): string | undefined {
  const entry: unknown = ctx.sessionManager.getBranch().findLast(candidate => candidate.type === "compaction");
  const compaction = entry as { tokensBefore?: unknown; details?: { tokensSaved?: unknown } } | undefined;
  const before = compaction?.tokensBefore;
  if (typeof before !== "number" || !Number.isFinite(before) || before < 0) return undefined;
  const saved = compaction?.details?.tokensSaved;
  return typeof saved === "number" && saved >= 0 && saved <= before
    ? tokens(before) + " to " + tokens(before - saved)
    : tokens(before) + " compacted";
}

/** Reads every part of the footer line from the module that owns the fact. */
export function createFooterParts(deps: {
  config: () => CompactConfig;
  policy: Pick<SmartCompactPolicy, "footerNote">;
  /** What the delivery shows while it holds notifications. */
  held: (ctx: ExtensionContext) => string | undefined;
  navigation: () => Pick<NavigationController, "signal"> | undefined;
}): (ctx: ExtensionContext) => FooterStatusParts {
  return ctx => {
    const config = deps.config();
    const pressure = contextPressure(ctx, config);
    const issues = recentIssues().length;
    return {
      state: deps.held(ctx),
      // Pi prints ? for a context size it cannot know yet, as right after a compaction.
      pressure: pressure.percent === null
        ? "?%"
        : Math.round(pressure.percent) + "%"
          + (pressure.compaction ? " · compaction due" : pressure.cleanup ? " · cleanup available" : ""),
      run: lastRun(ctx),
      issues: issues ? issues + (issues === 1 ? " issue" : " issues") : undefined,
      note: deps.policy.footerNote(),
      mode: config.mode,
      navigation: deps.navigation()?.signal(ctx),
    };
  };
}
