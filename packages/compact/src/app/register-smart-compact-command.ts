import type {
 ExtensionAPI,
 ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { VERSION } from "../../../shared/src/constants.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { errorDetail, flushIssues, notifyUser, recordIssue } from "../../../shared/src/utils/issues.ts";
import {
 GlobalSettingsCoordinator,
 showSmartCompactSettings,
} from "../ui/settings-overlay.ts";
import { formatCompactErrorForUi } from "../ui/error-format.ts";
import { findModelById, resolveModels } from "./model-routing.ts";
import { runSmartCompact } from "./run-smart-compact.ts";
import { openHandoff, prepareHandoff, runHandoff, showHandoffPanel, showNavigationPanel } from "../../../session/src/index.ts";
import { MENU, parseSmartCompactCommand } from "./smart-compact-input.ts";
import {
  NO_USABLE_MODEL,
  type SmartCompactCommandDependencies,
  manageOpenLoops,
  queueLocalCleanup,
  restoreBackup,
  showReport,
  showMetrics,
  showStatus,
  showStorage,
  undoBackup,
} from "./smart-compact-subcommands.ts";

export function registerSmartCompactCommand(
 pi: ExtensionAPI,
 dependencies: SmartCompactCommandDependencies,
): void {
 const settingsCoordinator = new GlobalSettingsCoordinator();
 pi.registerCommand("smart-compact", {
  description:
   "Smart compaction v" +
   VERSION +
   ". Verbs: run | status | undo | settings | handoff. A bare command lists them; an unknown first word prints the usage.",
  getArgumentCompletions(prefix: string) {
   const matches = [
    "run",
    "verbose",
    "debug",
    "dry-run",
    "status",
    "undo",
    "metrics",
    "dashboard",
    "restore",
    "loops",
    "settings",
    "storage",
    "trim",
    "handoff",
    "context",
    "fast",
    "balanced",
    "thorough",
    "--focus=",
    "--max-calls=",
    "--max-input-tokens=",
    "--max-latency=",
   ].flatMap((value) =>
    value.startsWith(prefix) ? [{ value, label: value }] : [],
   );
   return matches.length ? matches : null;
  },
  async handler(args, ctx) {
   await ctx.waitForIdle();
   flushIssues(ctx);
   try {
    if (await dependencies.navigation?.handleCommand(args.trim(), ctx)) return;
    // The first word names the intent: extra words after context open its screen too, never a run.
    if (/^context(?:\s|$)/i.test(args.trim())) {
     if (!dependencies.navigation) throw new Error("Context navigation is not attached.");
     if (!ctx.hasUI || ctx.mode !== "tui") {
      notifyUser(ctx, "Context navigation UI needs TUI mode. Agent workflows can load navigation with smart_tools.", "warning");
      return;
     }
     await showNavigationPanel(ctx, dependencies.navigation.panel(ctx));
     return;
    }
    if (!args.trim()) {
     // No word, no action: the menu in every mode.
     if (ctx.hasUI && ctx.mode === "tui") notifyUser(ctx, MENU, "info");
     else showReport(pi, ctx, MENU);
     return;
    }
    const knownProviders = new Set(
     ctx.modelRegistry.getAvailable().map((model) => model.provider),
    );
    const parsed = parseSmartCompactCommand(args, (token) => {
     const [provider, ...modelPath] = token.split("/");
     return (
      /^[a-z0-9_.-]+$/i.test(provider) &&
      modelPath.length > 0 &&
      modelPath.every((segment) => /^[a-z0-9_.:-]+$/i.test(segment)) &&
      Boolean(findModelById(ctx, token) || knownProviders.has(provider))
     );
    });
    if (!parsed.ok) {
     notifyUser(ctx, parsed.error, parsed.level ?? "error");
     return;
    }
    const input = parsed.value;
    if (input.action === "metrics" || input.action === "dashboard") {
     await showMetrics(pi, ctx, input.action, dependencies);
     return;
    }
    if (input.action === "status") {
     await showStatus(pi, ctx, dependencies);
     return;
    }
    if (input.action === "undo") {
     await (ctx.hasUI ? undoBackup(ctx) : restoreBackup(ctx));
     return;
    }
    if (input.action === "restore") {
     await restoreBackup(ctx);
     return;
    }
    if (input.action === "loops") {
     await manageOpenLoops(ctx);
     return;
    }
    if (input.action === "trim") {
     queueLocalCleanup(ctx, dependencies);
     return;
    }
    if (input.action === "storage") {
     await showStorage(pi, ctx);
     return;
    }
    if (input.action === "handoff") {
     if (!input.note && !input.dryRun && ctx.hasUI && ctx.mode === "tui") {
      const prepared = await showHandoffPanel(ctx, { prepare: note => prepareHandoff(ctx, note, dependencies.recall?.(ctx), dependencies.compactState) });
      if (prepared) await openHandoff(ctx, prepared);
      return;
     }
     await runHandoff(ctx, input.note, { dryRun: input.dryRun, recall: dependencies.recall?.(ctx), state: dependencies.compactState });
     return;
    }
    if (input.action === "settings") {
     if (ctx.mode !== "tui") {
      notifyUser(ctx,
       "Smart Compact settings require TUI mode. Use settings.json for permanent defaults.",
       "warning",
      );
      return;
     }
     await showSmartCompactSettings(
      ctx,
      dependencies.policy,
      settingsCoordinator,
      (path) => dependencies.onGlobalSettingsApplied?.([path], ctx),
     );
     return;
    }
    const config = loadConfig();
    const explicitModel = input.modelArg
     ? findModelById(ctx, input.modelArg)
     : undefined;
    if (input.modelArg && !explicitModel) {
     notifyUser(ctx,
      "Unknown model: " + input.modelArg + " — check available models",
      "error",
     );
     return;
    }
    const { segModel, sumModel, verifyModel } = resolveModels(
     ctx,
     explicitModel ?? ctx.model,
     config,
     Boolean(input.modelArg),
    );
    if (!sumModel) {
     notifyUser(ctx, NO_USABLE_MODEL, "error");
     return;
    }
    await (dependencies.runManualCompaction ?? runSmartCompact)({
     ctx,
     summaryModel: sumModel,
     segModel: segModel ?? sumModel,
     verifyModel: verifyModel ?? sumModel,
     mode: input.mode ?? config.mode,
     verbose: input.verbose,
     dryRun: input.dryRun,
     pendingRef: dependencies.pendingRef,
     isRunning: dependencies.runLock,
     onNativeApplyError: dependencies.onNativeApplyError,
     userNote: input.note,
     focus: input.focus,
     maxLlmCalls: input.maxLlmCalls,
     maxLlmInputTokens: input.maxLlmInputTokens,
     timeoutMs: input.timeoutMs,
     force: true,
    });
   } catch (error) {
    recordIssue({ key: "manual.run", message: "Manual compaction failed: " + errorDetail(error) + ".", error });
    notifyUser(ctx, formatCompactErrorForUi(error), "error");
   }
  },
 });
}
