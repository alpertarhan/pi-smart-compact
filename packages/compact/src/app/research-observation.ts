import type { ExtensionContext, SessionCompactEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import { inspectContext } from "./context-operations.ts";

const empty = () => ({ eligible: 0, continued: 0, rewinds: 0, compactions: 0, laterTurns: 0 });
export type ResearchStats = ReturnType<typeof empty>;

interface Observation {
  sessionId: string;
  checkpointId: string;
  turn: number;
  candidate: boolean;
  point?: { turn: number; leaf: string; nextStarted: boolean; continued: boolean };
}

/** One live checkpoint and session totals. Never consulted by the scheduling or editing paths. */
export function createResearchObservation(access: (ctx: ExtensionContext) => boolean) {
  let session: string | undefined;
  let totals = empty();
  let active: Observation | undefined;
  const stop = () => { active = undefined; };
  const reset = () => { stop(); session = undefined; totals = empty(); };
  const current = (ctx: ExtensionContext) => {
    try {
      if (active && (ctx.signal?.aborted || resolveSessionId(ctx) !== active.sessionId || !access(ctx))) stop();
      return active;
    } catch { stop(); }
  };
  // A later turn_end handler may have added a competing draft after our hook ran.
  const checkBoundary = (ctx: ExtensionContext) => {
    if (!active?.point || active.point.nextStarted || active.turn !== active.point.turn) return;
    const leaf = ctx.sessionManager.getLeafEntry?.();
    if (leaf?.id !== active.point.leaf) {
      if (leaf?.type === "message" && leaf.message.role === "user") return stop();
      totals.eligible--;
      active.point = undefined;
    }
  };
  const close = (outcome: "rewinds" | "compactions") => {
    if (active?.point) {
      totals[outcome]++;
      totals.laterTurns += active.turn - active.point.turn;
    }
    stop();
  };
  return {
    stop, reset, checkBoundary,
    stats(ctx: ExtensionContext): ResearchStats {
      return session === resolveSessionId(ctx) ? { ...totals } : empty();
    },
    begin(sessionId: string, checkpointId: string, turn: number) {
      if (session !== sessionId) reset();
      session = sessionId;
      active = { sessionId, checkpointId, turn, candidate: false };
    },
    turnEnd(event: TurnEndEvent, ctx: ExtensionContext) {
      if (!active) return;
      if (event.outcome !== "completed" || event.context.pendingMessages.length || !current(ctx)) return stop();
      active.candidate = false;
      if (event.turnIndex > active.turn) active.turn = event.turnIndex;
    },
    validated(checkpointId?: string) {
      if (active && active.checkpointId !== checkpointId) stop();
    },
    // Share Pi's raw reading with the ordinary pressure calculation, before reader repricing.
    pressureContext(ctx: ExtensionContext): ExtensionContext {
      if (!active || active.point) return ctx;
      const usage = ctx.getContextUsage?.();
      const tokens = usage?.tokens;
      const window = ctx.model?.contextWindow;
      active.candidate = typeof window === "number" && Number.isFinite(window) && window > 0
        && tokens != null && Number.isFinite(tokens) && tokens / window >= 0.84;
      return Object.create(ctx, { getContextUsage: { value: () => usage } });
    },
    // The extension's last turn_end hook has seen competing drafts and checked the pending slot.
    observe(event: TurnEndEvent, ctx: ExtensionContext, available?: (ctx: ExtensionContext) => boolean) {
      if (!active?.candidate || active.point || event.turnIndex !== active.turn || event.entries.length || !event.toolResults.length
        || event.message?.role !== "assistant" || event.message.stopReason !== "toolUse"
        || event.context.canContinue === false) return;
      try {
        if (ctx.isIdle?.() || ctx.hasPendingMessages?.() || available?.(ctx) === false) return;
        const branch = ctx.sessionManager.getBranch();
        if (inspectContext(branch, active.sessionId).checkpoint?.id !== active.checkpointId) return stop();
        const leaf = branch.at(-1)?.id;
        if (!leaf || !event.toolResultEntryIds.includes(leaf)) return;
        active.point = { turn: event.turnIndex, leaf, nextStarted: false, continued: false };
        totals.eligible++;
      } catch { stop(); }
    },
    turnStart(turn: number, ctx: ExtensionContext) {
      checkBoundary(ctx);
      if (!active) return;
      if (turn !== active.turn + 1) return stop(); // a retry or another run
      if (active.point) active.point.nextStarted = true;
    },
    context(ctx: ExtensionContext) {
      const point = active?.point;
      if (!point?.nextStarted || point.continued || !current(ctx)) return;
      if (ctx.isIdle?.() || ctx.hasPendingMessages?.() || ctx.sessionManager.getLeafId() !== point.leaf) return stop();
      point.continued = true;
      totals.continued++;
    },
    rewound(ctx: ExtensionContext) {
      if (current(ctx)) close("rewinds");
    },
    compacted(event: SessionCompactEvent, ctx: ExtensionContext) {
      if (!current(ctx)?.point || !active) return stop();
      const branch = ctx.sessionManager.getBranch();
      const applied = branch.findIndex(entry => entry.id === event.compactionEntry.id);
      if (applied < 0 || inspectContext(branch.slice(0, applied), active.sessionId).checkpoint?.id !== active.checkpointId) return stop();
      close("compactions");
    },
  };
}
