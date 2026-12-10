import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import { showReceipt } from "../src/ui/receipts.ts";
import { appliedReceipt, clearCompactProgress, showProgressOverlay } from "../src/ui/overlays.ts";

function context() {
  const calls: string[] = [];
  let widgetFactory: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
  const ctx = {
    hasUI: true,
    ui: {
      setStatus: (_key: string, value: string | undefined) => calls.push("status:" + value),
      setWidget: (_key: string, value: typeof widgetFactory) => {
        widgetFactory = value;
        calls.push("widget:" + (value == null ? "clear" : "set"));
      },
      notify: (message: string) => calls.push("notify:" + message),
    },
  } as any;
  const pi = {
    appendEntry: (_customType: string, data: { text: string }) => { calls.push("entry:" + data.text); },
  } as unknown as Pick<ExtensionAPI, "appendEntry">;
  return { pi, ctx, calls, widget: () => widgetFactory };
}

describe("semantic compact progress", () => {
  it("renders completed/current/future phases and marks optional Explore skipped", () => {
    const { ctx, calls, widget } = context();
    showProgressOverlay(ctx, { phase: 3, phaseName: "Synthesize", detail: "Compressing older history · batch 2/4" });
    // Progress is a transient below-editor widget, never a footer status.
    expect(calls).toEqual(["widget:set"]);
    const component = widget()!({}, { fg: (_color: string, text: string) => text, bold: (text: string) => text });
    expect(component.render(120)).toEqual([
      "✓ Extract  – Explore  ● Synthesize  ○ Verify  ○ Apply",
      "↳ Compressing older history · batch 2/4 · conversation unchanged",
    ]);
    clearCompactProgress(ctx);
    expect(calls.slice(-1)).toEqual(["widget:clear"]);
    expect(calls.some(call => call.startsWith("notify:"))).toBeFalse();
  });

  it("renders Explore completed when the optional phase ran", () => {
    const { ctx, widget } = context();
    showProgressOverlay(ctx, { phase: 4, phaseName: "Verify", detail: "Checking facts and constraints", explorationRounds: 2 });
    const component = widget()!({}, { fg: (_color: string, text: string) => text, bold: (text: string) => text });
    expect(component.render(120)).toEqual([
      "✓ Extract  ✓ Explore  ✓ Synthesize  ● Verify  ○ Apply",
      "↳ Checking facts and constraints · conversation unchanged",
    ]);
  });

  it("reports only applied estimates, never actual context, as one transcript entry", () => {
    const { pi, ctx, calls } = context();
    showReceipt(pi, ctx, appliedReceipt({
      tokensBefore: 1_000, tokensSaved: 400, plannedAfterTokens: 550, estimatedAfterTokens: 600, estimatedYield: 0.4,
      qualityScore: 100,
      generationFallbacks: ["1 synthesis batch fallback"],
      provenance: { initialScore: 11, deterministicPatched: [{ kind: "missing-goal", goal: "ship" }], llmPatched: false, qualityFloorUsed: true, finalScore: 100, remainingGaps: [] },
    } as unknown as SmartCompactDetails));
    expect(calls.at(-1)).toContain("1,000t → planned ~550t / ~600t applied estimate");
    expect(calls.at(-1)).toContain("verified 100/100 coverage (source 11/100, safety fallback)");
    expect(calls.at(-1)).toContain("0 remaining gaps");
    expect(calls.at(-1)).toContain("fallback: 1 synthesis batch fallback");
    expect(calls.filter(call => call.startsWith("entry:"))).toHaveLength(1);
    expect(calls.filter(call => call.startsWith("notify:"))).toHaveLength(0);
    expect(calls.at(-1)).not.toContain("actual");
  });

  it("suppresses headless progress", () => {
    const { ctx, calls } = context();
    ctx.hasUI = false;
    showProgressOverlay(ctx, { phase: 1, phaseName: "Extract", detail: "Preparing" });
    expect(calls).toEqual([]);
  });
});
