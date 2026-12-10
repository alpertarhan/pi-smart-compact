import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import {
  RECEIPT_ENTRY,
  receiptRenderer,
  registerEntryRenderers,
  showReceipt,
} from "../src/ui/receipts.ts";
import { appliedReceipt } from "../src/ui/overlays.ts";

type Entry = Parameters<typeof receiptRenderer>[0];
type Options = Parameters<typeof receiptRenderer>[1];
const theme = {
  fg: (color: string, text: string) => `<${color}>${text}</>`,
  bold: (text: string) => `<b>${text}</b>`,
} as unknown as Theme;
const options = { expanded: false, keyText: () => "", keyHint: () => "" } as unknown as Options;
const entry = (data: unknown): Entry => ({ type: "custom", customType: RECEIPT_ENTRY, data }) as unknown as Entry;
// Text pads each line to the width it is drawn at, as Pi's transcript expects.
const draw = (data: unknown) => receiptRenderer(entry(data), options, theme)?.render(80).map(line => line.trimEnd());

function harness(hasUI: boolean) {
  const entries: Array<[string, unknown]> = [];
  const notices: Array<[string, string]> = [];
  const pi = {
    appendEntry: (customType: string, data: unknown) => { entries.push([customType, data]); },
  } as unknown as Pick<ExtensionAPI, "appendEntry">;
  const ctx = {
    hasUI,
    ui: { notify: (message: string, type: string) => { notices.push([type, message]); } },
  } as unknown as ExtensionContext;
  return { pi, ctx, entries, notices };
}

describe("receipts as display-only entries", () => {
  it("writes a receipt into the transcript when there is a UI, with no toast", () => {
    const h = harness(true);
    showReceipt(h.pi, h.ctx, { kind: "applied", level: "info", text: "Smart compact applied" });
    expect(h.entries).toEqual([[RECEIPT_ENTRY, { version: 1, kind: "applied", level: "info", text: "Smart compact applied" }]]);
    expect(h.notices).toEqual([]);
  });

  it("keeps the notice path without a UI, and writes nothing", () => {
    const h = harness(false);
    showReceipt(h.pi, h.ctx, { kind: "applied", level: "info", text: "Smart compact applied" });
    expect(h.entries).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it("draws a receipt quietly, a warning in its colour, and a report as plain text", () => {
    expect(draw({ version: 1, kind: "applied", level: "info", text: "Smart compact applied" }))
      .toEqual([" <dim>Smart compact applied</>"]);
    expect(draw({ version: 1, kind: "summary-fallback", level: "warning", text: "2 summaries in a row fell back" }))
      .toEqual([" <warning>2 summaries in a row fell back</>"]);
    expect(draw({ version: 1, kind: "report", level: "info", text: "# Smart Compact Metrics\nruns 3" }))
      .toEqual([" # Smart Compact Metrics", " runs 3"]);
  });

  it("draws nothing from missing or foreign data", () => {
    expect(draw(undefined)).toBeUndefined();
    expect(draw({ kind: "constructor", level: "error", text: 5 })).toBeUndefined();
  });

  it("registers when the host has the entry renderer API, and stays silent otherwise", () => {
    const registered: Array<[string, unknown]> = [];
    const host = {
      registerEntryRenderer: (customType: string, renderer: unknown) => { registered.push([customType, renderer]); },
    } as unknown as ExtensionAPI;
    registerEntryRenderers(host);
    expect(registered).toEqual([[RECEIPT_ENTRY, receiptRenderer]]);
    expect(() => registerEntryRenderers({} as unknown as ExtensionAPI)).not.toThrow();
  });
});

describe("the applied receipt", () => {
  it("reports estimates, never the measured context", () => {
    const text = appliedReceipt({
      tokensBefore: 1_000, tokensSaved: 400, plannedAfterTokens: 550, estimatedAfterTokens: 600, estimatedYield: 0.4,
      qualityScore: 100,
      generationFallbacks: ["1 synthesis batch fallback"],
      provenance: {
        initialScore: 11, deterministicPatched: [{ kind: "missing-goal", goal: "ship" }],
        llmPatched: false, qualityFloorUsed: true, finalScore: 100,
      },
    } as unknown as SmartCompactDetails).text;
    expect(text).toContain("1,000t → planned ~550t / ~600t applied estimate");
    expect(text).toContain("verified 100/100 coverage (source 11/100, safety fallback)");
    expect(text).toContain("0 remaining gaps");
    expect(text).toContain("fallback: 1 synthesis batch fallback");
    expect(text).not.toContain("actual");
  });
});
