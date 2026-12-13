/**
 * Orchestrator: threads the typed run context (run-context.ts) through every stage; owns the run lock, the timeout,
 * the auto-trigger hard-timeout bail-out, the result screen with the apply trigger, and cleanup.
 */

import { readerUsage } from "./context-usage.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import type { Cell, PendingCompaction, SmartCompactDetails } from "../../../shared/src/types.ts";
import type { SessionRunLock } from "../../../shared/src/app/session-run-lock.ts";
import { acquireRunLock, releaseRunLock } from "../../../shared/src/app/session-run-lock.ts";
import { isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { CompactionMode } from "../../../shared/src/types.ts";
import { blockSinglePassLimit, MODE_POLICIES, resolveMode } from "./mode-policy.ts";
import { clearCompactProgress, showProgressOverlay, showResultScreen } from "../ui/overlays.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import { shortReason, type RunOutcome } from "./footer-status.ts";
import { safeContextPercent } from "../../../shared/src/utils/tokens.ts";

import type {
 Notifier, RcBase, ReducedRc, WindowedRc,
} from "./run-context.ts";
import { markPhase, type ExtractedRc } from "./run-context.ts";
import type { PendingSlot } from "./pending-slot.ts";
import { createProductionServices } from "../infra/services.ts";
import { usesOAuth } from "../infra/llm-client.ts";
import { prepareRun } from "./steps/prepare.ts";
import { resolveCompactionWindow } from "./steps/window.ts";
import { recoverSessionLog } from "./steps/recover.ts";
import { selectTier } from "./steps/tier.ts";
import { prepareInput } from "./steps/extract.ts";
import { runBlockEngine } from "../engine/run.ts";
import { trackedComplete } from "../utils/cache.ts";
import { branchAnchors } from "../../../shared/src/app/navigation-data.ts";
import type { CacheAwareOptions, TelemetryFailureKind } from "../../../shared/src/types.ts";
import { resolveStageAuth } from "./stage-auth.ts";
import { readRemediationHints } from "../utils/damage.ts";
import { runDamageDetection, stagePendingCompaction, applyCompaction } from "./steps/persist.ts";
import { buildSuccessMetrics, recordSuccessMetrics, recordFailureMetrics } from "./steps/metrics.ts";
import { errorDetail, notifyUser, recordIssue, reportIssue } from "../../../shared/src/utils/issues.ts";
import { formatCompactErrorForUi } from "../ui/error-format.ts";
import { classifyTelemetryFailure } from "../domain/telemetry.ts";

/**
 * Co-operative cancellation surface that the extension entry point can hand
 * back to itself to drive an *external* hard timeout.
 *
 * Calling abort() marks an external hard timeout. The requesting host decides
 * whether native compaction may follow; manual callers do not get an implicit
 * fallback. The orchestrator:
 *
 *   - skips all remaining side effects (state persist, ctx.compact apply),
 *   - clears `pendingRef` in finally,
 *   - records a timeout metric instead of a success metric.
 */
export interface ExternalCancellation {
 timedOut: boolean;
 abort: () => void;
}

/** Options for runSmartCompact — avoids 10-parameter positional calls. */
export interface SmartCompactOptions {
 /**
  * The pipeline uses only members shared with ExtensionCommandContext, so the
  * session_before_compact handler can pass its context without a cast.
  */
 ctx: ExtensionContext;
 /** Reuse a caller-loaded snapshot when preview and execution must agree. */
 config?: import("../../../shared/src/types.ts").CompactConfig;
 summaryModel: Model<Api>;
 segModel: Model<Api>;
 /** Execution preset. Omit for the default (balanced) mapping. */
 mode?: CompactionMode;
 verbose?: boolean;
 dryRun?: boolean;
 pendingRef: PendingSlot;
 isRunning: Cell<boolean> | SessionRunLock;
 autoTriggered?: boolean;
 /** Speculative preparation: it starts only when two slots are free, so it never takes the last one. */
 background?: boolean;
 userNote?: string;
 focus?: string;
 maxLlmCalls?: number;
 maxLlmInputTokens?: number;
 skipCompact?: boolean;
 /** Explicit user command may bypass adaptive context-pressure tier gate. */
 force?: boolean;
 /** Native hook reason is overflow; the engine must not resend the rejected window to native summarization. */
 overflowRecovery?: boolean;
 /** Optional hard budget for native auto-trigger only. Manual/tool runs do not time out by default. */
 timeoutMs?: number;
 /** Host cancellation for tool/manual callers. Linked to the pipeline controller. */
 abortSignal?: AbortSignal;
 /**
  * Populated with the run's cancellation handle before async work begins.
  * Some providers ignore AbortSignal, so the hook enforces its own hard timeout.
  */
 cancellationOut?: Cell<ExternalCancellation | null>;
 /** Lifecycle callback supplied by the extension's commit store. */
 onNativeApplyError?: (runId: string, error: Error) => boolean;
}
export type CompactOutcome =
 | { kind: "staged"; pending: PendingCompaction }
 | { kind: "apply-requested"; pending: PendingCompaction }
 | { kind: "dry-run"; details: SmartCompactDetails }
 | { kind: "skipped"; reason: "model-unavailable" | "session-unavailable" | "already-running" | "window-not-viable" | "tier-selection-failed" }
 | { kind: "cancelled"; source: "user" | "timeout" | "host" };

function makeBase(opts: SmartCompactOptions): RcBase {
 const ctrl = new AbortController();
 const startSessionId = resolveSessionId(opts.ctx);
 const notify: Notifier = (msg, type = "info") => {
  if (opts.autoTriggered && (type === "info" || type === "success")) return;
  if (type === "info" && !opts.verbose) return; // live brief replaces routine toast spam
  // A run that finishes after a session switch must not post into the new session.
  if (resolveSessionId(opts.ctx) !== startSessionId) return;
  notifyUser(opts.ctx, msg, type === "success" ? "info" : type);
 };
 const vlog = (msg: string) => { if (opts.verbose) log.info(msg); };
 const pipelineStart = Date.now();
 const requestedMode = opts.mode ?? "balanced";
 const entryServices = createProductionServices({
  modelRuntime: opts.ctx.modelRegistry,
  isUsingOAuth: (model) => usesOAuth(opts.ctx, model),
 });
 const usage = readerUsage(opts.ctx, entryServices.tokenCalibration);
 const reportedPercent = usage?.percent;
 const contextPercent = Number.isFinite(reportedPercent) && (reportedPercent ?? 0) >= 0
  ? reportedPercent as number
  : safeContextPercent(usage?.tokens, opts.ctx.model?.contextWindow);
 const mode = resolveMode(requestedMode, contextPercent);
 const profile = MODE_POLICIES[mode].profile;
 return {
  runId: randomUUID(),
  ctx: opts.ctx,
  config: opts.config,
  notify,
  vlog,
  services: entryServices,
  cancellation: { controller: ctrl, signal: ctrl.signal, timedOut: false, timeoutId: null },
  pendingRef: opts.pendingRef,
  isRunning: opts.isRunning,
  onNativeApplyError: opts.onNativeApplyError,
  flags: {
   verbose: !!opts.verbose,
   dryRun: !!opts.dryRun,
   autoTriggered: !!opts.autoTriggered,
   skipCompact: !!opts.skipCompact,
   force: !!opts.force,
   overflowRecovery: !!opts.overflowRecovery,
  },
  userNote: opts.userNote,
  focus: opts.focus,
  maxLlmCalls: opts.maxLlmCalls,
  maxLlmInputTokens: opts.maxLlmInputTokens,
  timeoutMs: opts.timeoutMs ?? 0,
  phaseTimings: [],
  pipelineStart,
  phaseStart: pipelineStart,
  summaryModel: opts.summaryModel,
  segModel: opts.segModel,
  modelLabel: opts.summaryModel ? opts.summaryModel.provider + "/" + opts.summaryModel.id : "unknown",
  requestedMode,
  mode,
  profile,
 };
}

/** The footer follows a run's end through this hook, so no caller needs a new parameter. */
let runOutcomeListener: ((outcome: RunOutcome) => void) | undefined;

export function onRunOutcome(listener: (outcome: RunOutcome) => void): void {
  runOutcomeListener = listener;
}

const SKIPPED_AS_FAILURE: Partial<Record<Extract<CompactOutcome, { kind: "skipped" }>["reason"], string>> = {
  "model-unavailable": "no usable summary model",
  "session-unavailable": "no stable session id",
  "tier-selection-failed": "no viable plan",
};

/** A run that ended without a summary, and not by the user's or the host's choice, failed. */
export function outcomeOf(result: CompactOutcome): RunOutcome {
  if (result.kind === "skipped") return { failed: SKIPPED_AS_FAILURE[result.reason] };
  if (result.kind === "cancelled" && result.source === "timeout") return { failed: "timed out" };
  return {};
}

/** A listener must never turn a run's end into a second failure. */
function report(outcome: RunOutcome): void {
  try { runOutcomeListener?.(outcome); } catch (error) { log.debugError("Smart Compact run outcome", error); }
}

export async function runSmartCompact(opts: SmartCompactOptions): Promise<CompactOutcome> {
  // Background preparation keeps its own failure path: it is not a failed compaction.
  const reported = !opts.background;
  try {
    const result = await runUnreported(opts);
    if (reported) report(outcomeOf(result));
    return result;
  } catch (error) {
    if (reported) report({ failed: shortReason(error instanceof Error ? error.message : String(error)) });
    throw error;
  }
}

async function runUnreported(opts: SmartCompactOptions): Promise<CompactOutcome> {
 if (!opts.summaryModel || !opts.segModel) {
  if (!opts.autoTriggered) notifyUser(opts.ctx, "No usable summary model is configured, so nothing ran. Check Settings → Models.", "error");
  return { kind: "skipped", reason: "model-unavailable" };
 }
 if (opts.abortSignal?.aborted) {
  return { kind: "cancelled", source: "host" };
 }
 const runSessionId = resolveSessionId(opts.ctx);
 if (isUnresolvedSessionId(runSessionId) && !opts.dryRun) {
  if (!opts.autoTriggered) {
   notifyUser(opts.ctx,
    "Smart compact cannot stage or apply safely until the host exposes a stable session ID. No model calls were made.",
    "warning",
   );
  }
  return { kind: "skipped", reason: "session-unavailable" };
 }
 /** Run-scoped notice, dropped if the user has switched sessions meanwhile. */
 const say = (message: string, type: "info" | "warning" | "error" = "info"): void => {
  if (resolveSessionId(opts.ctx) === runSessionId) notifyUser(opts.ctx, message, type);
 };
 // Built first: a throw here must not leave the lock held.
 const base = makeBase(opts);
 if (!acquireRunLock(opts.isRunning, runSessionId, opts.background)) {
  if (!opts.autoTriggered) {
   const sessionBusy = "isSessionActive" in opts.isRunning ? opts.isRunning.isSessionActive(runSessionId) : true;
   notifyUser(opts.ctx, sessionBusy
    ? "Smart compact is already running for this session."
    : "No compaction slot is free: other sessions hold them. Try again shortly.", "warning");
  }
  return { kind: "skipped", reason: "already-running" };
 }

 let externallyAborted = false;
 const abortFromHost = () => {
  externallyAborted = true;
  base.cancellation.controller.abort();
 };
 if (opts.abortSignal) {
  if (opts.abortSignal.aborted) abortFromHost();
  else opts.abortSignal.addEventListener("abort", abortFromHost, { once: true });
 }
 let finalRc: ReducedRc | null = null;
 let keepApplyProgress = false;
 let runFailed = false;
 let runError: unknown;
 let failureSummaryFields: {
  sessionId?: string; tier?: string; contextPercent?: number; toolPercent?: number;
  totalTokens?: number; methodForMetrics?: string; profile: string; mode?: CompactionMode;
 } = { sessionId: runSessionId, profile: base.profile, mode: base.mode };

 if (opts.cancellationOut) {
  opts.cancellationOut.value = {
   get timedOut() { return base.cancellation.timedOut; },
   set timedOut(v: boolean) { base.cancellation.timedOut = v; },
   abort: () => {
    base.cancellation.timedOut = true;
    base.cancellation.controller.abort();
   },
  } as ExternalCancellation;
 }

 try {
  base.cancellation.signal.throwIfAborted();
  const prepared = await prepareRun(base);
  base.cancellation.signal.throwIfAborted();

  base.notify(
   "Smart Compact (" + base.modelLabel +
   ", " + base.mode + ") — " +
   ((readerUsage(base.ctx, base.services.tokenCalibration)?.tokens ?? 0)).toLocaleString() + "t",
   "info",
  );

  const windowed = resolveCompactionWindow(prepared);
  if (!windowed) return { kind: "skipped", reason: "window-not-viable" };
  failureSummaryFields = {
   ...failureSummaryFields,
   sessionId: windowed.sessionId,
   contextPercent: windowed.contextPercent,
   totalTokens: windowed.totalTokens,
  };
  markPhase(windowed, "prepare");

  return await compactWindow(windowed);
 } catch (err) {
  if (base.cancellation.signal.aborted) err = base.cancellation.signal.reason;
  runFailed = true;
  runError = err;
  await recordFailureMetrics(finalRc ?? base, err, failureSummaryFields);
  if (base.cancellation.signal.aborted) {
   return { kind: "cancelled", source: externallyAborted ? "host" : "timeout" };
  }
  throw err;
 } finally {
  opts.abortSignal?.removeEventListener("abort", abortFromHost);
  if (base.cancellation.timeoutId) clearTimeout(base.cancellation.timeoutId);
  releaseRunLock(opts.isRunning, runSessionId);
  if (!keepApplyProgress) clearCompactProgress(base.ctx);
  // A timed-out run stages and applies nothing; failure metrics may already have run.
  // Cancelled work must never remain available to a later compaction hook; a failed run
  // clears only its own candidate (a synchronous ctx.compact throw leaves it staged).
  if (base.cancellation.signal.aborted || (runFailed && base.pendingRef.peek(runSessionId)?.runId === base.runId)) {
   base.pendingRef.clear(runSessionId);
  }
  const pipelineMs = Date.now() - base.pipelineStart;
  if (base.flags.autoTriggered && !base.cancellation.signal.aborted) {
   const dur = pipelineMs < 1000 ? pipelineMs + "ms" : (pipelineMs / 1000).toFixed(1) + "s";
   const hasPending = base.pendingRef.isPresent(runSessionId);
   if (runFailed) {
    // Automatic runs have no caller that shows the error: surface the
    // cause once per session and kind instead of a reasonless toast.
    reportIssue({
     key: "auto.run:" + classifyTelemetryFailure(runError),
     message: formatCompactErrorForUi(runError).replace(
      "Conversation unchanged.",
      base.flags.skipCompact
       ? "Automatic preparation stopped after " + dur + "; context unchanged."
       : "Smart Compact stopped after " + dur + "; no Smart Compact summary was applied.",
     ),
    }, base.ctx);
    recordIssue({ key: "auto.run.detail", message: "Last automatic run error: " + errorDetail(runError) + "." });
   } else if (hasPending || finalRc) say(
    hasPending
     ? "Smart compact prepared in " + dur + " — awaiting native /compact"
     : "Smart compact run finished in " + dur,
    "info",
   );
  }
 }

 async function runBlockStep(extracted: ExtractedRc): Promise<ReducedRc> {
  // Both stages are resolved before the first call. A stage without credentials makes no call and the
  // handoff records the degradation without spending calls that cannot succeed.
  let failureKind: TelemetryFailureKind | undefined;
  const resolves = async (stage: "summary" | "map") => {
   try {
    await resolveStageAuth(extracted, stage);
    return true;
   } catch (error) {
    extracted.cancellation.signal.throwIfAborted();
    if (stage === "summary") failureKind = classifyTelemetryFailure(error);
    return false;
   }
  };
  const summaryCredentials = await resolves("summary");
  const mapCredentials = summaryCredentials && (!extracted.segModel || await resolves("map"));
  const navigation = extracted.config.contextNavigationEnabled;
  // Anchors come from the branch snapshot like every other engine input, never from the live session.
  const anchors = navigation ? branchAnchors(extracted.branch) : [];
  // The engine calls maps for batches and one reducer; the prompt tells them apart.
  const hints = readRemediationHints(extracted.projectId);
  const pinnedPaths = [...extracted.config.pinPaths, ...hints].map(path => extracted.services.scrubber.scrubText(path).value);
  const reduced = await runBlockEngine(extracted, {
   summaryModel: extracted.summaryModel,
   mapModel: extracted.segModel ?? extracted.summaryModel,
   maxMaps: Math.max(1, extracted.services.budget.remainingCalls() - 1),
   budgetTokens: extracted.profileCfg.summaryBudgetTokens,
   batchMaxTokens: extracted.profileCfg.batchMaxTokens,
   singlePassMaxTokens: blockSinglePassLimit(extracted.profile, extracted.profileCfg),
   navigationEnabled: navigation,
   pinnedPaths,
   anchors,
   focus: extracted.focus ?? null,
   userNote: extracted.userNote ?? null,
   allowRung2: () => Promise.resolve(extracted.services.budget.remainingCalls() >= 1),
   summaryCredentialsUnavailable: !summaryCredentials,
   mapCredentialsUnavailable: !mapCredentials,
   signal: extracted.cancellation.signal,
   mapThinkingLevel: extracted.services.thinkingLevels.segmentationThinkingLevel ?? undefined,
   complete: (model, body, opts) => trackedComplete(opts.phase ?? "assemble", model, body, opts as CacheAwareOptions, extracted.services),
  });
  reduced.rc.failureKind = failureKind;
  markPhase(reduced.rc, "engine");
  return reduced.rc;
 }

 async function compactWindow(
  windowed: WindowedRc,
 ): Promise<CompactOutcome> {
  showProgressOverlay(windowed.ctx, {
   phase: 1, phaseName: "Prepare",
   detail: "Collecting messages and file changes",
   model: windowed.modelLabel, profile: windowed.profile,
  });

  const recovered = await recoverSessionLog(windowed);
  recovered.cancellation.signal.throwIfAborted();
  markPhase(recovered, "recover");

  const tiered = selectTier(recovered);
  if (!tiered) return { kind: "skipped", reason: "tier-selection-failed" };
  failureSummaryFields = { ...failureSummaryFields, tier: tiered.tier, toolPercent: tiered.toolPercent };

  const extracted = prepareInput(tiered);
  extracted.cancellation.signal.throwIfAborted();
  showProgressOverlay(extracted.ctx, {
   phase: 2, phaseName: "Summarize", detail: "Updating the handoff",
  });
  const reduced = await runBlockStep(extracted);
  failureSummaryFields = {
   ...failureSummaryFields,
   methodForMetrics: reduced.methodForMetrics,
   mode: reduced.mode,
   profile: reduced.profile,
  };
  finalRc = reduced;
  reduced.cancellation.signal.throwIfAborted();

  reduced.vlog(
   "Pipeline complete — engine=" + reduced.details.engine + " calls=" + reduced.llmCalls +
   " chunks=" + reduced.chunkCount + " tokensSaved=" + reduced.tokensSaved,
  );

  if (reduced.flags.dryRun) {
   await recordSuccessMetrics(reduced, "dry-run");
   say(
    "DRY RUN (" + reduced.details.engine + ", " + reduced.mode + ") — " +
    reduced.toCompact.length + " msgs, " + reduced.llmCalls + " calls",
    "info",
   );
   return { kind: "dry-run", details: reduced.details };
  }

  // The configured deadline bounds provider/pipeline work, not the user's
  // review time. External host cancellation remains wired during approval.
  if (base.cancellation.timeoutId) {
   clearTimeout(base.cancellation.timeoutId);
   base.cancellation.timeoutId = null;
  }

  runDamageDetection(reduced);
  markPhase(reduced, "damage");

  const willApply = !reduced.flags.skipCompact && !reduced.flags.autoTriggered;
  if (!reduced.flags.autoTriggered && willApply && reduced.config.requireApproval) {
   let decision: "apply" | "cancel" | "closed" = "cancel";
   try {
    decision = reduced.ctx.hasUI
     ? await showResultScreen(reduced.ctx, reduced.details, { approval: true, summary: reduced.finalSummary })
     : "cancel";
   } catch (err) {
    log.debugError("Approval UI stopped", err);
    reduced.notify("Approval UI failed — compaction cancelled", "warning");
   }
   reduced.cancellation.signal.throwIfAborted();
   if (decision !== "apply") {
    reduced.pendingRef.clear(reduced.sessionId);
    await recordSuccessMetrics(reduced, "cancelled");
    say("Compaction cancelled — current conversation unchanged", "info");
    return { kind: "cancelled", source: "user" };
   }
  }

  reduced.cancellation.signal.throwIfAborted();

  // Snapshot telemetry now, but append it only after session_compact proves
  // Pi applied this exact runId. This prevents failed native compactions
  // from being reported or persisted as successful.
  if (willApply) {
   showProgressOverlay(reduced.ctx, {
    phase: 3, phaseName: "Apply",
    detail: "Handoff ready · rung " + reduced.details.engineRung + " · awaiting Pi confirmation",
   });
  }
  const pending = stagePendingCompaction(reduced, buildSuccessMetrics(reduced, "success"));
  reduced.cancellation.signal.throwIfAborted();

  if (willApply) {
   applyCompaction(reduced);
   keepApplyProgress = true;
  }
  return willApply ? { kind: "apply-requested", pending } : { kind: "staged", pending };
 }
}
