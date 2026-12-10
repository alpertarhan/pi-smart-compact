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
import type { GlobalConfigPath } from "../../../shared/src/utils/config.ts";
import { errorDetail, notifyUser } from "../../../shared/src/utils/issues.ts";
import { showReceipt } from "../ui/receipts.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import { estimateTokens } from "../../../shared/src/utils/tokens.ts";
import { showBackupViewer, showUndoList } from "../ui/backup-overlays.ts";
import { showStatusList } from "../ui/status-list.ts";
import { buildStatus, formatStatusText, fullReport } from "./status-data.ts";
import type { EffectiveRuntimeState } from "./effective-state.ts";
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

/** Read a backup or say why not. */
function loadBackup(ctx: ExtensionCommandContext, selected: string) {
 const backup = readConversationBackup(selected);
 if (!backup) notifyUser(ctx, "Could not read backup " + selected + "; it is missing or not a readable backup file", "error");
 return backup;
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
    // Pi treats a throw in here as fatal, so the step keeps its own error.
    try {
     await restored.sendMessage(
      buildRestoreMessage(backup.content, selected),
      {
       deliverAs: "nextTurn",
      },
     );
    } catch (error) {
     log.debugError("Backup restore message failed", error);
     notifyUser(restored,
      "Opened a session but could not restore the backup: " +
      errorDetail(error),
      "error",
     );
     return;
    }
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
