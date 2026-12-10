import { readerUsage } from "./context-usage.ts";
import type {
 ExtensionAPI,
 ExtensionCommandContext,
 ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
 buildRestoreMessage,
 listBackups,
 readConversationBackup,
} from "../utils/backups.ts";
import { readMetricsLog } from "../utils/cache.ts";
import { loadConfig, writeGlobalConfigValues, type GlobalConfigPath } from "../../../shared/src/utils/config.ts";
import { createModelFeasibilityResolver, type ModelFeasibility } from "./model-feasibility.ts";
import { inspectArtifactStorage } from "./artifact-storage.ts";
import { formatStorageReport } from "../ui/storage-report.ts";
import { type HomeAction, showSmartCompactHome } from "../ui/home-overlay.ts";
import { deriveProjectIdFromCwd } from "../../../shared/src/utils/fingerprint.ts";
import { errorDetail, formatRecentIssues, notifyUser } from "../../../shared/src/utils/issues.ts";
import { showReceipt } from "../ui/receipts.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import {
 loadScopedCompactionState,
 saveLoopOverrides,
} from "../utils/state.ts";
import { effectiveContextWindow, estimateTokens, safeContextPercent } from "../../../shared/src/utils/tokens.ts";
import {
 branchEntryIds,
 isUnresolvedSessionId,
 resolveSessionId,
} from "../../../shared/src/infra/session-identity.ts";
import {
 buildLocalDashboardInsights,
 buildMetricsReport,
} from "../ui/metrics-report.ts";
import { showMetricsDashboardUI } from "../ui/metrics-dashboard-overlay.ts";
import {
 GlobalSettingsCoordinator,
} from "../ui/settings-overlay.ts";
import { showBackupViewer, showRestoreAction, showRestorePicker, showUndoList } from "../ui/backup-overlays.ts";
import { showStatusList } from "../ui/status-list.ts";
import { buildStatus, formatStatusText, fullReport } from "./status-data.ts";
import { showOpenLoopsUI } from "../ui/open-loops-overlay.ts";
import { resolveModels } from "./model-routing.ts";
import { describeEffectiveState, describeReadiness, type EffectiveRuntimeState } from "./effective-state.ts";
import type { ManualTrimRequest } from "./context-trim-queue.ts";
import type { PendingSlot } from "./pending-slot.ts";
import type { runSmartCompact } from "./run-smart-compact.ts";
import type {
 CompactStateReader,
 HandoffRecall,
 NavigationController,
} from "../../../session/src/index.ts";
import type { SessionRunLock } from "../../../shared/src/app/session-run-lock.ts";
import type { SmartCompactPolicy } from "./smart-compact-policy.ts";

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

export const NO_USABLE_MODEL =
 "Smart Compact: no model is available with credentials, so nothing was compacted. Log in with /login or set a provider API key, then run /smart-compact again.";

/** Local, read-only effective state (no provider or Hindsight contact). */
export function effectiveState(
 ctx: ExtensionCommandContext,
 dependencies: SmartCompactCommandDependencies,
): Promise<string> {
 return describeEffectiveState(
  ctx,
  loadConfig(),
  dependencies.policy.snapshot(),
  dependencies.getRuntimeState?.(ctx),
 );
}

export async function showMetrics(
 pi: ReportSink,
 ctx: ExtensionCommandContext,
 action: "metrics" | "dashboard",
 dependencies: SmartCompactCommandDependencies,
): Promise<void> {
 if (action === "dashboard" && (ctx.mode !== "tui" || !ctx.hasUI)) {
  notifyUser(ctx,
   "The metrics dashboard needs TUI mode. Use /smart-compact metrics for the text report.",
   "warning",
  );
  return;
 }
 const state = "Effective state\n" + await effectiveState(ctx, dependencies);
 if (action === "metrics") {
  showReport(pi, ctx, state + "\n\n" + formatRecentIssues() + "\n\n" + buildMetricsReport());
  return;
 }
 const entries = readMetricsLog(200);
 const resolved = resolveSessionId(ctx);
 const sessionId = isUnresolvedSessionId(resolved) ? "(no session)" : resolved;
 const insights = buildLocalDashboardInsights(entries);
 await showMetricsDashboardUI(ctx, {
  entries,
  currentSessionId: sessionId,
  report: state + "\n\n" + formatRecentIssues() + "\n\n" + buildMetricsReport(entries, insights),
  insights,
 });
}

/** Read a backup or say why not. */
function loadBackup(ctx: ExtensionCommandContext, selected: string) {
 const backup = readConversationBackup(selected);
 if (!backup) notifyUser(ctx, "Could not read backup " + selected + "; it is missing or not a readable backup file", "error");
 return backup;
}

export async function restoreBackup(ctx: ExtensionCommandContext): Promise<void> {
 const backups = listBackups();
 if (!backups.length) {
  notifyUser(ctx, "No smart-compact backups found", "info");
  return;
 }
 const selected = await showRestorePicker(ctx, backups);
 if (!selected) {
  notifyUser(ctx, "Cancelled", "info");
  return;
 }
 const backup = loadBackup(ctx, selected);
 if (!backup) return;
 const action = await showRestoreAction(ctx, selected);
 if (action === "view") {
  await showBackupViewer(ctx, backup.content, selected);
  return;
 }
 if (action !== "restore") return;
 await restoreFromBackup(ctx, selected, backup);
}

/** The undo list: Enter restores the selected backup, v views it. Needs a UI. */
export async function undoBackup(ctx: ExtensionCommandContext): Promise<void> {
 const backups = listBackups(20);
 if (!backups.length) {
  notifyUser(ctx, "No smart-compact backups found", "info");
  return;
 }
 const picked = await showUndoList(ctx, backups);
 if (!picked) return;
 const backup = loadBackup(ctx, picked.path);
 if (!backup) return;
 if (picked.action === "view") await showBackupViewer(ctx, backup.content, picked.path);
 else await restoreFromBackup(ctx, picked.path, backup);
}

async function restoreFromBackup(
 ctx: ExtensionCommandContext,
 selected: string,
 backup: NonNullable<ReturnType<typeof readConversationBackup>>,
): Promise<void> {
 const estimatedTokens =
  backup.contextTokens ??
  estimateTokens(backup.content, ctx.model?.provider, ctx.model?.id);
 const contextWindow = ctx.model?.contextWindow ?? 0;
 if (contextWindow > 0 && estimatedTokens > contextWindow * 0.9) {
  notifyUser(ctx,
   "Restore blocked: backup context is about " +
   estimatedTokens.toLocaleString() +
   " tokens, above the safe limit for this " +
   contextWindow.toLocaleString() +
   "-token model.",
   "warning",
  );
  await showBackupViewer(ctx, backup.content, selected);
  return;
 }

 // Pi treats a failed fork as fatal and exits, so only fork a leaf this session still has.
 if (backup.branchLeafId && ctx.sessionManager?.getEntry?.(backup.branchLeafId)) {
  try {
   const result = await ctx.fork(backup.branchLeafId, {
    position: "at",
    withSession: async (restored) => {
     notifyUser(restored,
      "Restored the exact pre-compaction branch",
      "info",
     );
    },
   });
   if (result.cancelled) notifyUser(ctx, "Restore cancelled", "info");
   return;
  } catch (error) {
   log.debugError("Exact backup restore fork unavailable", error);
   if (
    !/Invalid entry ID for forking/i.test(
     error instanceof Error ? error.message : String(error),
    )
   ) {
    notifyUser(ctx,
     "Exact restore failed: " +
     errorDetail(error),
     "error",
    );
    return;
   }
  }
 }

 try {
  const result = await ctx.newSession({
   withSession: async (restored) => {
    await restored.sendMessage(
     buildRestoreMessage(backup.content, selected),
     {
      deliverAs: "nextTurn",
     },
    );
    notifyUser(restored, "Restored backup into a new session", "info");
   },
  });
  if (result.cancelled) notifyUser(ctx, "Restore cancelled", "info");
 } catch (error) {
  log.debugError("Backup restore into new session failed", error);
  notifyUser(ctx,
   "Restore failed: " +
   errorDetail(error),
   "error",
  );
 }
}

export async function manageOpenLoops(ctx: ExtensionCommandContext): Promise<void> {
 const projectId = deriveProjectIdFromCwd(ctx.cwd);
 if (!projectId) {
  notifyUser(ctx,
   "Project loops must be managed from a project directory",
   "warning",
  );
  return;
 }
 const sessionId = resolveSessionId(ctx);
 const ancestry = branchEntryIds(
  ctx.sessionManager.getBranch() as Array<{ id?: string }>,
 );
 const state = isUnresolvedSessionId(sessionId)
  ? null
  : loadScopedCompactionState({ projectId, sessionId }, ancestry);
 if (!state?.openLoops.length) {
  notifyUser(ctx, "No persisted open loops for this project", "info");
  return;
 }
 const overrides = await showOpenLoopsUI(
  ctx,
  state.openLoops,
  state.loopOverrides ?? [],
 );
 if (!overrides) {
  notifyUser(ctx, "Open-loop manager closed without changes", "info");
  return;
 }
 if (!saveLoopOverrides({ projectId, sessionId }, ancestry, state, overrides)) {
  notifyUser(ctx, "Open-loop overrides could not be saved; see /smart-compact metrics for the reason", "error");
  return;
 }
 notifyUser(ctx, "Open-loop overrides saved", "info");
}

/**
 * Queue local cleanup (no model call). Nothing is changed now: it applies at
 * the next natural turn boundary, so the next provider request is untrimmed.
 */
export function queueLocalCleanup(ctx: ExtensionCommandContext, dependencies: SmartCompactCommandDependencies): void {
 const result = dependencies.requestManualTrim?.(ctx) ??
 { state: "unavailable" as const, notice: "Local cleanup is not available in this session." };
 notifyUser(ctx, result.notice, result.state === "queued" ? "info" : "warning");
}

/** Where a report is shown; the same host member a receipt needs. */
export type ReportSink = Pick<ExtensionAPI, "appendEntry">;

/**
 * A read-only text report. With a UI it is a transcript entry; plain print
 * mode owns a text stdout, so the report goes there. Without a UI info notices
 * are dropped, and JSON/SDK stdout is a protocol: the report goes to stderr.
 */
export function showReport(pi: ReportSink, ctx: ExtensionCommandContext, report: string): void {
 if (ctx.mode === "print") process.stdout.write(report + "\n");
 else if (ctx.hasUI) showReceipt(pi, ctx, { kind: "report", level: "info", text: report });
 else process.stderr.write(report + "\n");
}

/** The status screen with a TUI; the same sections as one text report without one (print, RPC, SDK). */
export async function showStatus(
 pi: ReportSink,
 ctx: ExtensionCommandContext,
 dependencies: SmartCompactCommandDependencies,
): Promise<void> {
 const data = await buildStatus(ctx, dependencies);
 if (ctx.hasUI && ctx.mode === "tui") {
  await showStatusList(ctx, data, () => showReport(pi, ctx, fullReport(data)));
  return;
 }
 showReport(pi, ctx, formatStatusText(data));
}

/** Read-only storage inventory; works without a UI (print/RPC/JSON) as a message. */
export async function showStorage(pi: ReportSink, ctx: ExtensionCommandContext): Promise<void> {
 showReport(pi, ctx, formatStorageReport(await inspectArtifactStorage()));
}

/** Value of the Home "Compact now" row, or why it cannot run. */
function compactNowState(ctx: ExtensionCommandContext, dependencies: SmartCompactCommandDependencies): { value: string; blocked?: string } {
 const config = loadConfig();
 const tokens = readerUsage(ctx)?.tokens;
 const window = effectiveContextWindow(ctx.model, config);
 const value = tokens == null ? "not measured yet"
  : Math.round(tokens / 1000) + "k tokens · " + Math.round(safeContextPercent(tokens, window)) + "%"
    + (window !== ctx.model?.contextWindow ? " of " + window?.toLocaleString("en-US") + " policy window" : "");
 const runtime = dependencies.getRuntimeState?.(ctx);
 if (runtime?.running) return { value, blocked: "Compaction is already running. Wait for it to finish." };
 if (runtime?.paused) return { value, blocked: "A context change is pending. Finish or cancel it before compacting." };
 if (!ctx.modelRegistry.getAvailable().length || !resolveModels(ctx, ctx.model, config).sumModel) {
  return { value, blocked: "No model is ready. Close this menu and use /login, then choose a model in Pi. Status & help explains the available routes." };
 }
 return { value };
}

export async function showHome(
 ctx: ExtensionCommandContext,
 dependencies: SmartCompactCommandDependencies,
 coordinator: GlobalSettingsCoordinator,
): Promise<HomeAction | undefined> {
 // Local capacity snapshot (no provider, auth or memory-backend calls). It is
 // rebuilt after every successful settings write on this screen, so readiness
 // and model rows never judge against the config they were opened with.
 let snapshot: ModelFeasibility | undefined;
 let pending: Promise<void> = Promise.resolve();
 const rebuild = (): Promise<void> => {
  snapshot = undefined;
  const next = createModelFeasibilityResolver(ctx, loadConfig()).then((value) => {
   if (pending === next) snapshot = value;
  });
  pending = next;
  return next;
 };
 await rebuild();
 const feasibility: ModelFeasibility = (model, stage, mode) =>
  snapshot?.(model, stage, mode) ?? { selectable: false, reason: "Request sizes are being rechecked after a settings change; try again" };
 const onApplied = async (path: GlobalConfigPath) => {
  await dependencies.onGlobalSettingsApplied?.([path], ctx);
  await rebuild();
 };
 return showSmartCompactHome({
  ctx,
  policy: dependencies.policy,
  coordinator,
  onApplied,
  applyPatch: async (patch) => {
   const config = await writeGlobalConfigValues(patch);
   await dependencies.onGlobalSettingsApplied?.(Object.keys(patch) as GlobalConfigPath[], ctx);
   await rebuild();
   return config;
  },
  compactNow: () => compactNowState(ctx, dependencies),
  readiness: async () => {
   await pending;
   return describeReadiness(ctx, { ...loadConfig(), autoTrigger: dependencies.policy.snapshot().autoTrigger }, dependencies.getRuntimeState?.(ctx), snapshot);
  },
  feasibility,
  effectiveState: () => effectiveState(ctx, dependencies),
  navigation: dependencies.navigation?.panel(ctx),
  toolSummary: dependencies.toolSummary,
 });
}
