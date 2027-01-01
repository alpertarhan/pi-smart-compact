/**
 * Smart Compact application for Pi Coding Agent.
 */

import { readerUsage } from "./app/context-usage.ts";
import { CODEMODE_TOOL } from "./domain/tool-semantics.ts";
import {
 type BeforeAgentStartEvent,
 type ExtensionAPI,
 type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PendingCompaction, PreparationDiscardReason } from "../../shared/src/types.ts";
import {
 BLOCK_ENGINE_ID,
 MIN_TOKEN_THRESHOLD,
 CACHE_INACTIVE_ROUTE_MIN_REQUESTS,
 AUTO_TRIGGER_TIMEOUT_CAP_MS,
} from "../../shared/src/constants.ts";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { loadConfig, type GlobalConfigPath } from "../../shared/src/utils/config.ts";
import { effectiveContextWindow, getProviderCaps, safeContextPercent } from "../../shared/src/utils/tokens.ts";
import { appendMetricsSnapshot } from "./utils/cache.ts";
import { toolExpiryMetrics } from "./app/steps/metrics.ts";
import { onRunOutcome, runSmartCompact } from "./app/run-smart-compact.ts";
import { registerCompactionDelivery } from "./app/compaction-delivery.ts";
import { registerEntryRenderers, showReceipt } from "./ui/receipts.ts";
import {
 clearCompactProgress,
 appliedReceipt,
 notifySummaryFallback,
} from "./ui/overlays.ts";
import { registerMessageRenderers } from "./ui/message-renderers.ts";
import {
 branchEntryIds,
 resolveSessionId,
 isUnresolvedSessionId,
} from "../../shared/src/infra/session-identity.ts";
import {
 captureReader,
 createPendingSlot,
 pendingMatchesBranch,
 revalidatePending,
 usageRefusesApplication,
 type PendingSlot,
 type ConsumeResult,
} from "./app/pending-slot.ts";
import { createSessionRunLock } from "../../shared/src/app/session-run-lock.ts";
import { commitAppliedCompaction, takeManualApply } from "./app/steps/persist.ts";
import {
 createCompactionCommitStore,
 type CommitDiscardReason,
} from "./app/compaction-commit-store.ts";
import { bindIssueHost, errorDetail, flushIssues, ownIssues, recordIssue, reportIssue } from "../../shared/src/utils/issues.ts";
import * as log from "../../shared/src/utils/logger.ts";
import { deriveProjectIdFromCwd } from "../../shared/src/utils/fingerprint.ts";
import {
 isCompactionStateRecord,
 loadScopedCompactionState,
 renderContinuityCapsule,
} from "./utils/state.ts";
import { branchBlockState } from "./engine/plan.ts";
import { createNativeContinuityBridge } from "./app/native-continuity-bridge.ts";
import { externalMemoryNote } from "./app/external-memory.ts";
import { createSettledAutoTrigger } from "./app/settled-auto-trigger.ts";
import { contextPressure, createBackgroundPreparation } from "./app/background-preparation.ts";
import { createHostCacheLedger, formatCacheLedgerSummary } from "./app/host-cache-ledger.ts";
import { compactionUsage } from "./domain/compaction-usage.ts";
import { registerArtifactOffload } from "./app/tool-artifacts.ts";
import { compactConfig, extensionLinks, type NavigationHooks } from "../../shared/src/app/extensions.ts";
import { resolveModels } from "./app/model-routing.ts";
import { registerSmartCompactTool } from "./app/register-smart-compact-tool.ts";
import { registerSmartContextTool } from "./app/register-smart-context-tool.ts";
import { registerSmartCompactCommand } from "./app/register-smart-compact-command.ts";
import { createSmartCompactPolicy } from "./app/smart-compact-policy.ts";
import { observeThinkingBinding } from "./app/thinking-binding.ts";
import { createFooterState } from "./app/footer-status.ts";
import { type FooterSegment, createFooterStatus } from "../../shared/src/ui/footer-status.ts";
import { createContextToolExposure, registerContextToolLoader } from "./app/lazy-tools.ts";
import { buildSummaryAnchor, compactionDelta } from "./app/summary-anchor.ts";
export { findModelById, resolveModels } from "./app/model-routing.ts";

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
   // Stale tool work can yield to another candidate. A requested apply must
   // reach the final gate, where rejection cancels the whole compaction.
   if (!result.pending.applyRequested && !pendingMatchesBranch(result.pending, ctx.sessionManager.getBranch())) {
    reportIssue({
     key: "pending.branch-mismatch",
     message: "Prepared summary was for a different branch or context and was discarded. Pi's own compaction runs instead. No action needed.",
    }, ctx);
    return null;
   }
   return result.pending;
  }
  case "reserved":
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

export function registerCompact(pi: ExtensionAPI): void {
 const extensions = extensionLinks(pi);
 bindIssueHost(pi.events);
 ownIssues(pi.events, key => {
  if (!extensions.memory && /^config\.(memoryBackend|mnemopi|hindsight)/.test(key)) return false;
  if (!extensions.session && /^config\.context(Navigation|Recall|Pivot|Anchor)/.test(key)) return false;
  return true;
 });
 registerMessageRenderers(pi);
 let readFooter: (ctx: ExtensionContext) => FooterSegment | undefined = () => undefined;
 const footerStatus = createFooterStatus(ctx => readFooter(ctx));
 registerEntryRenderers(pi);
 const delivery = registerCompactionDelivery(pi, { footer: footerStatus });
 let runPrompt: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
 const pendingRef: PendingSlot = createPendingSlot({
  ttlMs: () => loadConfig().pendingTtlMs,
  onExpire: (pending) => {
   const row = toolExpiryMetrics(pending);
   if (row) void appendMetricsSnapshot(pending.sessionId, row);
  },
 });
 const isRunning = createSessionRunLock();
 const pivotQueued = (ctx: ExtensionContext) => extensions.session?.isPending(ctx) ?? false;
 let preparationGeneration = 0;
 const settledAutoTrigger = createSettledAutoTrigger({ compact: delivery.compact });
 const hostCache = createHostCacheLedger();
 const policy = createSmartCompactPolicy(pi, () => toolExposure.apply(), ctx => footerStatus.refresh(ctx));
 const toolExposure = createContextToolExposure(pi, { extensions, compactionAccess: () => policy.snapshot().agentToolAccess });
 const automaticConfig = () => {
  const config = compactConfig(extensions);
  return {
   ...config, autoTrigger: policy.isAutoTriggerEnabled(),
   showStatus: policy.branchOverrides().showStatus ?? config.showStatus
  };
 };
 const readerOf = (ctx: ExtensionContext) => {
  const active = new Set(pi.getActiveTools());
  const definitions = (pi.getAllTools?.() ?? [])
   .filter(tool => active.has(tool.name) || (active.has(CODEMODE_TOOL) && (tool.exposure === "codemode" || tool.exposure === "deferred")))
   .map(({ sourceInfo: _source, ...definition }) => definition);
  return captureReader(ctx, runPrompt, JSON.stringify([[...active], definitions]));
 };
 const canTrimKept = () => automaticConfig().contextHygieneEnabled && toolExposure.reachable("history");
 const background = createBackgroundPreparation({
  captureReader: readerOf,
  async prepare(ctx, config, signal, reader) {
   if (signal.aborted || isRunning.isSessionActive(resolveSessionId(ctx))) return null;
   const { sumModel, segModel } = resolveModels(ctx, undefined, config);
   if (!sumModel || !segModel) return null;
   // A cancelled background run must never clear or replace a foreground payload.
   const localPending = createPendingSlot({ ttlMs: config.pendingTtlMs });
   const outcome = await runSmartCompact({
    ctx, config, reader, summaryModel: sumModel, segModel, trimKept: canTrimKept(),
    mode: config.mode, autoTriggered: true, background: true,
    pendingRef: localPending, isRunning, abortSignal: signal,
    timeoutMs: Math.min(config.autoTriggerTimeoutMs, AUTO_TRIGGER_TIMEOUT_CAP_MS),
   });
   return outcome.kind === "staged" ? outcome.pending : null;
  },
 });
 const observeBackground = (ctx: ExtensionContext, deferStart?: (ctx: ExtensionContext) => boolean) => {
  try {
   if (pivotQueued(ctx)) { background.cancel("session"); return; }
   if (pendingRef.isPresent(resolveSessionId(ctx))) { background.cancel("superseded"); return; }
   background.observe(ctx, automaticConfig(), deferStart);
   return true;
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
 const continuityScrubber = () => {
  const { scrubSecrets, scrubPii } = loadConfig();
  return new SecretScrubber(scrubSecrets, scrubPii);
 };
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
  if (!pendingRef.peek(sessionId)?.applyRequested) pendingRef.clear(sessionId);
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

 registerContextToolLoader(pi, toolExposure);
 extensions.compact = {
  branchBlockState: (branch, scope) => branchBlockState(branch, scope, continuityScrubber()),
  loadScoped: loadScopedCompactionState,
  renderCapsule: renderContinuityCapsule,
  isStateRecord: isCompactionStateRecord,
 };
 Object.assign(extensions.hooks, {
  config: automaticConfig,
  compactionDelta,
  mutationBlocked: ctx => isRunning.isSessionActive(resolveSessionId(ctx)) ? "Compaction is running; wait for it to finish." : undefined,
  contextPressure: ctx => contextPressure(ctx, automaticConfig()),
  onAnchor: (ctx, originId, callId, signal, userConfirmed) => {
   // A recorded anchor ends a unit of work: a due compaction may fold there.
   settledAutoTrigger.noteUnitBoundary(resolveSessionId(ctx));
   return smartContext.requestAnchorTrim(ctx, originId, callId, signal, userConfirmed).notice;
  },
  onContextChange: ctx => invalidatePreparation(ctx, "branch"),
  onContextEdit: (_ctx, kind) => hostCache.noteContextEdit(kind),
  onFooterRefresh: ctx => footerStatus.refresh(ctx),
 } satisfies NavigationHooks);
 // The state is read again on each refresh: navigation, the policy and the delivery ask for one when their facts change.
 const footerState = createFooterState({
  config: automaticConfig, policy, gate: ctx => delivery.gate(ctx), navigation: () => extensions.session,
 });
 readFooter = ctx => footerState.read(ctx);
 onRunOutcome(outcome => footerState.noteRun(outcome));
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
  // The admission checks sweep TTLs and can abort a run. Observation must only read live state.
  canObserveRewind: ctx => !background.hasWork() && !isRunning.isSessionActive(resolveSessionId(ctx))
   && delivery.gate(ctx)?.phase !== "compacting",
  compactionBusy: ctx => {
   const sessionId = resolveSessionId(ctx);
   return pendingRef.isPresent(sessionId) || background.busy(sessionId, automaticConfig())
    || isRunning.isSessionActive(sessionId) || commitCandidates.hasSession(sessionId) || delivery.gate(ctx)?.phase === "compacting";
  },
  onContextChange: ctx => invalidatePreparation(ctx, "branch"),
  onContextEdit: (ctx, kind) => {
   hostCache.noteContextEdit(kind);
   if (kind === "rewind") settledAutoTrigger.noteUnitBoundary(resolveSessionId(ctx));
  },
  onCacheWarm: (ctx, at) => { if (hostCache.sessionId() === resolveSessionId(ctx)) hostCache.noteCacheWarm(at); },
 });

 registerSmartCompactCommand(pi, {
  runManualCompaction: opts => delivery.runManual({ ...opts, reader: readerOf(opts.ctx), trimKept: canTrimKept() }),
  pendingRef,
  runLock: isRunning,
  onNativeApplyError,
  policy,
  requestManualTrim: ctx => smartContext.requestManualTrim(ctx),
  extensions,
  getRuntimeState: ctx => ({
   running: isRunning.isSessionActive(resolveSessionId(ctx)),
   preparation: background.status(resolveSessionId(ctx)),
   compactionReachable: toolExposure.reachable("compaction"),
   paused: pivotQueued(ctx),
   research: smartContext.researchStats(ctx),
   cacheLedger: hostCache.sessionId() === resolveSessionId(ctx) ? formatCacheLedgerSummary(hostCache.summary()) : [],
  }),
  onGlobalSettingsApplied(paths, ctx) {
   invalidatePreparation(ctx, "config");
   try {
    const policyPaths: readonly GlobalConfigPath[] = ["agentToolAccess", "autoTrigger", "showStatus", "toolLoading"];
    if (paths.some(path => policyPaths.includes(path))) policy.restore(ctx);
    else toolExposure.apply();
    extensions.session?.refresh(ctx);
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
  runPrompt = undefined;
  footerState.noteSession();
  flushIssues(ctx);
  invalidatePreparation(ctx);
  hostCache.reset(resolveSessionId(ctx));
  toolExposure.atBoundary();
  policy.restore(ctx);
  extensions.session?.refresh(ctx);
 });

 pi.on("session_tree", (_event, ctx) => {
  invalidatePreparation(ctx);
  toolExposure.afterTree();
  policy.restore(ctx);
  extensions.session?.refresh(ctx);
 });
 pi.on("session_before_switch", (_event, ctx) => { invalidatePreparation(ctx); });
 pi.on("session_before_tree", (_event, ctx) => {
  invalidatePreparation(ctx);
  toolExposure.beforeTree();
 });
 pi.on("session_before_fork", (_event, ctx) => { invalidatePreparation(ctx); });
 pi.on("model_select", (_event, ctx) => { invalidatePreparation(ctx, "config"); });
 // What the requests carry decides whether an edit before signed thinking is refused (#350).
 pi.on("before_provider_request", (event, ctx) => observeThinkingBinding(event.payload, ctx));
 pi.on("turn_start", () => { footerState.noteTurnStart(); });
 pi.on("turn_end", (event, ctx) => {
  footerState.noteTurnEnd();
  flushIssues(ctx);
  footerStatus.refresh(ctx);
  if (event.entries?.some(entry => entry.type === "context_edit" || entry.type === "compaction")) background.cancel("branch");
  else if (observeBackground(ctx, smartContext.deferPreparation)) smartContext.observeResearch(event, ctx);
 });

 pi.on("agent_settled", async (_event, ctx) => {
  runPrompt = undefined;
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
  const request = takeManualApply();
  if (pivotQueued(ctx)) return { cancel: true };
  const config = automaticConfig();
  if (request && request.sessionId !== resolveSessionId(ctx)) return { cancel: true };
  if (!request && !config.autoTrigger && event.reason !== "manual") return;
  const result = pendingRef.consume(ctx, request?.runId);
  if (result.kind === "reserved" || (request && result.kind !== "ok")) return { cancel: true };
  // Instructions supersede speculative work, never another request's manual reservation.
  const instructed = event.customInstructions?.trim();
  if (instructed) invalidatePreparation(ctx, "superseded");
  const generation = preparationGeneration;
  const foreground = instructed ? null : unwrapConsumed(result, ctx);
  const prepared = background.take(ctx, config);
  if (prepared && foreground) background.noteHandoffUnused(prepared.runId, "superseded");
  const tryApply = (candidate: PendingCompaction) => {
   const pending = revalidatePending(candidate, ctx, event.preparation?.settings?.reserveTokens, readerOf(ctx));
   if (!pending) {
    if (candidate === prepared) background.noteHandoffUnused(candidate.runId, "stale");
    return;
   }
   if (!stageForNativeApply(pending, event.signal)) return;
   return {
    compaction: {
     summary: pending.summary,
     firstKeptEntryId: pending.firstKeptEntryId,
     tokensBefore: pending.tokensBefore,
     details: pending.details,
     usage: usageFor(pending, ctx),
    },
   };
  };
  const candidate = foreground ?? prepared;
  const response = candidate && tryApply(candidate);
  if (response) return response;
  if (request) {
   reportIssue({
    key: "apply.rejected",
    message: "The prepared summary no longer fits the conversation, so compaction was cancelled and nothing changed. Run /smart-compact again.",
   }, ctx);
   return { cancel: true };
  }
  if (!config.autoTrigger) return;
  try {
   const usage = readerUsage(ctx);
   if (usageRefusesApplication(usage)) return;
   const totalTokens = usage?.tokens ?? 0;
   if (!totalTokens || totalTokens < MIN_TOKEN_THRESHOLD) return;
   // Threshold is advisory during overflow recovery: Pi already has a
   // rejected provider turn to rescue, even if model metadata understates
   // the backend's effective limit.
   const pct = safeContextPercent(totalTokens, effectiveContextWindow(ctx.model, config));
   if (event.reason !== "overflow" && pct < config.minContextPercent) return;
   const cur = ctx.model;
   if (!cur) return;
   const { segModel, sumModel } = resolveModels(
    ctx,
    cur,
    config,
   );
   if (!sumModel) return;
   // This session's own preparation gives way to Pi's compaction request.
   await background.yieldSlot();
   if (generation !== preparationGeneration || pivotQueued(ctx)) return { cancel: true };
   if (event.signal.aborted || !policy.isAutoTriggerEnabled()) return;
   if (!isRunning.isSessionActive(resolveSessionId(ctx))) {
    const localPending = createPendingSlot({ ttlMs: config.pendingTtlMs });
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
     | import("./app/run-smart-compact.ts").ExternalCancellation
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
      ctx, config, reader: readerOf(ctx), trimKept: canTrimKept(),
      summaryModel: sumModel,
      segModel: segModel ?? sumModel,
      mode: config.mode,
      pendingRef: localPending,
      isRunning,
      onNativeApplyError,
      autoTriggered: true,
      userNote: event.customInstructions,
      overflowRecovery: event.reason === "overflow",
      hostRequested: true,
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

    if (generation !== preparationGeneration || pivotQueued(ctx)) return { cancel: true };
    if (event.signal.aborted || !policy.isAutoTriggerEnabled()) return;
    const generated = unwrapConsumed(localPending.consume(ctx), ctx);
    if (generated) return tryApply(generated);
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
  // A compaction Pi applied itself ends a recorded failure too.
  if (!event.fromExtension) { footerState.noteApplied(); footerStatus.refresh(ctx); }
  if (event.fromExtension) {
   const details = event.compactionEntry.details as
    | { runId?: unknown; engine?: unknown }
    | undefined;
   const runId = typeof details?.runId === "string" ? details.runId : null;
   if (!runId || details?.engine !== BLOCK_ENGINE_ID) {
    await noteForeignCompaction(ctx, sessionId, "extension");
    return;
   }
   hostCache.noteContextEdit("compaction");
   const candidate = commitCandidates.take(runId, sessionId);
   if (!candidate) {
    if (commitCandidates.hasSession(sessionId)) {
     await noteForeignCompaction(ctx, sessionId, "extension");
     return;
    }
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
 footerState.noteApplied(candidate.details);
 footerStatus.refresh(ctx);
 showReceipt(pi, ctx, appliedReceipt(candidate.details));
    // Every committed summary reports its source: an LLM summary ends the fallback streak.
    notifySummaryFallback(pi, ctx, sessionId, candidate.details);
    // Summary pseudo-anchor (best-effort): recall surface + pivot target for
    // the post-compaction branch. Bookkeeping failures must not fail the commit.
    try {
     if (compactConfig(extensions).contextNavigationEnabled) {
      const entry = buildSummaryAnchor(ctx.sessionManager, { summary: candidate.summary }, { timestamp: new Date().toISOString() });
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
      message: "Compaction applied, but saving " + persistenceFailures.join(", ") + " failed. Recall/restore may miss this compaction. /smart-compact status lists the causes; check disk space and permissions.",
     }, ctx);
    }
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
  const branch = ctx.sessionManager.getBranch();
  const branchIds = branchEntryIds(branch);
  const branchHeadId =
   typeof event.compactionEntry.id === "string"
    ? event.compactionEntry.id
    : branchIds.at(-1);
  if (!branchHeadId) return;
  const scrubber = continuityScrubber();
  const state = branchBlockState(branch, { projectId, sessionId, branchAncestryIds: branchIds }, scrubber)
   ?? loadScopedCompactionState({ projectId, sessionId }, branchIds);
  if (state)
   nativeContinuity.stage(
    { projectId, sessionId, branchHeadId },
    scrubber.scrubText(renderContinuityCapsule(state)).value,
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

 pi.on("before_agent_start", async (event, ctx) => {
  runPrompt = event.systemPromptOptions;
  flushIssues(ctx);
  const sessionId = resolveSessionId(ctx);
  if (isUnresolvedSessionId(sessionId)) return;
  const projectId = deriveProjectIdFromCwd(ctx.cwd);
  if (!projectId) return;
  const branch = ctx.sessionManager.getBranch();
  const branchHeadId = branch.findLast(entry => typeof entry.id === "string")?.id;
  if (!branchHeadId) return;
  // Staged under the compaction entry: appends after it must not strand the capsule.
  const compaction = branch.findLast(entry => entry.type === "compaction");
  const content = nativeContinuity.take({ projectId, sessionId, branchHeadId: compaction?.id ?? branchHeadId });
  if (!content) return;
  return {
   message: {
    customType: "smart-compact-native-continuity",
    content:
     "Native compaction continuity bridge (preserve these unresolved facts):\n\n" +
     continuityScrubber().scrubText(content).value +
     externalMemoryNote(pi.getActiveTools()),
    display: false,
    details: { sessionId, branchHeadId },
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
    message: "Prompt caching never hits on " + entry.provider + "/" + entry.model + " after " + CACHE_INACTIVE_ROUTE_MIN_REQUESTS + " large requests, though the provider documents caching. Its cache markers or request fields are likely ignored; continuity edits still apply but their cache savings do not. Check /smart-compact status and the provider's caching contract.",
   });
   return;
  }
  if (!entry.warn) return;
  const { foreign } = hostCache.summary().rebuilds;
  recordIssue({
   key: "cache.foreign-rebuilds",
   message: "Pi reported " + foreign.count + " large uncached prompts this session with no Smart Compact edit before them (" + foreign.uncached.toLocaleString("en-US") + " uncached prompt tokens). Their cause is unknown; model/tool changes and Pi's built-in compaction can also change the prefix. /smart-compact status lists rebuild estimates.",
  });
 });

 pi.on("session_shutdown", async (_event, ctx) => {
  runPrompt = undefined;
  await background.shutdown();
  const sessionId = resolveSessionId(ctx);
  pendingRef.clear(sessionId);
  commitCandidates.clearSession(sessionId, "shutdown");
  settledAutoTrigger.clear(sessionId);
  footerStatus.clear(ctx);
  // Native continuity is deliberately not cleared here: shutdown/reload is
  // the process gap the branch-scoped filesystem handoff must survive.
 });

 registerSmartCompactTool(pi, {
  extensions,
  captureReader: readerOf,
  canTrimKept,
  pendingRef,
  runLock: isRunning,
  onNativeApplyError,
  policy,
 });

 // Keep loaded declarations stable across compaction: native kept thinking
 // can still bind the original system/tools, even after the messages were compacted.
 pi.on("session_compact", (_event, ctx) => {
  policy.restore(ctx);
  extensions.session?.refresh(ctx);
 });
}
