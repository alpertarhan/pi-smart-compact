import { beforeEach, describe, expect, it } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import type { DeliveryGateState } from "../src/app/compaction-delivery.ts";
import { createFooterState, shortReason, type RunOutcome } from "../src/app/footer-status.ts";
import { onRunOutcome, outcomeOf, runSmartCompact } from "../src/app/run-smart-compact.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { fakeModel } from "./fixtures.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";

const WINDOW = 100_000;
type Options = {
  tokens?: number | null;
  gate?: DeliveryGateState;
  autoTrigger?: boolean;
  showStatus?: boolean;
  signal?: { kind: "anchor" | "rewound"; label: string; id: string };
};

function harness(options: Options = {}) {
  const ctx = {
    hasUI: true,
    model: { provider: "openai", id: "test", contextWindow: WINDOW },
    getContextUsage: () => {
      const tokens = options.tokens ?? 0;
      return { tokens, contextWindow: WINDOW, percent: tokens / WINDOW * 100 };
    },
    sessionManager: { getBranch: () => [] },
  } as unknown as ExtensionContext;
  const state = createFooterState({
    config: () => ({ ...DEFAULT_CONFIG, mode: "balanced", prepareContextPercent: 40 }),
    policy: {
      snapshot: () => ({
        agentToolAccess: "inherit" as const, agentToolEnabled: true,
        autoTrigger: options.autoTrigger ?? true, showStatus: options.showStatus ?? true,
      }),
      isAutoTriggerEnabled: () => options.autoTrigger ?? true,
    },
    gate: () => options.gate,
    navigation: () => ({ signal: () => options.signal }),
  });
  return { state, ctx, options, read: () => state.read(ctx) };
}

describe("the footer state", () => {
  it("shows one state, the highest first: running, failed, due, cleanup, fresh result, fresh navigation", () => {
    const h = harness({ tokens: 88_000, gate: { phase: "compacting", queued: 2 } });
    h.state.noteRun({ failed: "timed out" });
    expect(h.read()).toEqual({ role: "accent", head: "• compacting", notes: ["2 queued"] });

    h.options.gate = undefined;
    expect(h.read()).toEqual({ role: "error", head: "• compaction failed", notes: ["timed out"] });

    h.state.noteApplied({ tokensBefore: 41_300, tokensSaved: 32_200 } as SmartCompactDetails);
    expect(h.read()).toEqual({ role: "warning", head: "• 88%", notes: ["compaction due"] });

    h.options.tokens = 74_000;
    expect(h.read()).toEqual({ role: "dim", head: "• 74%", notes: ["cleanup available"] });

    h.options.tokens = 20_000;
    expect(h.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });

    h.options.signal = { kind: "anchor", label: "ship PR C", id: "a1" };
    expect(h.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });
  });

  it("ages by turns, never by timers: a result for two turns, a navigation event for one", () => {
    const h = harness({ tokens: 20_000 });
    h.options.signal = { kind: "anchor", label: "ship PR C", id: "a1" };
    h.state.noteSession();
    expect(h.read()).toBeUndefined();
    h.state.noteApplied({ tokensBefore: 41_300, tokensSaved: 32_200 } as SmartCompactDetails);
    h.state.noteTurnEnd();
    expect(h.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });
    h.state.noteTurnEnd();
    expect(h.read()).toBeUndefined();

    h.options.signal = { kind: "rewound", label: "entry-11", id: "b1" };
    expect(h.read()).toEqual({ role: "dim", head: "‹ returned", notes: ["entry-11"] });
    h.state.noteTurnEnd();
    expect(h.read()).toBeUndefined();
  });

  it("shows the first anchor of a session, for exactly one turn", () => {
    const h = harness({ tokens: 20_000 });
    h.state.noteSession();
    expect(h.read()).toBeUndefined();
    h.options.signal = { kind: "anchor", label: "ship PR C", id: "a1" };
    expect(h.read()).toEqual({ role: "dim", head: "› anchor", notes: ["ship PR C"] });
    h.state.noteTurnEnd();
    expect(h.read()).toBeUndefined();
  });

  it("does not show as fresh an anchor made while a higher state was showing", () => {
    const h = harness({ tokens: 20_000 });
    h.options.signal = { kind: "anchor", label: "first", id: "a0" };
    h.state.noteSession();
    expect(h.read()).toBeUndefined();
    h.options.tokens = 88_000;
    expect(h.read()).toEqual({ role: "warning", head: "• 88%", notes: ["compaction due"] });
    h.options.signal = { kind: "anchor", label: "ship PR C", id: "a1" };
    expect(h.read()).toEqual({ role: "warning", head: "• 88%", notes: ["compaction due"] });
    h.state.noteTurnEnd();
    h.options.tokens = 20_000;
    expect(h.read()).toBeUndefined();
  });

  it("ages a fresh signal only by turns that start after it appeared", () => {
    const anchor = harness({ tokens: 20_000 });
    anchor.state.noteSession();
    expect(anchor.read()).toBeUndefined();
    // An agent anchors at the end of a unit of work, and the user reads the footer of an idle session.
    anchor.state.noteTurnStart();
    anchor.options.signal = { kind: "anchor", label: "ship PR C", id: "a1" };
    expect(anchor.read()).toEqual({ role: "dim", head: "› anchor", notes: ["ship PR C"] });
    anchor.state.noteTurnEnd();
    expect(anchor.read()).toEqual({ role: "dim", head: "› anchor", notes: ["ship PR C"] });
    anchor.state.noteTurnStart();
    anchor.state.noteTurnEnd();
    expect(anchor.read()).toBeUndefined();

    const applied = harness({ tokens: 20_000 });
    applied.state.noteSession();
    expect(applied.read()).toBeUndefined();
    applied.state.noteTurnStart();
    applied.state.noteApplied({ tokensBefore: 41_300, tokensSaved: 32_200 } as SmartCompactDetails);
    applied.state.noteTurnEnd();
    expect(applied.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });
    for (let turn = 0; turn < 2; turn++) {
      applied.state.noteTurnStart();
      expect(applied.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });
      applied.state.noteTurnEnd();
    }
    expect(applied.read()).toBeUndefined();
  });

  it("is silent when healthy, and says trigger off only when a compaction is due", () => {
    expect(harness({ tokens: 39_000 }).read()).toBeUndefined();
    expect(harness({ tokens: 74_000, autoTrigger: false }).read()).toEqual({ role: "dim", head: "• 74%", notes: ["cleanup available"] });
    expect(harness({ tokens: 88_000, autoTrigger: false }).read()).toEqual({ role: "warning", head: "• 88%", notes: ["compaction due", "trigger off"] });
  });

  it("clears everything with the status setting off and at a session start", () => {
    const off = harness({ tokens: 88_000, showStatus: false });
    off.state.noteRun({ failed: "timed out" });
    expect(off.read()).toBeUndefined();
    const on = harness({ tokens: 88_000 });
    on.state.noteRun({ failed: "timed out" });
    on.state.noteSession();
    expect(on.read()).toEqual({ role: "warning", head: "• 88%", notes: ["compaction due"] });
  });

  it("keeps a failure until the next applied compaction", () => {
    const h = harness({ tokens: 20_000 });
    h.state.noteRun({ failed: "no usable summary model" });
    h.state.noteRun({});
    expect(h.read()).toEqual({ role: "error", head: "• compaction failed", notes: ["no usable summary model"] });
    h.state.noteApplied({ tokensBefore: 41_300, tokensSaved: 32_200 } as SmartCompactDetails);
    expect(h.read()).toEqual({ role: "success", head: "• 41.3K › 9.1K" });
  });

  it("keeps the delivery's words while it holds notifications", () => {
    expect(harness({ gate: { phase: "cancelled", queued: 2 } }).read())
      .toEqual({ role: "warning", head: "• compaction cancelled", notes: ["send a message to resume", "2 held"] });
    expect(harness({ gate: { phase: "delivery-error", queued: 1 } }).read())
      .toEqual({ role: "error", head: "• delivery failed", notes: ["retry on next run", "1 queued"] });
    expect(harness({ tokens: 20_000, gate: { phase: "resuming", queued: 0 } }).read())
      .toEqual({ role: "accent", head: "• compacting" });
  });
});

/** A host whose session closed under the run answers the first unfamiliar read with an error. */
function closedHost(): ExtensionContext {
  return new Proxy({ hasUI: true, sessionManager: { getSessionId: () => "s1", getBranch: () => [] } }, {
    get(target, key) {
      if (key in target) return (target as Record<string, unknown>)[String(key)];
      throw new Error("Host context lost: the session was closed");
    },
  }) as unknown as ExtensionContext;
}

describe("a run's end", () => {
  beforeEach(() => resetConfigCache());

  it("reaches the footer with a short reason, and a run that chose not to run is no failure", async () => {
    const seen: Array<RunOutcome> = [];
    onRunOutcome(outcome => { seen.push(outcome); });
    expect(outcomeOf({ kind: "skipped", reason: "model-unavailable" })).toEqual({ failed: "no usable summary model" });
    expect(outcomeOf({ kind: "skipped", reason: "already-running" })).toEqual({});
    expect(outcomeOf({ kind: "cancelled", source: "timeout" })).toEqual({ failed: "timed out" });
    expect(outcomeOf({ kind: "cancelled", source: "user" })).toEqual({});

    // A run that throws ends through the same hook, with the first clause of its error.
    let reason = "";
    await runSmartCompact({
      ctx: closedHost(),
      config: { ...DEFAULT_CONFIG }, autoTriggered: true,
      summaryModel: fakeModel("summary", 100_000), segModel: fakeModel("segment", 100_000),
      pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false },
    }).catch((error: Error) => { reason = shortReason(error.message); });
    expect(reason).not.toBe("");
    expect(seen).toEqual([{ failed: reason }]);
  });

  it("keeps a background preparation run off the failed state", async () => {
    const seen: Array<RunOutcome> = [];
    let failure: unknown;
    onRunOutcome(outcome => { seen.push(outcome); });
    await runSmartCompact({
      ctx: closedHost(),
      config: { ...DEFAULT_CONFIG }, autoTriggered: true, background: true,
      summaryModel: fakeModel("summary", 100_000), segModel: fakeModel("segment", 100_000),
      pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false },
    }).catch((error: unknown) => { failure = error; });
    expect(failure).toBeInstanceOf(Error);
    expect(seen).toEqual([]);
  });

  it("shortens a message to its first clause", () => {
    expect(shortReason("Smart compact failed: summary too large: 3 sections remain. Choose another model."))
      .toBe("summary too large: 3 sections remain");
    expect(shortReason("x".repeat(90))).toBe("x".repeat(59) + "…");
  });
});
