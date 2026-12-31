/** Session-scoped pending compaction store with TTL and bounded memory. */

import { contextUsage, estimateReaderMessageTokens } from "./context-usage.ts";
import { contextMessageEntries } from "../infra/ai-messages.ts";
import { createHash } from "node:crypto";
import type { BeforeAgentStartEvent, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { MIN_COMPACTION_SAVING_RATIO } from "../../../shared/src/constants.ts";
import { exceedsYieldTarget } from "../domain/yield-gate.ts";
import type { PendingCompaction, SessionMessageEntry } from "../../../shared/src/types.ts";
import { branchEntryIds, resolveSessionId, type SessionIdentityContext } from "../../../shared/src/infra/session-identity.ts";
import { isBlockRecord } from "../engine/block.ts";
import { withoutResearchNotice } from "../engine/render.ts";

export function fingerprintContext(messages: readonly SessionMessageEntry[]): NonNullable<PendingCompaction["contextSnapshot"]> {
  const hash = createHash("sha256");
  // customType follows from the entry ID; omitting it keeps snapshots taken before provenance valid.
  for (const message of messages) hash.update(JSON.stringify({ ...message, customType: undefined })).update("\n");
  return { messageCount: messages.length, hash: hash.digest("hex") };
}

/** Permit append-only growth, never branch changes or edits to the captured context. */
export function pendingMatchesBranch(pending: PendingCompaction, branch: readonly SessionEntry[]): boolean {
  const ids = new Set(branchEntryIds(branch));
  if (!ids.has(pending.originBranchHeadId) || !ids.has(pending.firstKeptEntryId)) return false;
  // A summary staged on a block base stays valid only while that base is still the last block-bearing compaction (4.5).
  if (pending.blockBaseEntryId !== undefined) {
   const last = branch.findLast((entry) => {
    if (entry.type !== "compaction") return false;
    const details = entry.details as { engine?: unknown; block?: unknown } | undefined;
    return !!details?.engine && isBlockRecord(details.block);
   });
   if ((last?.id ?? null) !== pending.blockBaseEntryId) return false;
  }
  if (!pending.contextSnapshot) return true;
  const messages = contextMessageEntries(branch).slice(0, pending.contextSnapshot.messageCount);
  const current = fingerprintContext(messages);
  return current.messageCount === pending.contextSnapshot.messageCount && current.hash === pending.contextSnapshot.hash;
}

type ReaderContext = Pick<ExtensionContext, "model"> & Partial<Pick<ExtensionContext, "getSystemPrompt">>;
export function readerSignature(ctx: ReaderContext, prompt = ctx.getSystemPrompt?.(), tools?: string): string | undefined {
  const model = ctx.model;
  // Input capability is part of the priced replay (text-only readers send image
  // placeholders, vision readers send images); a same-id capability flip must invalidate.
  return model && JSON.stringify([model.provider, model.id, model.api, model.baseUrl, model.contextWindow, model.maxTokens, model.input ?? null,
    prompt === undefined ? null : createHash("sha256").update(prompt).digest("hex"), tools]);
}

export type ReaderProof = Pick<PendingCompaction, "readerSignature" | "settledReaderSignature">;
/** Capture before preparation starts, not after a possibly long-running provider call. */
export function captureReader(ctx: ReaderContext, run?: BeforeAgentStartEvent["systemPromptOptions"], toolDefinitions?: string): ReaderProof {
  const prompt = ctx.getSystemPrompt?.();
  const tools = toolDefinitions && createHash("sha256").update(toolDefinitions).digest("hex");
  const reader = readerSignature(ctx, prompt, tools);
  if (!prompt || !run?.sections || run.forceSystemPrompt !== undefined) return { readerSignature: reader };
  // Pi appends these structured sections only for this run. Never infer them from tags in user text.
  const suffix = Object.entries(run.sections).filter(([, value]) => value)
    .map(([name, value]) => "\n\n<" + name + ">\n" + value + "\n</" + name + ">").join("");
  return {
    readerSignature: reader,
    settledReaderSignature: suffix && prompt.endsWith(suffix)
      ? readerSignature(ctx, prompt.slice(0, -suffix.length), tools) : undefined,
  };
}

export function matchesReader(proof: ReaderProof, current: ReaderProof): boolean {
  return !!proof.readerSignature && !!current.readerSignature
    && (proof.readerSignature === current.readerSignature || proof.settledReaderSignature === current.readerSignature);
}

export const USAGE_UNCERTAIN = "Context usage is uncertain after a model change. Wait for a response from the current model before compacting.";

/** An uncertain or provably-stale-unpriced basis never authorizes application. */
export function usageRefusesApplication(usage: { basis?: string; staleProducer?: boolean } | undefined): boolean {
  return usage?.basis === "uncertain" || (usage?.basis === "unavailable" && !!usage.staleProducer);
}

/** Shared final gate for foreground and background candidates. Missing proof fails closed. */
export function revalidatePending(pending: PendingCompaction, ctx: ExtensionContext, reserveTokens = 0, reader = captureReader(ctx)): PendingCompaction | null {
  const model = ctx.model;
  // A staged run carries its immutable pricing: reprice a proven-stale measurement
  // in the SAME domain instead of waiting for the new reader's first reply.
  const usage = contextUsage(ctx, pending.usagePricing);
  const tokens = usage?.tokens;
  // Insufficient basis proof fails closed: an uncertain reprojected basis, or a
  // stale measurement nobody could reprice, must never authorize application.
  if (usageRefusesApplication(usage)) return null;
  const estimatedAfter = pending.details.estimatedAfterTokens;
  if (!model || !matchesReader(pending, reader) || pending.sessionId !== resolveSessionId(ctx)) return null;
  const branch = ctx.sessionManager.getBranch();
  if (!pendingMatchesBranch(pending, branch)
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
    const msgs = contextMessageEntries(branch);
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
  const summary = pending.researchStillActive?.(branch) === false ? withoutResearchNotice(pending.summary) : pending.summary;
  let summaryGrowth = 0;
  let summaryTokens = pending.details.summaryTokens;
  if (summary !== pending.summary) {
    // Removing text can raise the density-based price. Charge increases only, separately from the tail.
    const price = pending.usagePricing?.estimate.text;
    if (!price) return null;
    const before = price(pending.summary), next = price(summary);
    if (!Number.isFinite(before) || !Number.isFinite(next) || before < 0 || next < 0) return null;
    const budget = pending.details.summaryBudgetTokens;
    if (budget !== undefined && (!Number.isFinite(budget) || next > budget)) return null;
    summaryGrowth = Math.max(0, next - before);
    summaryTokens = Math.max(before, next);
  }
  const after = estimatedAfter + growth + summaryGrowth;
  // Not the model's output limit: Pi fits a reply into the room that is left, and some limits are as large as the window.
  const reserve = Math.max(8_192, reserveTokens);
  const target = pending.details.targetAfterTokens;
  if (!Number.isFinite(reserve) || after >= model.contextWindow - reserve
    || (tokens - after) / tokens < MIN_COMPACTION_SAVING_RATIO
    || (typeof target === "number" && (!Number.isFinite(target) || exceedsYieldTarget(after, target)))) return null;
  const details = {
    ...pending.details, tokensBefore: tokens, estimatedAfterTokens: after, summaryTokens,
    retainedTailTokens: (pending.details.retainedTailTokens ?? 0) + growth,
    tokensSaved: tokens - after, estimatedSavedTokens: tokens - after, estimatedYield: (tokens - after) / tokens,
  };
  return { ...pending, summary, tokensBefore: tokens, details,
    ...(currentTail !== null ? { tailBaselineTokens: currentTail } : {}),
    metricsSnapshot: pending.metricsSnapshot && {
      ...pending.metricsSnapshot, tokensBefore: tokens, estimatedAfterTokens: after, summaryTokens,
      retainedTailTokens: details.retainedTailTokens, tokensSaved: details.tokensSaved,
      estimatedSavedTokens: details.estimatedSavedTokens, estimatedYield: details.estimatedYield,
      contextPercent: tokens / model.contextWindow * 100,
    },
  };
}

export type ConsumeResult =
  | { kind: "ok"; pending: PendingCompaction }
  | { kind: "empty" }
  | { kind: "reserved" }
  | { kind: "expired"; ageMs: number }
  | { kind: "mismatch"; expected: string; actual: string };

export interface PendingSlot {
  set(pending: PendingCompaction): void;
  consume(ctx: SessionIdentityContext, manualRunId?: string): ConsumeResult;
  clear(sessionId?: string): void;
  isPresent(sessionId?: string): boolean;
  peek(sessionId?: string): Readonly<PendingCompaction> | null;
  size(): number;
}

interface PendingSlotOptions {
  ttlMs: number | (() => number);
  now?: () => number;
  maxEntries?: number;
  /** Called once per entry removed because its TTL ran out (not for consume, clear, overwrite or eviction). */
  onExpire?: (pending: PendingCompaction) => void;
}

interface PendingEntry {
  value: PendingCompaction;
  createdAt: number;
}

export function createPendingSlot(opts: PendingSlotOptions): PendingSlot {
  const ttlMs = () => typeof opts.ttlMs === "function" ? opts.ttlMs() : opts.ttlMs;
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
    let removedNewest = false;
    for (const [sessionId, entry] of entries) {
      const age = current - entry.createdAt;
      if (age <= ttlMs()) continue;
      entries.delete(sessionId);
      opts.onExpire?.(entry.value);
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

    consume(ctx, manualRunId): ConsumeResult {
      const currentSessionId = resolveSessionId(ctx);
      const entry = entries.get(currentSessionId);
      if (entry) {
        const ageMs = now() - entry.createdAt;
        if (ageMs > ttlMs()) {
          deleteEntry(currentSessionId);
          opts.onExpire?.(entry.value);
          prune();
          return { kind: "expired", ageMs };
        }
        const reservedFor = entry.value.applyRequested ? entry.value.runId : undefined;
        if (reservedFor !== manualRunId) return { kind: "reserved" };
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
