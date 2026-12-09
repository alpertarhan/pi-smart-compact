import { readerUsage } from "./context-usage.ts";
import type {
 ExtensionAPI,
 ExtensionCommandContext,
 ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { VERSION } from "../../../shared/src/constants.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { createModelFeasibilityResolver } from "./model-feasibility.ts";
import type { ManualTrimRequest } from "./register-smart-context-tool.ts";
import { errorDetail, flushIssues, notifyUser, recordIssue } from "../../../shared/src/utils/issues.ts";
import { safeContextPercent } from "../../../shared/src/utils/tokens.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import {
 GlobalSettingsCoordinator,
 showSmartCompactSettings,
} from "../ui/settings-overlay.ts";
import { showCompactUI } from "../ui/overlays.ts";
import { formatCompactErrorForUi } from "../ui/error-format.ts";
import { findModelById, resolveModels } from "./model-routing.ts";
import type { PendingSlot } from "./pending-slot.ts";
import { runSmartCompact } from "./run-smart-compact.ts";
import { openHandoff, prepareHandoff, runHandoff, showHandoffPanel, showNavigationPanel, type CompactStateReader, type HandoffRecall, type NavigationController } from "../../../session/src/index.ts";
import type { SessionRunLock } from "../../../shared/src/app/session-run-lock.ts";
import { parseSmartCompactCommand } from "./smart-compact-input.ts";
import type { SmartCompactPolicy } from "./smart-compact-policy.ts";
import type { EffectiveRuntimeState } from "./effective-state.ts";
import type { GlobalConfigPath } from "../../../shared/src/utils/config.ts";
import {
  NO_USABLE_MODEL,
  effectiveState,
  manageOpenLoops,
  queueLocalCleanup,
  restoreBackup,
  showHome,
  showMetrics,
  showStorage,
} from "./smart-compact-subcommands.ts";
export interface SmartCompactCommandDependencies {
 runManualCompaction?: typeof runSmartCompact;
 pendingRef: PendingSlot;
 runLock: SessionRunLock;
 onNativeApplyError: (runId: string) => boolean;
 policy: SmartCompactPolicy;
 /** Live run/preparation/pause state; absent means "not attached", never assumed idle. */
 getRuntimeState?: (ctx: ExtensionContext) => EffectiveRuntimeState;
 /** Queue a zero-LLM local cleanup at the next natural turn boundary (smart_context controller). */
 requestManualTrim?: (ctx: ExtensionContext) => ManualTrimRequest;
 navigation?: NavigationController;
 /** Memory search for /smart-compact handoff; absent when no memory provider is wired. */
 recall?: (ctx: ExtensionContext) => HandoffRecall;
 /** Compaction state for the handoff ledger; absent, the seed says the ledger is unavailable. */
 compactState?: CompactStateReader;
 toolSummary?: () => string;
 /**
  * Runtime refresh after any global settings write, applied once for all
  * written paths (a one-key edit passes [path]).
  */
 onGlobalSettingsApplied?: (
  paths: GlobalConfigPath[],
  ctx: ExtensionCommandContext,
 ) => void | Promise<void>;
}

async function runInteractiveCompaction(
 ctx: ExtensionCommandContext,
 config: CompactConfig,
 dependencies: SmartCompactCommandDependencies,
): Promise<boolean> {
 const usage = readerUsage(ctx);
 const totalTokens = usage?.tokens ?? 0;
 const contextPercent = Math.round(
  safeContextPercent(totalTokens, ctx.model?.contextWindow),
 );
 const available = ctx.modelRegistry.getAvailable();
 const initialRoutes = resolveModels(ctx, ctx.model, config);
 // The picker lists only models with credentials; an empty list is a setup
 // problem, not a user cancel.
 if (!available.length || !initialRoutes.sumModel) {
  notifyUser(ctx, NO_USABLE_MODEL, "error");
  return false;
 }
 const defaultModelIndex = available.findIndex(
  (model) =>
   model.provider === initialRoutes.sumModel?.provider &&
   model.id === initialRoutes.sumModel.id,
 );
 // Snapshot before the picker: ineligible models stay visible but unselectable.
 const feasibility = await createModelFeasibilityResolver(ctx, config);
 const selected = await showCompactUI(ctx, {
  feasibility,
  contextTokens: totalTokens,
  contextPercent,
  activeModelLabel: ctx.model ? ctx.model.provider + "/" + ctx.model.id : "?",
  defaultModelIndex: Math.max(0, defaultModelIndex),
  config,
  // Computed only on request (S): it may run a local `bun --version` check.
  showEffectiveState: async () => notifyUser(ctx, "Effective state\n" + await effectiveState(ctx, dependencies), "info"),
 });
 if (!selected) return false;
 const { segModel, sumModel, verifyModel } = resolveModels(
  ctx,
  selected.model.model,
  config,
  true,
 );
 if (!sumModel) {
  notifyUser(ctx, NO_USABLE_MODEL, "error");
  return false;
 }
 // Revalidate every resolved stage route for the mode actually chosen.
 const stageRoutes = [["summary", sumModel], ["segmentation", segModel ?? sumModel], ["verification", verifyModel ?? sumModel]] as const;
 for (const [stage, model] of stageRoutes) {
  const check = feasibility(model, stage, selected.mode);
  if (!check.selectable) {
   notifyUser(ctx, `Not started: ${stage} model ${model.provider}/${model.id} cannot run ${selected.mode}: ${check.reason ?? "the planned requests do not fit"}`, "error");
   return false;
  }
 }
 await (dependencies.runManualCompaction ?? runSmartCompact)({
  ctx,
  config,
  summaryModel: sumModel,
  segModel: segModel ?? sumModel,
  verifyModel: verifyModel ?? sumModel,
  mode: selected.mode,
  pendingRef: dependencies.pendingRef,
  isRunning: dependencies.runLock,
  onNativeApplyError: dependencies.onNativeApplyError,
  force: true,
 });
 return true;
}

export function registerSmartCompactCommand(
 pi: ExtensionAPI,
 dependencies: SmartCompactCommandDependencies,
): void {
 const settingsCoordinator = new GlobalSettingsCoordinator();
 pi.registerCommand("smart-compact", {
  description:
   "Smart compaction v" +
   VERSION +
   ". Usage: /smart-compact [model|settings|handoff [dry-run] [-- note]] [mode] [flags] [--focus=topic] [--max-calls=N] [--max-input-tokens=N] [--note=text | -- text]",
  getArgumentCompletions(prefix: string) {
   const matches = [
    "verbose",
    "debug",
    "dry-run",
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
    if (args.trim() === "context") {
     if (!dependencies.navigation) throw new Error("Context navigation is not attached.");
     if (!ctx.hasUI || ctx.mode !== "tui") {
      notifyUser(ctx, "Context navigation UI needs TUI mode. Agent workflows can load navigation with smart_tools.", "warning");
      return;
     }
     await showNavigationPanel(ctx, dependencies.navigation.panel(ctx));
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
     notifyUser(ctx, parsed.error, "error");
     return;
    }
    const input = parsed.value;
    if (input.action === "metrics" || input.action === "dashboard") {
     await showMetrics(ctx, input.action, dependencies);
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
     await showStorage(ctx);
     return;
    }
    if (input.action === "handoff") {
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
    // Without a UI (print/RPC/SDK) the home screen cannot open: run with
    // the configured defaults, exactly like an explicit mode argument.
    if (!args.trim() && ctx.hasUI && ctx.mode === "tui") {
     while (true) {
      const action = await showHome(ctx, dependencies, settingsCoordinator);
      if (action === "compact") {
       if (!await runInteractiveCompaction(ctx, loadConfig(), dependencies)) continue;
      } else if (action === "metrics" || action === "dashboard") await showMetrics(ctx, action, dependencies);
      else if (action === "restore") await restoreBackup(ctx);
      else if (action === "loops") await manageOpenLoops(ctx);
      else if (action === "storage") await showStorage(ctx);
      else if (action === "trim") queueLocalCleanup(ctx, dependencies);
      else if (action === "navigation" && dependencies.navigation) await showNavigationPanel(ctx, dependencies.navigation.panel(ctx));
      else if (action === "handoff") {
       const prepared = await showHandoffPanel(ctx, { prepare: note => prepareHandoff(ctx, note, dependencies.recall?.(ctx), dependencies.compactState) });
       if (prepared) await openHandoff(ctx, prepared);
      }
      break;
     }
     return;
    }
    if (!args.trim() && ctx.hasUI) {
     await runInteractiveCompaction(ctx, config, dependencies);
     return;
    }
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
