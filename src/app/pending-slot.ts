/** Session-scoped pending compaction store with TTL and bounded memory. */

import { contextUsage, estimateReaderMessageTokens } from "./context-usage.ts";
import { contextMessageEntries } from "../infra/ai-messages.ts";
import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MIN_COMPACTION_SAVING_RATIO } from "../../packages/shared/src/constants.ts";
import { exceedsYieldTarget } from "../domain/yield-gate.ts";
import type { PendingCompaction, SessionMessageEntry } from "../../packages/shared/src/types.ts";
import { branchEntryIds, resolveSessionId, type SessionIdentityContext } from "../../packages/shared/src/infra/session-identity.ts";

export function fingerprintContext(messages: readonly SessionMessageEntry[]): NonNullable<PendingCompaction["contextSnapshot"]> {
  const hash = createHash("sha256");
  // customType follows from the entry ID; omitting it keeps snapshots taken before provenance valid.
  for (const message of messages) hash.update(JSON.stringify({ ...message, customType: undefined })).update("\n");
  return { messageCount: messages.length, hash: hash.digest("hex") };
}

/** Permit append-only growth, never branch changes or edits to the captured context. */
export function pendingMatchesBranch(pending: PendingCompaction, branch: readonly { id?: unknown }[]): boolean {
  const ids = new Set(branchEntryIds(branch));
  if (!ids.has(pending.originBranchHeadId) || !ids.has(pending.firstKeptEntryId)) return false;
  if (!pending.contextSnapshot) return true;
  const messages = contextMessageEntries(branch).slice(0, pending.contextSnapshot.messageCount);
  const current = fingerprintContext(messages);
  return current.messageCount === pending.contextSnapshot.messageCount && current.hash === pending.contextSnapshot.hash;
}

/** Capture before preparation starts, not after a possibly long-running provider call. */
export function readerSignature(ctx: Pick<ExtensionContext, "model"> & Partial<Pick<ExtensionContext, "getSystemPrompt">>): string | undefined {
  const model = ctx.model;
  const prompt = ctx.getSystemPrompt?.();
  // Input capability is part of the priced replay (text-only readers send image
  // placeholders, vision readers send images); a same-id capability flip must invalidate.
  return model && JSON.stringify([model.provider, model.id, model.api, model.baseUrl, model.contextWindow, model.maxTokens, model.input ?? null,
    prompt === undefined ? null : createHash("sha256").update(prompt).digest("hex")]);
}

/** An uncertain or provably-stale-unpriced basis never authorizes application. */
export function usageRefusesApplication(usage: { basis?: string; staleProducer?: boolean } | undefined): boolean {
  return usage?.basis === "uncertain" || (usage?.basis === "unavailable" && !!usage.staleProducer);
}

/** Shared final gate for foreground and background candidates. Missing proof fails closed. */
export function revalidatePending(pending: PendingCompaction, ctx: ExtensionContext, reserveTokens = 0): PendingCompaction | null {
  const model = ctx.model;
  // A staged run carries its immutable pricing: reprice a proven-stale measurement
  // in the SAME domain instead of waiting for the new reader's first reply.
  const usage = contextUsage(ctx, pending.usagePricing);
  const tokens = usage?.tokens;
  // Insufficient basis proof fails closed: an uncertain reprojected basis, or a
  // stale measurement nobody could reprice, must never authorize application.
  if (usageRefusesApplication(usage)) return null;
  const estimatedAfter = pending.details.estimatedAfterTokens;
  if (!model || !pending.readerSignature || pending.readerSignature !== readerSignature(ctx)
    || pending.sessionId !== resolveSessionId(ctx) || !pendingMatchesBranch(pending, ctx.sessionManager.getBranch())
    || typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0
    || !Number.isFinite(pending.tokensBefore) || pending.tokensBefore <= 0
    || typeof estimatedAfter !== "number" || !Number.isFinite(estimatedAfter) || estimatedAfter < 0
    || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0 || !Number.isFinite(reserveTokens)) return null;
  // Growth accounting with a carried pricing snapshot: recompute the CURRENT
  // kept-tail with the frozen estimator and grow the estimate by exactly the
  // append-only tail delta. A fresh measurement that CORRECTS an overestimated
  // old prefix must never mask real retained-tail growth (and tail removal
  // cannot shrink the estimate below what was staged).
  let growth: number;
  let currentTail: number | null = null;
  if (pending.usagePricing) {
    // Like-for-like RAW tails: weights are computed on each FULL message list
    // (live-turn options come from full wire context) and sliced numerically at
    // the kept boundary. The staged baseline derives from the fingerprinted
    // snapshot prefix — never from the planner-normalized retainedTailTokens —
    // and advances on success so revalidating a returned candidate never
    // charges the same append twice.
    // Proof gap fails closed: pricing without a fingerprinted snapshot cannot
    // establish the staged baseline, so tail growth would silently read as 0
    // and reintroduce the masked retained-tail bypass.
    if (!pending.contextSnapshot) return null;
    const msgs = contextMessageEntries(ctx.sessionManager.getBranch());
    const cut = msgs.findIndex(entry => entry.id === pending.firstKeptEntryId);
    const staged = msgs.slice(0, pending.contextSnapshot.messageCount);
    const stagedCut = staged.findIndex(entry => entry.id === pending.firstKeptEntryId);
    if (cut < 0 || stagedCut < 0) return null; // kept boundary unverifiable: insufficient proof
    const currentWeights = estimateReaderMessageTokens(pending.usagePricing.estimate, msgs);
    const stagedWeights = estimateReaderMessageTokens(pending.usagePricing.estimate, staged);
    currentTail = currentWeights.slice(cut).reduce((sum, value) => sum + value, 0);
    const stagedRawTail = stagedWeights.slice(stagedCut).reduce((sum, value) => sum + value, 0);
    const baseline = typeof pending.tailBaselineTokens === "number" && Number.isFinite(pending.tailBaselineTokens)
      && pending.tailBaselineTokens >= 0
      ? pending.tailBaselineTokens
      : stagedRawTail;
    const tailGrowth = Math.max(0, currentTail - baseline);
    // Whole-total growth stays authoritative when a fresh measurement reports
    // MORE context than the staged basis (underestimated prefix or framing);
    // tail growth catches the masked case where a correcting measurement is
    // lower. Both directions conservative.
    growth = Math.max(tailGrowth, Math.max(0, tokens - pending.tokensBefore));
  } else {
    growth = Math.max(0, tokens - pending.tokensBefore);
  }
  const after = estimatedAfter + growth;
  const reserve = Math.max(8_192, model.maxTokens ?? 0, reserveTokens);
  const target = pending.details.targetAfterTokens;
  if (!Number.isFinite(reserve) || after >= model.contextWindow - reserve
    || (tokens - after) / tokens < MIN_COMPACTION_SAVING_RATIO
    || (typeof target === "number" && (!Number.isFinite(target) || exceedsYieldTarget(after, target)))) return null;
  const details = {
    ...pending.details, tokensBefore: tokens, estimatedAfterTokens: after,
    retainedTailTokens: (pending.details.retainedTailTokens ?? 0) + growth,
    tokensSaved: tokens - after, estimatedSavedTokens: tokens - after, estimatedYield: (tokens - after) / tokens,
  };
  return { ...pending, tokensBefore: tokens, details,
    ...(currentTail !== null ? { tailBaselineTokens: currentTail } : {}),
    metricsSnapshot: pending.metricsSnapshot && {
      ...pending.metricsSnapshot, tokensBefore: tokens, estimatedAfterTokens: after,
      retainedTailTokens: details.retainedTailTokens, tokensSaved: details.tokensSaved,
      estimatedSavedTokens: details.estimatedSavedTokens, estimatedYield: details.estimatedYield,
      contextPercent: tokens / model.contextWindow * 100,
    },
  };
}

export type ConsumeResult =
  | { kind: "ok"; pending: PendingCompaction }
  | { kind: "empty" }
  | { kind: "expired"; ageMs: number }
  | { kind: "mismatch"; expected: string; actual: string };

export interface PendingSlot {
  set(pending: PendingCompaction): void;
  consume(ctx: SessionIdentityContext): ConsumeResult;
  clear(sessionId?: string): void;
  isPresent(sessionId?: string): boolean;
  peek(sessionId?: string): Readonly<PendingCompaction> | null;
  size(): number;
}

export interface PendingSlotOptions {
  ttlMs: number | (() => number);
  /**
   * Optional ceiling (ms) past `ttlMs` for pendings the probe still certifies;
   * 0 or omitted keeps the plain TTL. The probe runs only at consume, never in
   * views: prune retains an unprobed entry until the ceiling, so `isPresent`
   * can be conservatively true for an entry that consume then expires.
   */
  maxAgeMs?: number | (() => number);
  /** Consume-time validity proof for the extended window (e.g. a live branch fingerprint). */
  stillFresh?: (pending: PendingCompaction, ctx: SessionIdentityContext) => boolean;
  now?: () => number;
  maxEntries?: number;
}

interface PendingEntry {
  value: PendingCompaction;
  createdAt: number;
}

export function createPendingSlot(opts: PendingSlotOptions): PendingSlot {
  const ttlMs = () => typeof opts.ttlMs === "function" ? opts.ttlMs() : opts.ttlMs;
  const maxAgeMs = () => typeof opts.maxAgeMs === "function" ? opts.maxAgeMs() : (opts.maxAgeMs ?? 0);
  const now = opts.now ?? Date.now;
  const maxEntries = Math.max(1, opts.maxEntries ?? 64);
  const entries = new Map<string, PendingEntry>();
  let newestSessionId: string | null = null;

  const refreshNewest = (): void => {
    newestSessionId = null;
    for (const sessionId of entries.keys()) newestSessionId = sessionId;
  };
  const deleteEntry = (sessionId: string): void => {
    if (!entries.delete(sessionId)) return;
    if (newestSessionId === sessionId) refreshNewest();
  };
  const prune = (): void => {
    const current = now();
    const cap = maxAgeMs();
    // The extended window retains unprobed entries until the ceiling; only
    // consume runs the validity probe.
    const extended = cap > 0 && Boolean(opts.stillFresh);
    let removedNewest = false;
    for (const [sessionId, entry] of entries) {
      const age = current - entry.createdAt;
      if (age <= ttlMs()) continue;
      if (extended && age <= cap) continue;
      entries.delete(sessionId);
      if (newestSessionId === sessionId) removedNewest = true;
    }
    if (removedNewest) refreshNewest();
  };

  return {
    set(pending): void {
      prune();
      // Reinsert overwrites at the newest position.
      entries.delete(pending.sessionId);
      entries.set(pending.sessionId, { value: pending, createdAt: now() });
      newestSessionId = pending.sessionId;
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        deleteEntry(oldest);
      }
    },

    consume(ctx): ConsumeResult {
      const currentSessionId = resolveSessionId(ctx);
      const entry = entries.get(currentSessionId);
      if (entry) {
        const ageMs = now() - entry.createdAt;
        if (ageMs > ttlMs()) {
          // Past the soft TTL the payload may still serve when its captured
          // context fingerprint is re-proven live; the consume site revalidates
          // again regardless, so this only removes a redundant expiry.
          const cap = maxAgeMs();
          if (cap > 0 && ageMs <= cap && opts.stillFresh?.(entry.value, ctx)) {
            deleteEntry(currentSessionId);
            return { kind: "ok", pending: entry.value };
          }
          deleteEntry(currentSessionId);
          prune();
          return { kind: "expired", ageMs };
        }
        deleteEntry(currentSessionId);
        return { kind: "ok", pending: entry.value };
      }
      prune();
      const other = newestSessionId == null ? undefined : entries.get(newestSessionId);
      return other
        ? { kind: "mismatch", expected: other.value.sessionId, actual: currentSessionId }
        : { kind: "empty" };
    },

    clear(sessionId): void {
      if (sessionId) deleteEntry(sessionId);
      else {
        entries.clear();
        newestSessionId = null;
      }
    },

    isPresent(sessionId): boolean {
      prune();
      return sessionId ? entries.has(sessionId) : entries.size > 0;
    },

    peek(sessionId): Readonly<PendingCompaction> | null {
      prune();
      const entry = sessionId
        ? entries.get(sessionId)
        : newestSessionId == null ? undefined : entries.get(newestSessionId);
      return entry?.value ?? null;
    },

    size(): number {
      prune();
      return entries.size;
    },
  };
}
