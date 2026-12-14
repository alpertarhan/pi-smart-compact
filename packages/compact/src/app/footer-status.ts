import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactConfig, SmartCompactDetails } from "../../../shared/src/types.ts";
import type { FooterSegment } from "../../../shared/src/ui/footer-status.ts";
import type { NavigationController } from "../../../shared/src/app/extensions.ts";
import { contextPressure } from "./background-preparation.ts";
import type { DeliveryGateState } from "./compaction-delivery.ts";
import type { SmartCompactPolicy } from "./smart-compact-policy.ts";

/** 41300 reads 41.3K and 9100 reads 9.1K: one decimal below 100K keeps both precise. */
function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 100_000) return (count / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  if (count < 1_000_000) return Math.round(count / 1000) + "K";
  return (count / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
}

/** A run's end as the footer needs it: a failure with a short reason, or nothing. */
export interface RunOutcome {
  failed?: string;
}

/** The first clause of a run's error, without the product's prefixes: enough to name the cause. */
export function shortReason(message: string): string {
  const bare = message
    .replace(/^(Smart Compact|Smart compact|Compaction)[: ]+\s*/, "")
    .replace(/^(failed|cancelled|skipped)[—:-]\s*/i, "");
  const clause = (bare.split(/(?<=[.;])\s/, 1)[0] ?? "").replace(/[.;:]$/, "").trim();
  return clause.length <= 60 ? clause : clause.slice(0, 59) + "…";
}

/**
 * What the footer says about Smart Compact. One state shows, the highest first, and fresh
 * states age by turns, never by timers: deterministic, and the same in a test as at a terminal.
 */
export interface FooterState {
  read(ctx: ExtensionContext): FooterSegment | undefined;
  /** A turn started. Fresh states age only by turns that start after they appeared. */
  noteTurnStart(): void;
  /** A turn ended. */
  noteTurnEnd(): void;
  /** Another session, or a reload: nothing of the old one is fresh or failed here. */
  noteSession(): void;
  noteRun(outcome: RunOutcome): void;
  /** A compaction was applied. Without details it was Pi's own: no result text, but a failure ends. */
  noteApplied(details?: SmartCompactDetails): void;
}

const RESULT_TURNS = 2;
const SIGNAL_TURNS = 1;

export function createFooterState(deps: {
  config: () => CompactConfig;
  policy: Pick<SmartCompactPolicy, "isAutoTriggerEnabled" | "snapshot">;
  gate: (ctx: ExtensionContext) => DeliveryGateState | undefined;
  navigation: () => Pick<NavigationController, "signal"> | undefined;
}): FooterState {
  let turns = 0;
  let turnOpen = false;
  let failed: string | undefined;
  let result: { text: string; until: number } | undefined;
  /** The last signal read: an entry id, null for none, undefined until the session's first read. */
  let seenSignal: string | null | undefined;
  let freshSignal: { id: string; until: number } | undefined;
  /**
   * The turn count at which a state raised now expires. Fresh states age only by turns that start
   * after they appeared: an agent anchors at the end of a unit of work, and the user reads the
   * footer of an idle session, so the turn in progress does not count.
   */
  const expiry = (turnsToLive: number): number => turns + (turnOpen ? 1 : 0) + turnsToLive;

  return {
    read(ctx) {
      if (!deps.policy.snapshot().showStatus) return undefined;
      // News is a change since the last read, whatever else the footer showed meanwhile.
      // The first read of a session only records what is there.
      const event = deps.navigation()?.signal(ctx);
      const current = event?.id ?? null;
      if (seenSignal === undefined) seenSignal = current;
      else if (current !== null && current !== seenSignal) freshSignal = { id: current, until: expiry(SIGNAL_TURNS) };
      seenSignal = current;

      const gate = deps.gate(ctx);
      if (gate?.phase === "compacting" || gate?.phase === "resuming") {
        return { role: "accent", head: "• compacting", ...(gate.queued ? { notes: [gate.queued + " queued"] } : {}) };
      }
      if (gate?.phase === "cancelled") {
        return { role: "warning", head: "• compaction cancelled", notes: ["send a message to resume", gate.queued + " held"] };
      }
      if (gate?.phase === "delivery-error") {
        return { role: "error", head: "• delivery failed", notes: ["retry on next run", gate.queued + " queued"] };
      }
      if (failed) return { role: "error", head: "• compaction failed", notes: [failed] };

      const pressure = contextPressure(ctx, deps.config());
      const percent = "• " + Math.round(pressure.percent ?? 0) + "%";
      // Pi's own footer shows the percentage, so this one speaks only once there is something to do.
      if (pressure.compaction) {
        return { role: "warning", head: percent, notes: ["compaction due", ...(deps.policy.isAutoTriggerEnabled() ? [] : ["trigger off"])] };
      }
      if (pressure.cleanup) return { role: "dim", head: percent, notes: ["cleanup available"] };
      if (result && turns < result.until) return { role: "success", head: "• " + result.text };

      if (event && freshSignal?.id === event.id && turns < freshSignal.until) {
        return { role: "dim", head: event.kind === "anchor" ? "› anchor" : "‹ returned", notes: [event.label] };
      }
      return undefined;
    },
    noteTurnStart() {
      turnOpen = true;
    },
    noteTurnEnd() {
      turns++;
      turnOpen = false;
    },
    noteSession() {
      failed = undefined;
      result = undefined;
      seenSignal = undefined;
      freshSignal = undefined;
      turnOpen = false;
    },
    noteRun(outcome) {
      if (outcome.failed) failed = outcome.failed;
    },
    noteApplied(details) {
      failed = undefined;
      if (!details) return;
      const before = details.tokensBefore ?? 0;
      const after = details.estimatedAfterTokens ?? Math.max(0, before - (details.tokensSaved ?? 0));
      result = { text: tokens(before) + " › " + tokens(after), until: expiry(RESULT_TURNS) };
    },
  };
}
