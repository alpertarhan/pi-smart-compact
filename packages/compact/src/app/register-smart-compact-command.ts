import {
 buildSessionProjection,
 estimateTokens,
 SettingsManager,
 type ExtensionAPI,
 type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { VERSION } from "../../../shared/src/constants.ts";
import { compactConfig } from "../../../shared/src/app/extensions.ts";
import { errorDetail, flushIssues, notifyUser, recordIssue } from "../../../shared/src/utils/issues.ts";
import {
 GlobalSettingsCoordinator,
 showSmartCompactSettings,
} from "../ui/settings-overlay.ts";
import { homeVerbs, showHome } from "../ui/home.ts";
import { formatExtensions, savedAddons, showExtensions } from "../ui/extensions.ts";
import { formatCompactErrorForUi } from "../ui/error-format.ts";
import { findModelById, resolveModels } from "./model-routing.ts";
import { runSmartCompact } from "./run-smart-compact.ts";
import { MENU, SESSION_MENU, MOVED, parseSmartCompactCommand } from "./smart-compact-input.ts";
import {
  NO_USABLE_MODEL,
  type SmartCompactCommandDependencies,
  queueLocalCleanup,
  type ReportSink,
  showReport,
  showStatus,
  undoBackup,
} from "./smart-compact-subcommands.ts";

/** A notice in the TUI; without it the report path, so print mode gets stdout and other modes stderr. */
function say(ctx: ExtensionCommandContext, pi: ReportSink, text: string): void {
 if (ctx.hasUI && ctx.mode === "tui") notifyUser(ctx, text, "info");
 else showReport(pi, ctx, text);
}

// Pi can reject a manual request before emitting session_before_compact.
function nativePrefixUnavailable(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
 const settings = pi.getSettings?.();
 if (!settings) return false;
 const { keepRecentTokens } = SettingsManager.inMemory({ compaction: settings.compaction }).getCompactionSettings(ctx.model);
 const branch = ctx.sessionManager.getBranch();
 if (branch.at(-1)?.type === "compaction") return true;
 const { entries } = buildSessionProjection(branch);
 // Even the largest eligible tail must leave one visible entry for the summary.
 const first = entries.findIndex(e => e.sourceEntry.type !== "compaction" && e.messages.some(m => m.role !== "system"));
 if (first < 0) return true;
 let tokens = 0;
 for (let i = entries.length - 1; i > first; i--) {
  for (const message of entries[i].messages) {
   tokens += estimateTokens(message);
   if (tokens >= keepRecentTokens) return false;
  }
 }
 return true;
}

export function registerSmartCompactCommand(
 pi: ExtensionAPI,
 dependencies: SmartCompactCommandDependencies,
): void {
 const extensions = dependencies.extensions ?? {};
 const settingsCoordinator = new GlobalSettingsCoordinator();
 let firstHome = true;
 const settings = (ctx: ExtensionCommandContext, esc: "close" | "back", category?: "context" | "memory") => showSmartCompactSettings(
  ctx, dependencies.policy, settingsCoordinator,
  (path) => dependencies.onGlobalSettingsApplied?.([path], ctx), esc, extensions, category,
 );
 const addons = (ctx: ExtensionCommandContext, esc: "close" | "back") =>
  showExtensions(ctx, extensions, category => settings(ctx, "back", category), esc);
 const missingSession = (ctx: ExtensionCommandContext) => say(ctx, pi,
  "Context navigation and handoff need pi-smart-session. Run pi install npm:pi-smart-session, then /reload. See /smart-compact extensions.");
 pi.registerCommand("smart-compact", {
  description:
   "Smart compaction v" +
   VERSION +
   ". Open the menu, compact context, or manage optional extensions.",
  getArgumentCompletions(prefix: string) {
   const matches = [
    ...homeVerbs(extensions),
    "verbose",
    "debug",
    "dry-run",
    "auto",
    "fast",
    "balanced",
    "thorough",
    "--focus=",
    "--note=",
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
    if (!args.trim()) {
     if (!ctx.hasUI || ctx.mode !== "tui") return say(ctx, pi, extensions.session ? SESSION_MENU : MENU);
     let selected = "status";
     for (;;) {
      const saved = firstHome ? savedAddons(extensions) : [];
      firstHome = false;
      const choice = await showHome(ctx, dependencies.policy, selected, extensions, saved);
      if (!choice) return;
      if (choice === "status") await showStatus(pi, ctx, dependencies, "back");
      else if (choice === "settings") await settings(ctx, "back");
      else if (choice === "extensions") await addons(ctx, "back");
      else {
       args = choice;
       break;
      }
      selected = choice;
     }
    }
    if (args.trim().startsWith("context --apply=") && await extensions.session?.handleCommand(args.trim(), ctx)) return;
    // The first word names the intent: extra words after context open its screen too, never a run.
    if (/^context(?:\s|$)/i.test(args.trim())) {
     if (!extensions.session) return missingSession(ctx);
     return await extensions.session.openAnchors(ctx);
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
    if (Object.hasOwn(MOVED, input.action ?? "")) {
     say(ctx, pi, MOVED[input.action!]);
     return;
    }
    if (input.action === "status") {
     await showStatus(pi, ctx, dependencies);
     return;
    }
    if (input.action === "undo") {
     await undoBackup(ctx);
     return;
    }
    if (input.action === "trim") {
     queueLocalCleanup(ctx, dependencies);
     return;
    }
    if (input.action === "handoff") {
     if (!extensions.session) return missingSession(ctx);
     return await extensions.session.handoff(ctx, input.note, input.dryRun);
    }
    if (input.action === "extensions") {
     if (ctx.hasUI && ctx.mode === "tui") return await addons(ctx, "close");
     return showReport(pi, ctx, await formatExtensions(extensions));
    }
    if (input.action === "settings") {
     if (ctx.mode !== "tui") {
      notifyUser(ctx,
       "Smart Compact settings require TUI mode. Use settings.json for permanent defaults.",
       "warning",
      );
      return;
     }
     await settings(ctx, "close");
     return;
    }
    const config = compactConfig(extensions);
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
    const { segModel, sumModel } = resolveModels(
     ctx,
     explicitModel ?? ctx.model,
     config,
     Boolean(input.modelArg),
    );
    if (!sumModel) {
     notifyUser(ctx, NO_USABLE_MODEL, "error");
     return;
    }
    if (!input.dryRun && nativePrefixUnavailable(pi, ctx)) {
     notifyUser(ctx, "Manual compaction skipped: Pi has no earlier messages to compact. Check compaction.keepRecentTokens. No model calls were made.", "warning");
     return;
    }
    await (dependencies.runManualCompaction ?? runSmartCompact)({
     ctx,
     config,
     summaryModel: sumModel,
     segModel: segModel ?? sumModel,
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
