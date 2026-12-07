/**
 * Smart Compact Extension for Pi Coding Agent (EESV Architecture)
 *
 * Architecture: Extract -> Explore -> Synthesize -> Verify
 */

import { readerUsage } from "../packages/compact/src/app/context-usage.ts";
import {
 convertToLlm,
 type ExtensionAPI,
 type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PendingCompaction, PreparationDiscardReason } from "../packages/shared/src/types.ts";
import {
 MIN_TOKEN_THRESHOLD,
 CACHE_INACTIVE_ROUTE_MIN_REQUESTS,
 AUTO_TRIGGER_TIMEOUT_CAP_MS,
} from "../packages/shared/src/constants.ts";
import { loadConfig } from "../packages/shared/src/utils/config.ts";
import { effectiveContextWindow, getProviderCaps, safeContextPercent } from "../packages/shared/src/utils/tokens.ts";
import { appendMetricsSnapshot, readMetricsLog } from "../packages/compact/src/utils/cache.ts";
import { runSmartCompact } from "../packages/compact/src/app/run-smart-compact.ts";
import { registerCompactionDelivery } from "../packages/compact/src/app/compaction-delivery.ts";
import { applyGlobalSettingsRuntime } from "../packages/compact/src/app/global-settings-runtime.ts";
import {
 clearCompactProgress,
 notifyAppliedCompaction,
 notifySummaryFallback,
} from "../packages/compact/src/ui/overlays.ts";
import { registerMessageRenderers } from "../packages/compact/src/ui/message-renderers.ts";
import {
 branchEntryIds,
 resolveSessionId,
 isUnresolvedSessionId,
 resolveSessionScope,
} from "../packages/shared/src/infra/session-identity.ts";
import {
 createPendingSlot,
 pendingMatchesBranch,
 revalidatePending,
 type PendingSlot,
 type ConsumeResult,
} from "../packages/compact/src/app/pending-slot.ts";
import { createSessionRunLock } from "../packages/shared/src/app/session-run-lock.ts";
import { commitAppliedCompaction } from "../packages/compact/src/app/steps/persist.ts";
import {
 createCompactionCommitStore,
 type CommitDiscardReason,
} from "../packages/compact/src/app/compaction-commit-store.ts";
import {
 OnlineDamageMonitor,
 logDamageReport,
 writeRemediationHints,
} from "../packages/compact/src/utils/damage.ts";
import { bindIssueHost, errorDetail, flushIssues, notifyUser, ownIssues, recordIssue, reportIssue } from "../packages/shared/src/utils/issues.ts";
import * as log from "../packages/shared/src/utils/logger.ts";
import { deriveProjectIdFromCwd } from "../packages/shared/src/utils/fingerprint.ts";
import {
 isCompactionStateRecord,
 loadScopedCompactionState,
 renderContinuityCapsule,
} from "../packages/compact/src/utils/state.ts";
import { createNativeContinuityBridge } from "../packages/compact/src/app/native-continuity-bridge.ts";
import { createSettledAutoTrigger } from "../packages/compact/src/app/settled-auto-trigger.ts";
import { contextPressure, createBackgroundPreparation } from "../packages/compact/src/app/background-preparation.ts";
import { createHostCacheLedger, formatCacheLedgerSummary } from "../packages/compact/src/app/host-cache-ledger.ts";
import { injectVisualArchive } from "../packages/compact/src/app/visual-archive.ts";
import { SecretScrubber } from "../packages/shared/src/domain/scrub.ts";
import { compactionUsage } from "../packages/compact/src/domain/compaction-usage.ts";
import { registerArtifactOffload } from "../packages/compact/src/app/tool-artifacts.ts";
import { handoffRecall, registerMemory } from "../packages/memory/src/index.ts";
import { resolveModels } from "../packages/compact/src/app/model-routing.ts";
import { registerSmartCompactTool } from "../packages/compact/src/app/register-smart-compact-tool.ts";
import { registerSmartContextTool } from "../packages/compact/src/app/register-smart-context-tool.ts";
import { registerSmartCompactCommand } from "../packages/compact/src/app/register-smart-compact-command.ts";
import { createSmartCompactPolicy } from "../packages/compact/src/app/smart-compact-policy.ts";
import { createContextToolExposure, registerContextToolLoader } from "../packages/compact/src/app/lazy-tools.ts";
import { registerAnchorCache, registerSession, type NavigationController } from "../packages/session/src/index.ts";
import { registerProviderContextEditing } from "../packages/compact/src/app/provider-context-editing.ts";
import { applyCacheRoutingKey } from "../packages/compact/src/app/cache-routing.ts";
import { buildSummaryAnchor } from "../packages/compact/src/app/summary-anchor.ts";
export { findModelById, resolveModels } from "../packages/compact/src/app/model-routing.ts";

/** Provider-reported usage of the staged run for Pi's session totals; never a local estimate. */
function usageFor(pending: PendingCompaction, ctx: ExtensionContext) {
 const snapshot = pending.metricsSnapshot;
 if (!snapshot) return undefined;
 try {
  return compactionUsage(snapshot, (provider, model) => ctx.modelRegistry.find(provider, model));
 } catch (error) {
  log.debugError("Compaction usage mapping failed", error);
  return undefined;
 }
}

/**
 * Translate a `ConsumeResult` into logging, a notification only when something
 * notable happened (no toast for "nothing pending"), and the payload or `null`.
 *
 * Lives here, not in `PendingSlot.consume`, so the slot stays a pure,
 * host-agnostic state machine.
 */
function unwrapConsumed(
 result: ConsumeResult,
 ctx: ExtensionContext,
): PendingCompaction | null {
 switch (result.kind) {
  case "ok": {
   // Same-session is necessary but insufficient: a fork can retain the
   // session id while moving to a sibling branch. Both producer provenance
   // and the replacement boundary must remain in active ancestry.
   if (!pendingMatchesBranch(result.pending, ctx.sessionManager.getBranch())) {
    reportIssue({
     key: "pending.branch-mismatch",
     message: "Prepared summary was for a different branch or context and was discarded. Pi's own compaction runs instead. No action needed.",
    }, ctx);
    return null;
   }
   return result.pending;
  }
  case "empty":
   return null;
  case "expired":
   reportIssue({
    key: "pending.expired",
    message: "Prepared summary expired after " + Math.round(result.ageMs / 1000) + "s and was discarded. Pi's own compaction runs instead. Run /smart-compact again if needed.",
   }, ctx);
   return null;
  case "mismatch":
   log.debug("Discarding pending smart compaction prepared for a different session");
   return null;
 }
}

export default function smartCompactExtension(pi: ExtensionAPI) {
 bindIssueHost(pi.events);
 ownIssues(pi.events);
 registerMessageRenderers(pi);
 const delivery = registerCompactionDelivery(pi);
 // Opt-in `pendingFingerprintTtlMs` lets a prepared summary serve past its
 // wall-clock TTL while the live branch still matches its captured prefix;
 // revalidatePending runs at every consume site regardless.
 const pendingRef: PendingSlot = createPendingSlot({
  ttlMs: () => loadConfig().pendingTtlMs,
  maxAgeMs: () => loadConfig().pendingFingerprintTtlMs,
  stillFresh: (pending, ctx) => pendingMatchesBranch(pending, ctx.sessionManager.getBranch()),
 });
 const isRunning = createSessionRunLock();
 let navigation: NavigationController;
 const pivotQueued = (ctx: ExtensionContext) => navigation?.isPending(ctx) ?? false;
 let preparationGeneration = 0;
 const damageMonitor = new OnlineDamageMonitor();
 const settledAutoTrigger = createSettledAutoTrigger({ compact: delivery.compact });
 const hostCache = createHostCacheLedger();
 const policy = createSmartCompactPolicy(pi, () => toolExposure.apply());
 const toolExposure = createContextToolExposure(pi, { compactionAccess: () => policy.snapshot().agentToolAccess });
 const automaticConfig = () => {
  const config = loadConfig();
  return {
   ...config, autoTrigger: policy.isAutoTriggerEnabled(),
   showStatus: policy.branchOverrides().showStatus ?? config.showStatus
  };
 };
 const activeToolDefinitions = () => {
  const active = new Set(pi.getActiveTools());
  return pi.getAllTools().filter(tool => active.has(tool.name))
   .map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
 };
 const background = createBackgroundPreparation({
  toolSignature: () => JSON.stringify(activeToolDefinitions()),
  async prepare(ctx, config, signal) {
   if (signal.aborted || isRunning.isSessionActive(resolveSessionId(ctx))) return null;
   const { sumModel, segModel, verifyModel } = resolveModels(ctx, undefined, config);
   if (!sumModel || !segModel || !verifyModel) return null;
   // A cancelled background run must never clear or replace a foreground payload.
   const localPending = createPendingSlot({ ttlMs: config.pendingTtlMs });
   const outcome = await runSmartCompact({
    ctx, config, summaryModel: sumModel, segModel, verifyModel,
    mode: config.mode, autoTriggered: true,
    pendingRef: localPending, isRunning, abortSignal: signal,
    timeoutMs: Math.min(config.autoTriggerTimeoutMs, AUTO_TRIGGER_TIMEOUT_CAP_MS),
   });
   return outcome.kind === "staged" ? outcome.pending : null;
  },
 });
 const observeBackground = (ctx: ExtensionContext): void => {
  try {
   if (pivotQueued(ctx)) { background.cancel("session"); return; }
   if (pendingRef.isPresent(resolveSessionId(ctx))) { background.cancel("superseded"); return; }
   background.observe(ctx, automaticConfig());
  } catch (error) {
   background.cancel("cancelled");
   reportIssue({
    key: "background.observe",
    severity: "error",
    message: "Background preparation stopped (" + errorDetail(error) + "). Automatic compaction falls back to on-demand runs. Please report this if it repeats.",
    error,
   }, ctx);
  }
 };
 // Filesystem-backed, one-shot handoff survives extension reloads/process
 // restarts while project/session/branch scope prevents sibling leakage.
 const nativeContinuity = createNativeContinuityBridge();
 registerAnchorCache(pi, { config: loadConfig });
 registerProviderContextEditing(pi, { config: loadConfig });
 // Cache routing stickiness (opt-in): stamp prompt_cache_key on OpenAI-shaped
 // session payloads. In-place and undefined-returning so it cannot fight the
 // replay and anchor hooks over the returned payload.
 pi.on("before_provider_request", (event, ctx) => {
  applyCacheRoutingKey(event.payload, ctx, () => loadConfig().promptCacheRoutingEnabled);
 });
 const applyFailureWrites = new Map<string, Promise<boolean>>();
 const recordApplyFailure = (
  pending: PendingCompaction,
  reason: CommitDiscardReason,
 ): Promise<boolean> | null => {
  if (!pending.metricsSnapshot) return null;
  const cancelled = reason === "aborted" || reason === "shutdown";
  // A foreign win wasted the candidate without any failure of ours; the
  // dashboard treats "discarded" as neutral, like dropped preparations.
  const write = appendMetricsSnapshot(pending.sessionId, {
   ...pending.metricsSnapshot,
   status: reason === "foreign" ? "discarded" : cancelled ? "cancelled" : "error",
   failureKind: reason === "foreign"
    ? undefined
    : cancelled
     ? "cancelled"
     : reason === "evicted"
      ? "internal"
      : "persistence",
   fallbackReason: "native-apply:" + reason,
  });
  applyFailureWrites.set(pending.runId, write);
  void write.finally(() => {
   if (applyFailureWrites.get(pending.runId) === write) {
    applyFailureWrites.delete(pending.runId);
   }
  });
  return write;
 };
 const commitCandidates = createCompactionCommitStore({
  ttlMs: () => loadConfig().pendingTtlMs,
  onDiscard: (pending, reason) => {
   void recordApplyFailure(pending, reason);
  },
 });
 const onNativeApplyError = (runId: string): boolean =>
  Boolean(commitCandidates.discard(runId, "apply-error"));
 // Another compaction won the lifecycle. A staged Continuity candidate for
 // this session was displaced: its provider work is recorded as discarded and
 // the user learns the applied summary is not the one Continuity prepared.
 const FOREIGN_ACTOR = { extension: "Another extension's compaction", native: "Pi's built-in compaction" } as const;
 const noteForeignCompaction = async (ctx: ExtensionContext, sessionId: string, source: keyof typeof FOREIGN_ACTOR): Promise<void> => {
  const actor = FOREIGN_ACTOR[source];
  const displaced = commitCandidates.clearSession(sessionId, "foreign");
  if (displaced.length > 0) {
   clearCompactProgress(ctx);
   const calls = displaced.reduce((sum, pending) => sum + (pending.metricsSnapshot?.totalCalls ?? 0), 0);
   reportIssue({
    key: "compact.foreign-displaced",
    message: actor + " was applied instead of Continuity's prepared summary; that summary (" + calls + " model call" + (calls === 1 ? "" : "s") + ") was discarded and its continuity state was not saved.",
   }, ctx);
   await Promise.all(displaced.flatMap((pending) => applyFailureWrites.get(pending.runId) ?? []));
   return;
  }
  if (source === "extension") {
   reportIssue({
    key: "compact.foreign-extension",
    message: actor + " was applied; Continuity did not summarize it and recorded no continuity state or metrics for it.",
   }, ctx);
  } else if (automaticConfig().autoTrigger) {
   reportIssue({
    key: "compact.foreign-native",
    message: actor + " was applied without a Continuity summary (none was ready when Pi asked). Earlier continuity state still carries over. Run /smart-compact manually if this repeats.",
   }, ctx);
  }
 };
 const activateOnlineDamage = (pending: PendingCompaction): void => {
  if (!loadConfig().onlineDamageMonitor || !pending.projectId) return;
  damageMonitor.activate(
   pending.sessionId,
   pending.projectId,
   pending.details,
  );
 };
 const invalidateSession = (sessionId: string, reason: PreparationDiscardReason = "session"): void => {
  preparationGeneration++;
  background.cancel(reason);
  pendingRef.clear(sessionId);
  commitCandidates.clearSession(sessionId, "aborted");
 };
 const invalidatePreparation = (ctx: ExtensionContext, reason: PreparationDiscardReason = "session"): void =>
  invalidateSession(resolveSessionId(ctx), reason);
 const stageForNativeApply = (
  pending: PendingCompaction,
  signal: AbortSignal,
 ): boolean => {
  try {
   commitCandidates.stage(pending);
   const discardOnAbort = () => {
    commitCandidates.discard(pending.runId, "aborted");
   };
   if (signal.aborted) discardOnAbort();
   else signal.addEventListener("abort", discardOnAbort, { once: true });
   return !signal.aborted;
  } catch (error) {
   reportIssue({
    key: "apply.stage",
    severity: "error",
    message: "Could not stage the summary for apply (" + errorDetail(error) + "). Pi's own compaction runs instead. Please report this if it repeats.",
    error,
   });
   void recordApplyFailure(pending, "apply-error");
   return false;
  }
 };

 pi.on("context", (event, ctx) => {
  const config = loadConfig();
  if (!config.visualArchiveEnabled) return;
  try {
   const messages = injectVisualArchive(event.messages, ctx.sessionManager.getBranch(), ctx, true,
    new SecretScrubber(config.scrubSecrets, config.scrubPii));
   return messages === event.messages ? undefined : { messages };
  } catch (error) {
   reportIssue({
    key: "visual.context",
    message: "Visual archive could not be attached (" + errorDetail(error) + "). The text context is used unchanged. Disable visualArchiveEnabled if this repeats.",
    error,
   }, ctx);
  }
 });
 registerMemory(pi);
 registerContextToolLoader(pi, toolExposure);
 navigation = registerSession(pi, {
  config: automaticConfig,
  mutationBlocked: ctx => isRunning.isSessionActive(resolveSessionId(ctx)) ? "Compaction is running; wait for it to finish." : undefined,
  contextPressure: ctx => contextPressure(ctx, automaticConfig()),
  onAnchor: (ctx, originId, callId, signal, userConfirmed) => {
   // A recorded anchor ends a unit of work: a due compaction may fold there.
   settledAutoTrigger.noteUnitBoundary(resolveSessionId(ctx));
   return smartContext.requestAnchorTrim(ctx, originId, callId, signal, userConfirmed).notice;
  },
  onContextChange: ctx => invalidatePreparation(ctx, "branch"),
  onContextEdit: (_ctx, kind) => hostCache.noteContextEdit(kind),
 });
 registerArtifactOffload(pi, automaticConfig, () => toolExposure.reachable("history"));
 // Execution and model guidance share this gate; prepared work wins over cleanup.
 const canAutoTrim = (ctx: ExtensionContext) => toolExposure.reachable("history") && !background.hasWork()
  && !pendingRef.isPresent(resolveSessionId(ctx)) && !isRunning.isSessionActive(resolveSessionId(ctx));
 const smartContext = registerSmartContextTool(pi, {
  config: automaticConfig,
  isPaused: pivotQueued,
  canAgentMutate: () => policy.snapshot().agentToolAccess !== "disabled",
  // Digests point the model at smart_context; like offload, automatic trims need it reachable.
  canAutoTrim,
  onContextChange: ctx => invalidatePreparation(ctx, "branch"),
  onContextEdit: (ctx, kind) => {
   hostCache.noteContextEdit(kind);
   if (kind === "rewind") settledAutoTrigger.noteUnitBoundary(resolveSessionId(ctx));
  },
  onCacheWarm: (ctx, at) => { if (hostCache.sessionId() === resolveSessionId(ctx)) hostCache.noteCacheWarm(at); },
 });

 registerSmartCompactCommand(pi, {
  runManualCompaction: delivery.runManual,
  pendingRef,
  runLock: isRunning,
  onNativeApplyError,
  policy,
  requestManualTrim: ctx => smartContext.requestManualTrim(ctx),
  deferredTrim: ctx => smartContext.deferredTrim(resolveSessionId(ctx)),
  navigation,
  recall: handoffRecall,
  compactState: { loadScoped: loadScopedCompactionState, renderCapsule: renderContinuityCapsule, isStateRecord: isCompactionStateRecord },
  toolSummary: () => toolExposure.summary(),
  getRuntimeState: ctx => ({
   running: isRunning.isSessionActive(resolveSessionId(ctx)),
   preparation: background.status(resolveSessionId(ctx)),
   paused: pivotQueued(ctx),
   cacheLedger: hostCache.sessionId() === resolveSessionId(ctx) ? formatCacheLedgerSummary(hostCache.summary()) : [],
  }),
  onGlobalSettingsApplied(paths, ctx) {
   invalidatePreparation(ctx, "config");
   try {
    applyGlobalSettingsRuntime(paths, ctx, policy, toolExposure);
    navigation.refresh(ctx);
   } catch (error) {
    reportIssue({
     key: "settings.apply:" + paths.join(","),
     message: "Settings were saved but could not be applied live (" + errorDetail(error) + "). Start a new session to apply them.",
     error,
    }, ctx);
   }
  },
 });

 pi.on("session_start", (_event, ctx) => {
  flushIssues(ctx);
  invalidatePreparation(ctx);
  hostCache.reset(resolveSessionId(ctx));
  toolExposure.atBoundary();
  policy.restore(ctx);
  navigation.refresh(ctx);
 });

 pi.on("session_tree", (_event, ctx) => {
  invalidatePreparation(ctx);
  toolExposure.atBoundary();
  policy.restore(ctx);
  navigation.refresh(ctx);
 });
 pi.on("session_before_switch", (_event, ctx) => { invalidatePreparation(ctx); });
 pi.on("session_before_tree", (_event, ctx) => { invalidatePreparation(ctx); });
 pi.on("session_before_fork", (_event, ctx) => { invalidatePreparation(ctx); });
 pi.on("model_select", (_event, ctx) => { invalidatePreparation(ctx, "config"); });
 pi.on("turn_end", (event, ctx) => {
  flushIssues(ctx);
  if (event.entries?.some(entry => entry.type === "context_edit" || entry.type === "compaction")) background.cancel("branch");
  else observeBackground(ctx);
 });

 pi.on("agent_settled", async (_event, ctx) => {
  if (pivotQueued(ctx)) return;
  observeBackground(ctx);
  try {
   await settledAutoTrigger.request(ctx, automaticConfig());
  } catch (error) {
   reportIssue({
    key: "auto.settled",
    message: "Automatic compaction request failed (" + errorDetail(error) + "). Conversation unchanged. Run /smart-compact manually if context is high.",
    error,
   }, ctx);
  }
 });

 pi.on("session_before_compact", async (event, ctx) => {
  if (pivotQueued(ctx)) return { cancel: true };
  const config = automaticConfig();
  // Explicit instructions require a fresh summary, never a speculative one.
  if (event.customInstructions?.trim()) invalidatePreparation(ctx, "superseded");
  const generation = preparationGeneration;
  const prepared = background.take(ctx, config);
  const foreground = unwrapConsumed(pendingRef.consume(ctx), ctx);
  if (prepared && foreground) background.noteHandoffUnused(prepared.runId, "superseded");
  const candidate = foreground ?? prepared;
  const consumed = candidate && revalidatePending(candidate, ctx, event.preparation?.settings?.reserveTokens);
  if (!consumed && prepared && candidate === prepared) background.noteHandoffUnused(prepared.runId, "stale");
  if (consumed && stageForNativeApply(consumed, event.signal)) {
   return {
    compaction: {
     summary: consumed.summary,
     firstKeptEntryId: consumed.firstKeptEntryId,
     tokensBefore: consumed.tokensBefore,
     details: consumed.details,
     usage: usageFor(consumed, ctx),
    },
   };
  }
  if (!config.autoTrigger) return;
  try {
   const usage = readerUsage(ctx);
   const totalTokens = usage?.tokens ?? 0;
   if (!totalTokens || totalTokens < MIN_TOKEN_THRESHOLD) return;
   // Threshold is advisory during overflow recovery: Pi already has a
   // rejected provider turn to rescue, even if model metadata understates
   // the backend's effective limit.
   const pct = safeContextPercent(totalTokens, effectiveContextWindow(ctx.model, config));
   if (event.reason !== "overflow" && pct < config.minContextPercent) return;
   const cur = ctx.model;
   if (!cur) return;
   const { segModel, sumModel, verifyModel } = resolveModels(
    ctx,
    cur,
    config,
   );
   if (!sumModel) return;
   if (!isRunning.isSessionActive(resolveSessionId(ctx))) {
    const caps = getProviderCaps(sumModel.provider);
    const effectiveTimeoutMs = Math.min(
     AUTO_TRIGGER_TIMEOUT_CAP_MS,
     Math.round(config.autoTriggerTimeoutMs * caps.timeoutMultiplier),
    );

    // Outer hard timeout: providers occasionally ignore AbortSignal, so we
    // need a second line of defense that cannot be subverted from inside.
    // We hand a shared cancellation handle to runSmartCompact; firing it
    // sets `timedOut = true` on the run's context which propagates to:
    //   - every cancellation gate in run-smart-compact.ts (skips compact, clears pending),
    //   - the finally block (records a timeout metric, frees isRunning).
    // No Promise.race is needed: we await the run normally and let the
    // shared flag drive the bailout.
    const cancellationOut: {
     value:
     | import("../packages/compact/src/app/run-smart-compact.ts").ExternalCancellation
     | null;
    } = { value: null };
    const timeoutId = setTimeout(() => {
     // Fires 100ms AFTER the inner deadline — this is the outer backstop
     // for providers that ignore AbortSignal, not the primary timeout.
     // The inner setTimeout in prepareRun (at effectiveTimeoutMs) is what
     // normally aborts the run; this one only acts when that abort was
     // swallowed.
     if (cancellationOut.value && !cancellationOut.value.timedOut) {
      reportIssue({
       key: "auto.hard-timeout",
       message: "Automatic compaction exceeded its " + Math.round(effectiveTimeoutMs / 1000) + "s limit and was stopped. Pi's own compaction runs instead. Raise autoTriggerTimeoutMs or use a faster summary model.",
      }, ctx);
      cancellationOut.value.abort();
     }
    }, effectiveTimeoutMs + 100);

    try {
     await runSmartCompact({
      ctx,
      summaryModel: sumModel,
      segModel: segModel ?? sumModel,
      verifyModel: verifyModel ?? sumModel,
      mode: config.mode,
      pendingRef,
      isRunning,
      onNativeApplyError,
      autoTriggered: true,
      userNote: event.customInstructions,
      overflowRecovery: event.reason === "overflow",
      timeoutMs: effectiveTimeoutMs,
      abortSignal: event.signal,
      cancellationOut,
     });
    } catch (err) {
     // runSmartCompact already reported the cause visibly (once per kind).
     log.debugError("Smart compact auto-trigger stopped", err);
    } finally {
     clearTimeout(timeoutId);
    }

    // If the outer timer fired, runSmartCompact's finally has already
    // cleared pendingRef. Falling through to native compact is the right
    // behavior — we don't need to re-check the timeout flag here.
    if (generation !== preparationGeneration || pivotQueued(ctx)) {
     pendingRef.clear(resolveSessionId(ctx));
     return { cancel: true };
    }
    const generated = unwrapConsumed(pendingRef.consume(ctx), ctx);
    const fresh = generated && revalidatePending(generated, ctx, event.preparation?.settings?.reserveTokens);
    if (fresh && stageForNativeApply(fresh, event.signal)) {
     return {
      compaction: {
       summary: fresh.summary,
       firstKeptEntryId: fresh.firstKeptEntryId,
       tokensBefore: fresh.tokensBefore,
       details: fresh.details,
       usage: usageFor(fresh, ctx),
      },
     };
    }
   }
  } catch (e) {
   reportIssue({
    key: "hook.before-compact",
    severity: "error",
    message: "Compaction hook failed (" + errorDetail(e) + "). Pi's own compaction runs instead. Please report this if it repeats.",
    error: e,
   }, ctx);
  }
 });

 pi.on("session_compact", async (event, ctx) => {
  const sessionId = resolveSessionId(ctx);
  settledAutoTrigger.noteCompaction(sessionId);
  background.noteCompaction(sessionId);
  if (event.fromExtension) {
   const details = event.compactionEntry.details as
    | { runId?: unknown }
    | undefined;
   const runId = typeof details?.runId === "string" ? details.runId : null;
   if (!runId) { await noteForeignCompaction(ctx, sessionId, "extension"); return; }
   hostCache.noteContextEdit("compaction");
   const candidate = commitCandidates.take(runId, sessionId);
   if (!candidate) {
    clearCompactProgress(ctx);
    reportIssue({
     key: "apply.no-candidate",
     severity: "error",
     message: "Compaction was applied but its local records were missing, so continuity state and metrics were not saved. The conversation is compacted. Please report this if it repeats.",
    }, ctx);
    return;
   }
   try {
    const persistenceFailures = await commitAppliedCompaction(candidate);
    clearCompactProgress(ctx);
    notifyAppliedCompaction(
     ctx,
     candidate.details,
     candidate.metricsSnapshot?.runType !== "manual",
    );
    // Every committed summary reports its source: an LLM summary ends the fallback streak.
    notifySummaryFallback(ctx, sessionId, candidate.details, candidate.details.summarySource === "fallback"
     ? readMetricsLog(200).filter(entry => entry.sessionId === sessionId && entry.runId !== candidate.runId)
     : []);
    // Summary pseudo-anchor (best-effort): recall surface + pivot target for
    // the post-compaction branch. Bookkeeping failures must not fail the commit.
    try {
     if (loadConfig().contextNavigationEnabled) {
      const entry = buildSummaryAnchor(ctx.sessionManager, { summary: candidate.summary });
      if (entry) {
       void pi.sendMessage({ customType: entry.customType, content: entry.content, display: entry.display, details: entry.details }, { triggerTurn: false });
      }
     }
    } catch (anchorError) {
     log.debug("Summary anchor skipped: " + errorDetail(anchorError));
    }
    if (persistenceFailures.length) {
     reportIssue({
      key: "apply.persistence",
      message: "Compaction applied, but saving " + persistenceFailures.join(", ") + " failed. Recall/restore may miss this compaction. /smart-compact metrics lists the causes; check disk space and permissions.",
     }, ctx);
    }
    activateOnlineDamage(candidate);
   } catch (error) {
    clearCompactProgress(ctx);
    reportIssue({
     key: "apply.commit",
     severity: "error",
     message: "Compaction applied, but post-apply bookkeeping failed (" + errorDetail(error) + "). Continuity state and metrics may be missing. Please report this if it repeats.",
     error,
    }, ctx);
   }
   return;
  }
  await noteForeignCompaction(ctx, sessionId, "native");
  if (isUnresolvedSessionId(sessionId)) return;
  const projectId = deriveProjectIdFromCwd(ctx.cwd);
  if (!projectId) return;
  const branchIds = branchEntryIds(
   ctx.sessionManager.getBranch() as Array<{ id?: string }>,
  );
  const branchHeadId =
   typeof event.compactionEntry.id === "string"
    ? event.compactionEntry.id
    : branchIds.at(-1);
  if (!branchHeadId) return;
  const state = loadScopedCompactionState(
   { projectId, sessionId },
   branchIds,
  );
  if (state)
   nativeContinuity.stage(
    { projectId, sessionId, branchHeadId },
    renderContinuityCapsule(state),
   );
 });

 pi.on("session_compact_failed", async (event, ctx) => {
  if (!event.fromExtension) return;
  const sessionId = resolveSessionId(ctx);
  clearCompactProgress(ctx);
  const reason: CommitDiscardReason = event.aborted ? "aborted" : "apply-error";
  const discarded = commitCandidates.clearSession(sessionId, reason);
  const metricWrites = discarded.flatMap((pending) => {
   const write = applyFailureWrites.get(pending.runId);
   return write ? [write] : [];
  });
  if (metricWrites.length > 0) await Promise.all(metricWrites);
  if (discarded.length > 0) {
   if (!event.aborted) {
    reportIssue({
     key: "apply.native-failure",
     message: "Pi could not apply the prepared summary" + (event.errorMessage ? " (" + errorDetail(event.errorMessage) + ")" : "") + ". Conversation unchanged. Run /smart-compact again.",
    }, ctx);
   }
  }
 });

 pi.on("before_agent_start", async (_event, ctx) => {
  flushIssues(ctx);
  const scope = resolveSessionScope(ctx);
  if (!scope?.branchHeadId) return;
  const content = nativeContinuity.take({
   projectId: scope.projectId,
   sessionId: scope.sessionId,
   branchHeadId: scope.branchHeadId,
  });
  if (!content) return;
  return {
   message: {
    customType: "smart-compact-native-continuity",
    content:
     "Native compaction continuity bridge (preserve these unresolved facts):\n\n" +
     content,
    display: false,
    details: {
     sessionId: scope.sessionId,
     branchHeadId: scope.branchHeadId,
    },
   },
  };
 });

 // Host prompt-cache ledger: the session's own assistant messages, reported
 // usage only. Keep attribution in Readiness/metrics; Pi already displays
 // cache-miss notices, so another warning would duplicate host feedback.
 pi.on("message_end", (event, ctx) => {
  if (event.message.role !== "assistant") return;
  const sessionId = resolveSessionId(ctx);
  if (hostCache.sessionId() !== sessionId) hostCache.reset(sessionId);
  const promptCache = ctx.model && ctx.model.provider === event.message.provider && ctx.model.id === event.message.model
   ? ctx.model.promptCache : undefined;
  const entry = hostCache.observe(event.message, undefined, promptCache);
  if (!entry) return;
  if (entry.inactive) {
   recordIssue({
    key: "cache.inactive-route",
    message: "Prompt caching never hits on " + entry.provider + "/" + entry.model + " after " + CACHE_INACTIVE_ROUTE_MIN_REQUESTS + " large requests, though the provider documents caching. Its cache markers or request fields are likely ignored; continuity edits still apply but their cache savings do not. Check /smart-compact metrics and the provider's caching contract.",
   });
   return;
  }
  if (!entry.warn) return;
  const { foreign } = hostCache.summary().rebuilds;
  recordIssue({
   key: "cache.foreign-rebuilds",
   message: "Pi reported " + foreign.count + " large uncached prompts this session with no Smart Compact edit before them (" + foreign.uncached.toLocaleString("en-US") + " uncached prompt tokens). Their cause is unknown; model/tool changes and Pi's built-in compaction can also change the prefix. Home › Readiness & details lists rebuild estimates.",
  });
 });

 pi.on("message_end", async (event, ctx) => {
  try {
   const sessionId = resolveSessionId(ctx);
   const converted = convertToLlm([event.message as never])[0] as
    | import("../packages/shared/src/types.ts").LlmMessage
    | undefined;
   if (!converted) return;
   const observation = damageMonitor.observe(sessionId, converted);
   if (!observation) return;
   logDamageReport(
    sessionId,
    observation.report,
    observation.details,
    observation.projectId,
    "online-window",
   );
   if (observation.report.reReadFiles.length > 0) {
    writeRemediationHints(
     observation.projectId,
     observation.report.reReadFiles,
    );
   }
   if (observation.report.damageScore > 0) {
    notifyUser(ctx,
     "Post-compaction damage detected: " + observation.report.summary,
     "warning",
    );
   }
  } catch (error) {
   reportIssue({
    key: "damage.monitor",
    message: "Post-compaction damage check failed (" + errorDetail(error) + "). The conversation is unaffected; re-read hints may be missing.",
    error,
   }, ctx);
  }
 });

 pi.on("session_shutdown", async (_event, ctx) => {
  await background.shutdown();
  const sessionId = resolveSessionId(ctx);
  damageMonitor.clear(sessionId);
  pendingRef.clear(sessionId);
  commitCandidates.clearSession(sessionId, "shutdown");
  settledAutoTrigger.clear(sessionId);
  // Native continuity is deliberately not cleared here: shutdown/reload is
  // the process gap the branch-scoped filesystem handoff must survive.
 });

 registerSmartCompactTool(pi, {
  pendingRef,
  runLock: isRunning,
  onNativeApplyError,
  policy,
 });

 // Keep loaded declarations stable across compaction: native kept thinking
 // can still bind the original system/tools, even after the messages were compacted.
 pi.on("session_compact", (_event, ctx) => {
  policy.restore(ctx);
  navigation.refresh(ctx);
 });
}
