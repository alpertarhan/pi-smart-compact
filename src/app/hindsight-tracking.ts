import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isOpenReceipt, listReceipts, type HindsightReceipt } from "../infra/hindsight-receipts.ts";
import { hindsightTargetDigest } from "../infra/memory-ref.ts";
import { loadConfig } from "../../packages/shared/src/utils/config.ts";
import { deriveProjectIdFromCwd } from "../../packages/shared/src/utils/fingerprint.ts";
import { errorDetail, reportIssue } from "../../packages/shared/src/utils/issues.ts";
import { describeRemoteSave, refreshReceipt, resolveHindsightTarget, type RemoteSaveOutcome } from "./hindsight-memory.ts";
import { MEMORY_STATUS_TYPE } from "../../packages/shared/src/constants.ts";

const MAX_TRACKED = 32;
interface TrackedReceipt {
  receipt: HindsightReceipt;
  startedAt: number;
  epoch: number;
  resumed: boolean;
  checked: boolean;
  lastError?: string;
}

/** Status reads only: never submits, retries or resolves a remote memory. */
export function registerHindsightTracking(pi: ExtensionAPI, options: {
  pollIntervalMs?: number;
  maxTrackingMs?: number;
} = {}): { observe: (outcome: RemoteSaveOutcome, ctx: ExtensionContext) => boolean } {
  if (typeof pi.events?.on !== "function" || typeof pi.sendMessage !== "function") return { observe: () => false };
  const interval = options.pollIntervalMs ?? 5_000;
  const maxTrackingMs = options.maxTrackingMs ?? 120_000;
  const jobs = new Map<string, TrackedReceipt>();
  let resumedResults: TrackedReceipt[] = [];
  let active: { ctx: ExtensionContext; sessionId: string; projectId: string } | undefined;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<void> | undefined;
  let abort: AbortController | undefined;

  function targetFor(receipt: HindsightReceipt, generation = epoch) {
    if (!active || generation !== epoch) return;
    try {
      if (active.ctx.sessionManager.getSessionId() !== active.sessionId
        || deriveProjectIdFromCwd(active.ctx.cwd) !== active.projectId
        || receipt.projectId !== active.projectId) return;
      const target = resolveHindsightTarget(loadConfig());
      if (target.enabled && target.ok && target.target.baseUrl === receipt.baseUrl
        && target.target.bankId === receipt.bankId) return target.target;
    } catch { /* A disposed context cannot authorize background work. */ }
  }

  function publish(job: TrackedReceipt, expired = false): void {
    const receipt = job.receipt;
    const target = targetFor(receipt, job.epoch);
    const context = active;
    if (!target || !context || receipt.state === "deleted") return;
    const outcome: RemoteSaveOutcome = receipt.state === "completed" ? { state: "completed", receipt }
      : receipt.state === "failed" ? { state: "failed", receipt, reason: receipt.detail ?? "operation failed" }
        : receipt.state === "accepted"
          ? { state: "accepted", receipt, operationStatus: "pending" }
          : { state: "unknown", receipt, reason: job.lastError ?? receipt.detail ?? "completion not confirmed" };
    const memoryId = receipt.documentId.slice(4);
    const ref = "hindsight:" + memoryId + "@" + hindsightTargetDigest(target.baseUrl, target.bankId, receipt.projectId, memoryId);
    // For the model only; the human view is drawn from `details` by ui/message-renderers.ts.
    // The leading tag keeps old and new notices alike recognisable as harness text.
    const reason = "reason" in outcome ? outcome.reason : undefined;
    const content = `<memory_status backend="hindsight" state="${outcome.state}">\n`
      + (expired ? "Last observed memory state: " : "") + describeRemoteSave(outcome)
      + "\nRef: " + ref
      + (expired && job.lastError ? "\nLast status check failed: " + job.lastError : "")
      + (expired ? "\nBackground tracking stopped at its time limit." : "")
      + "\n</memory_status>";
    let delivered = false;
    const deliver = () => {
      if (delivered || !targetFor(receipt, job.epoch)) return;
      // A resolve or a newer status observed while compaction held this notice wins.
      const latest = listReceipts(receipt, receipt.documentId).find(item => item.key === receipt.key);
      if (!latest || latest.state !== receipt.state) return;
      pi.sendMessage({ customType: MEMORY_STATUS_TYPE, content, display: true,
        details: { backend: "hindsight", state: outcome.state, ref, expired, title: receipt.title,
          ...(reason ? { reason } : {}), ...(expired && job.lastError ? { lastError: job.lastError } : {}) } }, { triggerTurn: false });
      delivered = true;
    };
    const request = { version: 1, sessionId: context.sessionId, deliver, deferred: false };
    pi.events.emit("smart-compact:defer-delivery", request);
    if (!request.deferred) deliver();
  }

  function publishResumed(): void {
    if (!resumedResults.length || [...jobs.values()].some(job => job.resumed)) return;
    const batch = resumedResults;
    resumedResults = [];
    const context = active;
    if (!context || !targetFor(batch[0].receipt, batch[0].epoch)) return;
    let delivered = false;
    const deliver = () => {
      if (delivered || !targetFor(batch[0].receipt, batch[0].epoch)) return;
      const latest = new Map(listReceipts(batch[0].receipt).map(receipt => [receipt.key, receipt]));
      const counts = { completed: 0, failed: 0, accepted: 0, unknown: 0 };
      for (const job of batch) {
        const receipt = latest.get(job.receipt.key);
        if (!receipt || receipt.state === "deleted") continue;
        if (receipt.state === "completed" || receipt.state === "failed" || receipt.state === "accepted") {
          counts[receipt.state]++;
        } else counts.unknown++;
      }
      const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
      if (!total) return;
      const summary = Object.entries(counts).filter(([, count]) => count > 0)
        .map(([state, count]) => `${count} ${state === "accepted" ? "accepted (completion unconfirmed)" : state}`).join(", ");
      const content = '<memory_status backend="hindsight" state="summary">\n'
        + `Hindsight: ${total} earlier submissions: ${summary}.`
        + "\n</memory_status>";
      pi.sendMessage({ customType: MEMORY_STATUS_TYPE, content, display: true,
        details: { backend: "hindsight", state: "summary", resumed: true, total, counts } }, { triggerTurn: false });
      delivered = true;
    };
    const request = { version: 1, sessionId: context.sessionId, deliver, deferred: false };
    pi.events.emit("smart-compact:defer-delivery", request);
    if (!request.deferred) deliver();
  }

  async function check(job: TrackedReceipt, signal: AbortSignal): Promise<void> {
    if (jobs.get(job.receipt.key) !== job) return;
    const target = targetFor(job.receipt, job.epoch);
    if (!target) { jobs.delete(job.receipt.key); return; }
    const remaining = job.startedAt + maxTrackingMs - Date.now();
    if (!job.checked || remaining > 0) {
      // Every receipt gets one status check bounded only by the client request
      // timeout; the tracking deadline limits later polls, not the first look.
      const bounded = job.checked ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, remaining))]) : signal;
      job.checked = true;
      try {
        job.receipt = await refreshReceipt(target, job.receipt, bounded);
        job.lastError = undefined;
      } catch (error) {
        job.lastError = errorDetail(error);
      }
    }
    if (signal.aborted || jobs.get(job.receipt.key) !== job || !targetFor(job.receipt, job.epoch)) return;
    const expired = Date.now() - job.startedAt >= maxTrackingMs;
    if (!isOpenReceipt(job.receipt) || expired) {
      jobs.delete(job.receipt.key);
      if (job.resumed) resumedResults.push(job);
      else publish(job, expired && isOpenReceipt(job.receipt));
    }
  }

  function schedule(): void {
    if (!active || !jobs.size || timer || flight) return;
    timer = setTimeout(() => {
      timer = undefined;
      const generation = epoch;
      const controller = new AbortController();
      abort = controller;
      const batch = [...jobs.values()];
      const pending = (async () => {
        for (let i = 0; i < batch.length && generation === epoch; i += 3) {
          await Promise.all(batch.slice(i, i + 3).map(job => check(job, controller.signal)));
        }
        if (generation === epoch) publishResumed();
      })().catch(error => {
        if (active && generation === epoch) reportIssue({ key: "hindsight.tracking", message:
          "Hindsight background status tracking could not finish (" + errorDetail(error) + "). smart_recall can refresh the receipts.", error }, active.ctx);
      }).finally(() => {
        if (flight === pending) flight = undefined;
        if (generation === epoch) schedule();
      });
      flight = pending;
    }, interval);
    timer.unref();
  }

  function add(receipt: HindsightReceipt, resumed = false): boolean {
    if (!targetFor(receipt) || !/^psc-cg-[0-9a-f]{24}$/.test(receipt.documentId)) return false;
    if (!isOpenReceipt(receipt)) { jobs.delete(receipt.key); return false; }
    const existing = jobs.get(receipt.key);
    if (existing) {
      // An explicit save in this session gets its own result, not a backlog summary.
      if (!resumed) existing.resumed = false;
      return true;
    }
    if (jobs.size >= MAX_TRACKED) {
      reportIssue({ key: "hindsight.tracking-full", message:
        "Hindsight is already tracking 32 submissions; this receipt remains in the ledger. Use smart_recall to refresh it." }, active?.ctx);
      return false;
    }
    jobs.set(receipt.key, { receipt, startedAt: Date.now(), epoch, resumed, checked: false });
    schedule();
    return true;
  }

  async function stop(): Promise<void> {
    epoch++;
    active = undefined;
    jobs.clear();
    resumedResults = [];
    clearTimeout(timer);
    timer = undefined;
    abort?.abort();
    await flight;
  }
  pi.on("session_start", async (_event, ctx) => {
    await stop();
    const projectId = deriveProjectIdFromCwd(ctx.cwd);
    if (!projectId) return;
    active = { ctx, projectId, sessionId: ctx.sessionManager.getSessionId() };
    const target = resolveHindsightTarget(loadConfig());
    if (!target.enabled || !target.ok) return;
    try {
      const pending = listReceipts({ ...target.target, projectId }).filter(isOpenReceipt)
        .sort((a, b) => b.createdAt - a.createdAt);
      for (const receipt of pending) {
        if (jobs.size >= MAX_TRACKED) break;
        add(receipt, true);
      }
    } catch (error) {
      reportIssue({ key: "hindsight.tracking-ledger", message:
        "Hindsight background tracking could not read its receipt ledger (" + errorDetail(error) + "). No remote request was sent.", error }, ctx);
    }
  });
  pi.on("session_shutdown", stop);

  return { observe: (outcome, ctx) => {
    try {
      if (!active || ctx.sessionManager.getSessionId() !== active.sessionId || ctx.cwd !== active.ctx.cwd) return false;
      if (!outcome.receipt) return false;
      if (outcome.state === "completed" || outcome.state === "failed") {
        jobs.delete(outcome.receipt.key);
        return false;
      }
      return add(outcome.receipt);
    } catch { return false; } // A late save result must not start work in a replacement session.
  } };
}
