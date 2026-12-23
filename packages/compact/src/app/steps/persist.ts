/**
 * Apply compaction and persist durable state.
 *
 * Lifecycle invariants:
 *
 *  - `pendingRef` is set immediately so `session_before_compact` can consume
 *    it. We MUST clear it on failure so no stale summary outlives a
 *    `ctx.compact()` error.
 *
 *  - Compaction state is persisted **after** the
 *    host emits the matching `session_compact` entry. `ctx.compact.onComplete`
 *    is UI feedback only and is not a durable-commit authority. If we wrote state
 *    eagerly and the compact failed, the next run would believe a successful
 *    compaction had happened — corrupting damage detection and the next handoff.
 *
 *  - For manual / tool runs we run damage detection against the existing
 *    branch's previous compaction as a best-effort signal.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { RunContext } from "../run-context.ts";
import type {
  LlmMessage,
  MetricsSnapshot,
  PendingCompaction,
} from "../../../../shared/src/types.ts";
import { isSharedProjectId } from "../../../../shared/src/utils/fingerprint.ts";
import { carryNewerOverrides, saveCompactionState } from "../../utils/state.ts";
import { appendMetricsSnapshot } from "../../utils/cache.ts";
import { commitPreparedConversationBackup } from "../../utils/backups.ts";
import {
  detectDamage,
  logDamageReport,
  writeRemediationHints,
} from "../../utils/damage.ts";
import { isRecord, sanitizeSmartCompactDetails } from "../../../../shared/src/utils/type-guards.ts";
import { recordFailureMetrics } from "./metrics.ts";
import type { ReducedRc } from "../run-context.ts";
import { extractText, HISTORY_SUMMARY_RE, isInjectedMessage } from "../../utils/extraction.ts";
import { clearCompactProgress } from "../../ui/overlays.ts";
import { formatCompactErrorForUi } from "../../ui/error-format.ts";
import { branchEntryIds } from "../../../../shared/src/infra/session-identity.ts";
import { fingerprintContext } from "../pending-slot.ts";
import { takeArchivedReads } from "../context-evidence.ts";

import { errorDetail, notifyUser, recordIssue } from "../../../../shared/src/utils/issues.ts";
import * as log from "../../../../shared/src/utils/logger.ts";

/**
 * Persist durable state for an applied payload.
 *
 * `session_before_compact` only stages a candidate; Pi may still abort. The
 * extension calls this function exactly once from the correlated
 * `session_compact` event after the compaction entry exists. Best-effort:
 * persistence failures are logged without corrupting the host session.
 */
export async function persistAppliedState(
  pending: PendingCompaction,
): Promise<string[]> {
  if (!pending.projectId)
    return pending.compactionState
      ? ["project state (project identity unavailable)"]
      : [];
  const failures: string[] = [];
  // "unknown" is shared by every HOME/root session: only session-scoped state may live under it.
  const shared = isSharedProjectId(pending.projectId);
  if (pending.compactionState && !(shared && !pending.compactionState.scope)) {
    if (!saveCompactionState(pending.projectId, carryNewerOverrides(pending.projectId, pending.compactionState))) {
      failures.push("continuity state");
    }
  }
  return failures;
}

export async function commitAppliedCompaction(
  pending: PendingCompaction,
): Promise<string[]> {
  const startedAt = Date.now();
  // The backup is the restore point for the state, so it lands first.
  const backupFailed =
    pending.preparedBackup &&
    !(await commitPreparedConversationBackup(pending.preparedBackup));
  const failures = await persistAppliedState(pending);
  if (backupFailed) failures.push("conversation backup");
  if (!pending.metricsSnapshot) return failures;
  const metricsWritten = await appendMetricsSnapshot(pending.sessionId, {
    ...pending.metricsSnapshot,
    coverage: pending.coverage,
   // Drained here, not at staging, so a discarded candidate keeps the count.
   archivedReads: takeArchivedReads(pending.sessionId) || undefined,
    persistenceStatus: failures.length ? "partial" : "complete",
    persistenceFailures: failures.length ? failures : undefined,
    phaseTimings: [
      ...(pending.metricsSnapshot.phaseTimings ?? []),
      { phase: "persist", durationMs: Date.now() - startedAt },
    ],
  });
  if (!metricsWritten) failures.push("metrics log");
  return failures;
}

/** Run post-compaction damage detection. Best-effort — never throws. */
export function runDamageDetection(rc: RunContext): void {
  try {
    const boundary = rc.branch.findLastIndex(e => isRecord(e) && e.type === "compaction");
    const previous = rc.branch[boundary];
    if (!isRecord(previous) || !previous.details) return;
    const safeDetails = sanitizeSmartCompactDetails(previous.details);
    if (!safeDetails) {
      rc.vlog(
        "Damage detection skipped: previous compaction details have an unrecognized shape",
      );
      return;
    }

    // After Pi's leading summary, projected IDs follow branch order, including
    // retained older turns. Match provenance only; content may be edited or omitted.
    let next = 0;
    while (next < rc.msgs.length && rc.msgs[next].id === previous.id) next++;
    const sample: LlmMessage[] = [];
    for (let i = 0; i < rc.branch.length && next < rc.msgs.length; i++) {
      const source = rc.branch[i];
      if (!isRecord(source) || source.id !== rc.msgs[next].id) continue;
      const { message, customType } = rc.msgs[next++];
      if (i <= boundary || source.type !== "message" || !isRecord(source.message) ||
          source.message.role !== message.role || message.role === "system" ||
          customType !== undefined || message.customType !== undefined) continue;
      if (message.role === "user") {
        const text = extractText(message.content);
        if (isInjectedMessage(message, text) || HISTORY_SUMMARY_RE.test(text)) continue;
      }
      sample.push(message);
      if (sample.length === 15) break;
    }
    if (sample.length < 3) return;
    const damage = detectDamage(sample, safeDetails);
    if (damage.damageScore > 0) {
      rc.notify("Previous compaction damage: " + damage.summary, "warning");
    }
    logDamageReport(rc.sessionId, damage, safeDetails, rc.projectId);
    // Feed re-read files forward as remediation hints so the next compaction
    // preserves them instead of losing them again.
    if (damage.reReadFiles.length > 0) {
      writeRemediationHints(rc.projectId, damage.reReadFiles);
    }
  } catch (err) {
    recordIssue({ key: "damage.detect", message: "Damage detection was skipped (" + errorDetail(err) + "). The compaction is unaffected.", error: err });
  }
}

/**
 * Stash the prepared compaction in pendingRef and trigger the native compact
 * if appropriate. Returns the pending summary so callers can decide whether
 * the run should keep running side effects (it does until the timeout/cleanup
 * step decides otherwise).
 */
export function stagePendingCompaction(
  rc: RunContext,
  metricsSnapshot?: MetricsSnapshot,
): PendingCompaction {
  // The producing branch head is immutable provenance. The consumer rejects
  // this payload unless both it and the kept-entry boundary remain in the
  // active branch ancestry.
  const originBranchHeadId = branchEntryIds(
    rc.branch as Array<{ id?: unknown }>,
  ).at(-1);
  if (!originBranchHeadId)
    throw new Error("Pending compaction requires an identifiable branch head");
  const pending: PendingCompaction = {
    runId: rc.runId,
    applyRequested: !rc.flags.skipCompact && !rc.flags.autoTriggered,
    summary: rc.finalSummary,
    ...(rc.interruptedResearch && { researchStillActive: rc.interruptedResearch.isCurrent }),
    firstKeptEntryId: rc.firstKeptId,
    originBranchHeadId,
    contextSnapshot: fingerprintContext(rc.msgs),
    ...rc.reader,
    tokensBefore: rc.totalTokens,
    details: rc.details,
    metricsSnapshot,
    coverage: rc.engineRun?.counters?.coverage,
    compactionState: rc.compactionState,
    // The block engine stages on its base; the slot re-checks that base at apply time.
    ...(rc.details.engine ? { blockBaseEntryId: rc.engineRun?.baseEntryId ?? null } : {}),
    projectId: rc.projectId,
    sessionId: rc.sessionId,
    preparedBackup: rc.preparedBackup,
    usagePricing: rc.usagePricing,
  };
  rc.pendingRef.set(pending);
  return pending;
}

// Pi awaits idle before its hook, which has no request ID and can outlive the staged payload.
const manualApply = new AsyncLocalStorage<{ sessionId: string; runId: string; used: boolean }>();

export function takeManualApply() {
  const request = manualApply.getStore();
  if (!request || request.used) return;
  request.used = true;
  return request;
}

/**
 * Trigger Pi's native compact in non-auto/non-tool runs. Failure clears the
 * pendingRef so the next compact event cannot grab a stale summary.
 *
 * `session_compact` owns success metrics and durable commit. onError removes
 * the correlated staged candidate; direct/test callers retain a safe metrics
 * fallback when no lifecycle handler is installed.
 */
export function applyCompaction(rc: ReducedRc): void {
  if (rc.flags.skipCompact || rc.flags.autoTriggered) return;
  const request = { sessionId: rc.sessionId, runId: rc.runId, used: false };
  manualApply.run(request, () => rc.ctx.compact({
    onComplete: () => { request.used = true; },
    onError: (e) => {
      request.used = true;
      clearCompactProgress(rc.ctx);
      // Only this run's candidate: a newer run may already have staged its own.
      if (rc.pendingRef.peek(rc.sessionId)?.runId === rc.runId) rc.pendingRef.clear(rc.sessionId);
      const handled = rc.onNativeApplyError?.(rc.runId, e) ?? false;
      if (!handled) {
        void recordFailureMetrics(rc, e, {
          sessionId: rc.sessionId,
          tier: rc.tier,
          contextPercent: rc.contextPercent,
          toolPercent: rc.toolPercent,
          totalTokens: rc.totalTokens,
          profile: rc.profile,
          mode: rc.mode,
        });
      }
      log.debugError("Native compaction apply failed", e);
      notifyUser(rc.ctx, formatCompactErrorForUi(e), "error");
    },
  }));
}
