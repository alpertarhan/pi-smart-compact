/** Step 2: select and validate the active-context prefix to summarize. */

import { contextUsage, estimateReaderMessageTokens, keptMessageTokens } from "../context-usage.ts";
import { keptTrimRecord, keptTrims, type KeptTrim } from "../context-operations.ts";
import { usageRefusesApplication, USAGE_UNCERTAIN } from "../pending-slot.ts";
import type {
 CompactionPlanReason,
 CompactionWindowPlan,
 PreparedRc,
 RelaxedSoftBoundary,
 WindowedRc,
} from "../run-context.ts";
import { advance } from "../run-context.ts";
import type {
 EffectiveCompactionMode,
 ProfileConfig,
 ProviderCapabilities,
 SessionMessageEntry,
} from "../../../../shared/src/types.ts";
import { adaptiveKeepTarget, MODE_POLICIES, modeFromLegacyProfile } from "../mode-policy.ts";
import {
 advancePastToolCallBoundary,
 buildToolCallBoundaryIndex,
 guardToolCallBoundary,
 smartKeepBoundaryCandidates,
} from "../../utils/helpers.ts";
import { resolveSessionId } from "../../../../shared/src/infra/session-identity.ts";
import {
 MAX_STATE_OPEN_LOOPS,
 MIN_COMPACTION_SAVING_RATIO,
 POST_SUMMARY_RESERVE_RATIO,
 TRUNC,
} from "../../../../shared/src/constants.ts";
import { safeContextPercent, type TokenEstimator } from "../../../../shared/src/utils/tokens.ts";
import { isRecord } from "../../../../shared/src/utils/type-guards.ts";
import { contextMessageEntries } from "../../infra/ai-messages.ts";
import { isInjectedMessage } from "../../utils/extraction.ts";

interface CompactionWindowPlanInput {
 msgs: SessionMessageEntry[];
 branch: unknown[];
 messageTokens: number[];
 /** Price of each message if kept: an old tool output counts as its marker. Defaults to messageTokens. */
 keptTokens?: number[];
 totalTokens: number;
 modelContextWindow?: number;
 mode: EffectiveCompactionMode;
 profileCfg: ProfileConfig;
 force: boolean;
 /** Pi is compacting now. Declining would only hand the summary to the main model, so the preset target is a goal here, not a gate. */
 hostRequested?: boolean;
 /** Estimated final summary size in the same local units as messageTokens. */
 finalSummaryAllowanceTokens?: number;
}

/** Canonical user-facing wording for every planner outcome. */
function compactionPlanReasonText(reason: CompactionPlanReason): string {
 switch (reason) {
  case "viable":
   return "safe window and useful estimated saving";
  case "no-eligible-prefix":
   return "no older prefix is available";
  case "unsafe-tool-boundary":
   return "no provider-safe complete tool-call boundary is available";
  case "retention-target-exceeded":
   return "a complete tool pair exceeds the tail target";
  case "mode-target-not-met":
   return "the estimated result misses this preset's target";
  case "insufficient-projected-saving":
   return "estimated saving is below 10%";
 }
}

/** Pure, content-free result suitable for both execution and a later UI preview. */
export function estimateFinalSummaryAllowance(
 profileCfg: ProfileConfig,
 estimator: TokenEstimator,
 providerCaps: ProviderCapabilities | undefined,
): number {
 const maxModelOutputChars = Math.ceil(
  profileCfg.summaryBudgetTokens * (providerCaps?.tokenRatioEstimate ?? 3.8),
 );
 // Hold back space for carried context and open work in addition to model output.
 const deterministicChars =
  TRUNC.PREVIOUS_SUMMARY +
  TRUNC.CONTINUITY_CAPSULE +
  MAX_STATE_OPEN_LOOPS * (TRUNC.OPEN_LOOP_SUMMARY + 24);
 const calibratedOutput = estimator.text("x".repeat(maxModelOutputChars));
 const calibratedPostProcessing = estimator.text(
  "x".repeat(deterministicChars),
 );
 const legacyFloor =
  profileCfg.summaryBudgetTokens +
  Math.ceil(profileCfg.summaryBudgetTokens * POST_SUMMARY_RESERVE_RATIO);
 return Math.max(legacyFloor, calibratedOutput + calibratedPostProcessing);
}
const PORTABLE_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Retained messages are sent to the active provider verbatim by Pi. Historical
 * wrapper/MCP names may contain dots or namespace separators that some
 * providers reject before the next turn starts. Summarize the whole offending
 * exchange instead of leaving an unusable live tail.
 */
function advancePastNonPortableToolExchanges(
 msgs: SessionMessageEntry[],
 keepFrom: number,
 toolCallIndex: ReadonlyMap<string, number>,
): number {
 if (keepFrom < 0 || keepFrom >= msgs.length) return keepFrom;
 const exchangeEnds = new Map<number, number>();
 for (let index = keepFrom; index < msgs.length; index++) {
  const message = msgs[index].message;
  if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
  const callIndex = toolCallIndex.get(message.toolCallId);
  if (callIndex === undefined || callIndex < keepFrom) continue;
  exchangeEnds.set(
   callIndex,
   Math.max(exchangeEnds.get(callIndex) ?? 0, index + 1),
  );
 }

 let adjusted = keepFrom;
 for (let index = keepFrom; index < msgs.length; index++) {
  const message = msgs[index].message;
  if (message.role === "assistant" && Array.isArray(message.content)) {
   const nonPortable = message.content.some(
    (block) =>
     isRecord(block) &&
     block.type === "toolCall" &&
     (typeof block.name !== "string" ||
      !PORTABLE_TOOL_NAME_RE.test(block.name)),
   );
   if (nonPortable)
    adjusted = Math.max(adjusted, exchangeEnds.get(index) ?? index + 1);
  } else if (
   message.role === "toolResult" &&
   typeof message.toolName === "string" &&
   !PORTABLE_TOOL_NAME_RE.test(message.toolName)
  ) {
   adjusted = Math.max(adjusted, index + 1);
  }
 }
 return adjusted;
}

export function planCompactionWindow(
 input: CompactionWindowPlanInput,
): CompactionWindowPlan {
 const {
  msgs,
  messageTokens,
  keptTokens = messageTokens,
  totalTokens,
  modelContextWindow,
  mode,
  profileCfg,
  force,
  hostRequested,
  finalSummaryAllowanceTokens,
 } = input;
 const tokenPrefix = new Array<number>(messageTokens.length + 1);
 tokenPrefix[0] = 0;
 for (let index = 0; index < messageTokens.length; index++) {
  tokenPrefix[index + 1] = tokenPrefix[index] + messageTokens[index];
 }
 const allMessageTokens = tokenPrefix[messageTokens.length];
 const keptSuffix = new Array<number>(keptTokens.length + 1).fill(0);
 for (let index = keptTokens.length - 1; index >= 0; index--) keptSuffix[index] = keptSuffix[index + 1] + keptTokens[index];
 // Host usage can include system prompt, tool schemas, images, and provider
 // accounting that are absent from our message estimator. Treat any positive
 // remainder as uncompactable fixed context. Scaling message estimates up to
 // the whole usage double-counted that overhead as
 // compactable and could approve a plan that still exceeded the model window.
 const messageScale =
  totalTokens > 0 && allMessageTokens > totalTokens
   ? totalTokens / allMessageTokens
   : 1;
 const fixedContextTokens = Math.max(0, totalTokens - allMessageTokens);
 const adaptiveKeepTokens = adaptiveKeepTarget(profileCfg.keepRecentTokens, modelContextWindow);
 const targetPercent = MODE_POLICIES[mode].targetContextPercent;
 // Execution/preflight callers provide a calibrated upper bound. Direct
 // planner consumers retain the conservative legacy floor.
 const postSummaryReserveTokens = Math.ceil(
  profileCfg.summaryBudgetTokens * POST_SUMMARY_RESERVE_RATIO,
 );
 const finalSummaryAllowance =
  finalSummaryAllowanceTokens ??
  profileCfg.summaryBudgetTokens + postSummaryReserveTokens;
 const targetRetainedTokens = modelContextWindow
  ? Math.max(
   0,
   (modelContextWindow * targetPercent) / 100 -
   fixedContextTokens -
   finalSummaryAllowance,
  )
  : adaptiveKeepTokens;
 const retentionCeiling = force
  ? adaptiveKeepTokens
  : Math.max(adaptiveKeepTokens, targetRetainedTokens);
 const rawMinimumTail = adaptiveKeepTokens / messageScale;
 const rawRetentionCeiling = retentionCeiling / messageScale;

 let rawRetained = 0;
 let keepFrom = msgs.length - 1;
 for (let i = msgs.length - 1; i >= 0; i--) {
  const next = keptTokens[i];
  if (
   rawRetained >= rawMinimumTail &&
   rawRetained + next > rawRetentionCeiling
  ) {
   keepFrom = i + 1;
   break;
  }
  rawRetained += next;
  keepFrom = i;
 }

 const relaxedSoftBoundaries: RelaxedSoftBoundary[] = [];
 const retainedAt = (from: number) =>
  Math.round(keptSuffix[from] * messageScale);
 const toolCallIndex = buildToolCallBoundaryIndex(msgs);
 // Message boundaries can overshoot the token ceiling by one message; that
 // baseline is the tightest plan this pipeline can represent.
 const effectiveRetentionCeiling = Math.max(
  retentionCeiling,
  retainedAt(keepFrom),
 );
 let hardBoundaryAdjusted = false;
 const trySoftBoundary = (
  kind: RelaxedSoftBoundary,
  candidate: number | undefined,
 ) => {
  if (candidate === undefined || candidate >= keepFrom) return;
  const guarded = guardToolCallBoundary(msgs, candidate, toolCallIndex);
  if (retainedAt(guarded) <= effectiveRetentionCeiling) {
   keepFrom = guarded;
   hardBoundaryAdjusted ||= guarded !== candidate;
  } else relaxedSoftBoundaries.push(kind);
 };

 let userOrdinal = 0;
 let protectedUserIndex: number | undefined;
 for (let index = msgs.length - 1; index >= 0; index--) {
  const message = msgs[index].message;
  if (message.role !== "user") continue;
  // Custom messages arrive as user turns; only a human turn earns this protection.
  if (msgs[index].customType || isInjectedMessage(message)) continue;
  userOrdinal++;
  protectedUserIndex = index;
  if (userOrdinal === 2) break;
 }
 trySoftBoundary("recent-user-turn", protectedUserIndex);

 const topical = smartKeepBoundaryCandidates(msgs, keepFrom).find(
  (candidate) => candidate.kind === "topical",
 );
 trySoftBoundary("topical", topical?.keepFrom);

 const boundaryBeforeHardGuard = keepFrom;
 const backwardBoundary = guardToolCallBoundary(msgs, keepFrom, toolCallIndex);
 const forwardBoundary =
  retainedAt(backwardBoundary) > effectiveRetentionCeiling
   ? advancePastToolCallBoundary(msgs, keepFrom, toolCallIndex)
   : keepFrom;
 keepFrom =
  forwardBoundary > keepFrom &&
   forwardBoundary < msgs.length &&
   retainedAt(forwardBoundary) <= effectiveRetentionCeiling
   ? forwardBoundary
   : backwardBoundary;
 hardBoundaryAdjusted ||= keepFrom !== boundaryBeforeHardGuard;
 const providerSafeBoundary = advancePastNonPortableToolExchanges(
  msgs,
  keepFrom,
  toolCallIndex,
 );
 const nonPortableTailBlocked = providerSafeBoundary >= msgs.length;
 if (!nonPortableTailBlocked && providerSafeBoundary > keepFrom) {
  keepFrom = providerSafeBoundary;
  hardBoundaryAdjusted = true;
 }
 const compactTokens = Math.round(tokenPrefix[keepFrom] * messageScale);
 const retainedTokens = retainedAt(keepFrom);
 const projectedAfterTokens =
  fixedContextTokens + retainedTokens + finalSummaryAllowance;
 const projectedSavedTokens = Math.max(0, totalTokens - projectedAfterTokens);
 const projectedYield =
  totalTokens > 0 ? projectedSavedTokens / totalTokens : 0;
 const presetTargetTokens =
  !force && modelContextWindow
   ? (modelContextWindow * targetPercent) / 100
   : fixedContextTokens + effectiveRetentionCeiling + finalSummaryAllowance;
 const targetAfterTokens = hostRequested
  ? Math.max(presetTargetTokens, projectedAfterTokens)
  : presetTargetTokens;

 let reason: CompactionPlanReason = "viable";
 const firstKeptMessage = msgs[keepFrom]?.message;
 if (
  nonPortableTailBlocked ||
  (firstKeptMessage?.role === "toolResult")
 )
  reason = "unsafe-tool-boundary";
 else if (keepFrom <= 0) reason = "no-eligible-prefix";
 else if (retainedTokens > effectiveRetentionCeiling)
  reason = "retention-target-exceeded";
 else if (
  !force &&
  modelContextWindow &&
  projectedAfterTokens > targetAfterTokens
 )
  reason = "mode-target-not-met";
 else if (projectedYield < MIN_COMPACTION_SAVING_RATIO)
  reason = "insufficient-projected-saving";

 return {
  keepFrom,
  compactTokens,
  retainedTokens,
  projectedAfterTokens,
  projectedSavedTokens,
  projectedYield,
  fixedContextTokens,
  retentionTargetTokens: effectiveRetentionCeiling,
  summaryBudgetTokens: profileCfg.summaryBudgetTokens,
  finalSummaryAllowanceTokens: finalSummaryAllowance,
  targetAfterTokens,
  hardBoundaryAdjusted,
  viable: reason === "viable",
  reason,
  relaxedSoftBoundaries,
 };
}

/**
 * Plans with old tool output priced as its marker, so earlier turns fit in the room it frees.
 * If everything then fits, nothing is left to summarize: shorten fewer outputs, at last none.
 */
export function planTrimmedWindow(
 input: Omit<CompactionWindowPlanInput, "keptTokens">,
 estimator: TokenEstimator,
 trims: KeptTrim[],
): { plan: CompactionWindowPlan; trims: KeptTrim[] } {
 for (let count = trims.length; ; count >>= 1) {
  const used = new Map(trims.slice(trims.length - count).map(item => [item.id, item]));
  const plan = planCompactionWindow({ ...input, keptTokens: keptMessageTokens(estimator, input.msgs, input.messageTokens, used) });
  if (plan.viable || !count) return { plan, trims: input.msgs.slice(plan.keepFrom).flatMap(entry => used.get(entry.id) ?? []) };
 }
}

export function resolveCompactionWindow(rc: PreparedRc): WindowedRc | null {
 const usageBasis = contextUsage(rc.ctx, rc.usagePricing);
 if (usageRefusesApplication(usageBasis)) {
  if (rc.flags.force) rc.notify(USAGE_UNCERTAIN, "warning");
  return null;
 }
 const totalTokens = usageBasis?.tokens ?? 0;
 const branch = rc.ctx.sessionManager.getBranch();
 const msgs = contextMessageEntries(branch);
 if (msgs.length < 3) {
  if (rc.flags.force)
   rc.notify(
    "Manual compaction skipped: fewer than 3 active messages are available.",
    "warning",
   );
  return null;
 }

 const mode = rc.mode ?? modeFromLegacyProfile(rc.profile);
 const modelContextWindow = rc.ctx.model?.contextWindow;
 const overflowedContext =
  !!rc.flags.overflowRecovery ||
  (Number.isFinite(modelContextWindow) &&
   (modelContextWindow ?? 0) > 0 &&
   totalTokens > (modelContextWindow as number));
 const { plan, trims } = planTrimmedWindow({
  msgs,
  branch: branch as unknown[],
  messageTokens: estimateReaderMessageTokens(rc.readerEstimator, msgs),
  totalTokens,
  modelContextWindow: rc.ctx.model?.contextWindow,
  mode,
  profileCfg: rc.profileCfg,
  force: rc.flags.force,
  hostRequested: rc.flags.hostRequested,
  // The allowance lands in the READER's post-compaction prompt: chars come
  // from the summary budget via the summary model's ratio, priced in reader
  // tokens by the reader estimator.
  finalSummaryAllowanceTokens: estimateFinalSummaryAllowance(
   rc.profileCfg,
   rc.readerEstimator,
   rc.providerCaps,
  ),
 }, rc.readerEstimator, rc.flags.trimKept ? keptTrims(branch) : []);

 if (!plan.viable) {
  if (rc.flags.force) {
   rc.notify(
    "Manual compaction skipped: " +
    compactionPlanReasonText(plan.reason) +
    ".",
    "warning",
   );
  } else {
   rc.notify(
    "Smart compaction skipped: " + compactionPlanReasonText(plan.reason) + ". No summary was prepared.",
    "warning",
   );
  }
  return null;
 }

 if (overflowedContext && plan.relaxedSoftBoundaries.length) {
  rc.notify(
   "Context exceeds the active model window. Smart Compact will summarize through soft recent-turn/checkpoint protections while preserving complete tool-call pairs.",
   "warning",
  );
 }

 const contextPercent = safeContextPercent(totalTokens, modelContextWindow);
 if (
  rc.flags.force &&
  rc.config.minContextPercent > 0 &&
  contextPercent < rc.config.minContextPercent
 ) {
  rc.notify(
   "Manual compaction override at " +
   Math.round(contextPercent) +
   "% (" +
   totalTokens.toLocaleString() +
   "t): compacting about " +
   plan.compactTokens.toLocaleString() +
   "t while preserving " +
   plan.retainedTokens.toLocaleString() +
   "t of recent context" +
   ". Early compaction is lossy; the minimum saving still applies.",
   "warning",
  );
 }

 const out = rc as PreparedRc & WindowedRc;
 out.sessionId = resolveSessionId(rc.ctx);
 out.branch = branch as unknown[];
 out.msgs = msgs;
 out.totalTokens = totalTokens;
 out.contextPercent = contextPercent;
 out.toolPercent = 0;
 out.keepFrom = plan.keepFrom;
 out.toCompact = msgs.slice(0, plan.keepFrom);
 out.firstKeptId = msgs[plan.keepFrom].id as string;
 out.compactTokens = plan.compactTokens;
 out.accTokens = plan.retainedTokens;
 out.compactionPlan = plan;
 out.keptTrim = trims.length ? keptTrimRecord(trims) : undefined;
 return advance<PreparedRc, WindowedRc>(out, "windowed");
}
