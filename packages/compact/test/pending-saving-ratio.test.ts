import { describe, expect, it } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fingerprintContext, readerSignature, revalidatePending } from "../src/app/pending-slot.ts";
import { createUsagePricing } from "../src/app/context-usage.ts";
import { contextMessageEntries } from "../src/infra/ai-messages.ts";
import { emptyBlock } from "../src/engine/block.ts";
import { renderHandoff, withoutResearchNotice } from "../src/engine/render.ts";
import { TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import type { PendingCompaction } from "../../shared/src/types.ts";

// Spot 4 characterization: revalidatePending refuses a staged compaction
// whose saving ratio falls below MIN_COMPACTION_SAVING_RATIO (0.1) and
// accepts one at or above it.
const model = {
  provider: "test", id: "m", api: "test-api", baseUrl: "",
  maxTokens: 4_096, contextWindow: 200_000, input: ["text"],
};

function ctx(tokens: number): never {
  return {
    model,
    getContextUsage: () => ({ tokens }),
    sessionManager: {
      getSessionId: () => "sess-1",
      getBranch: () => [{ id: "e1" }],
    },
  } as never;
}

function pending(estimatedAfter: number): PendingCompaction {
  const c = ctx(10_000);
  return {
    runId: "r1",
    summary: "## Done",
    firstKeptEntryId: "e1",
    originBranchHeadId: "e1",
    tokensBefore: 10_000,
    details: { estimatedAfterTokens: estimatedAfter, targetAfterTokens: 20_000 } as PendingCompaction["details"],
    sessionId: "sess-1",
    readerSignature: readerSignature(c as never),
  } as PendingCompaction;
}

describe("pending saving ratio gate", () => {
  it("reprices a stale notice before all apply gates without charging the retained tail twice", () => {
    const reader = { ...model, provider: "openai", api: "openai-completions" };
    const context = {
      model: reader, getContextUsage: () => ({ tokens: 10_000 }),
      sessionManager: { getSessionId: () => "sess-1", getBranch: () => [
        { id: "e1", type: "message", parentId: null, message: { role: "user", content: "New scope", timestamp: 1 } },
      ] },
    } as unknown as ExtensionContext;
    const usagePricing = createUsagePricing(reader, new TokenCalibrationStore());
    const price = usagePricing.estimate.text;
    const header = renderHandoff(emptyBlock(), {
      budgetTokens: 3000, pinned: new Set(), knownPaths: new Set(), knownCommands: new Set(), anchors: [], backup: null,
      files: { modified: [], read: [], deleted: [] }, done: [], inFlight: [], next: [], unreduced: null,
      interruptedResearch: { topic: "", refs: [] },
    }, price).summary;
    // Removing the line crosses the reader's 5% JSON-density threshold.
    const summary = "[".repeat(104) + "X".repeat(2000 - 104 - withoutResearchNotice(header).length) + header;
    const old = price(summary), next = price(withoutResearchNotice(summary));
    const delta = next - old;
    expect(delta).toBeGreaterThan(1);
    const staged = pending(8_000);
    Object.assign(staged, { summary, usagePricing, readerSignature: readerSignature(context), researchStillActive: () => false,
      contextSnapshot: fingerprintContext(contextMessageEntries(context.sessionManager.getBranch())),
      metricsSnapshot: { summaryTokens: old, retainedTailTokens: 500 },
    });
    Object.assign(staged.details, { summaryTokens: old, retainedTailTokens: 500 });
    const apply = (over: Partial<PendingCompaction> = {}, reserve = 0) => revalidatePending({ ...staged, ...over }, context, reserve);
    expect(apply({}, reader.contextWindow - 8_000 - delta)).toBeNull();
    expect(apply({ details: { ...staged.details, summaryBudgetTokens: old } })).toBeNull();
    expect(apply({ details: { ...staged.details, summaryBudgetTokens: next } })).not.toBeNull();
    expect(apply({ details: { ...staged.details, targetAfterTokens: 7_620 } })).toBeNull();
    expect(apply({ details: { ...staged.details, estimatedAfterTokens: 9_000 } })).toBeNull();
    expect(apply({ usagePricing: undefined })).toBeNull();
    const applied = apply({}, reader.contextWindow - 8_000 - delta - 1)!;
    expect(applied.summary).toBe(withoutResearchNotice(summary));
    const expected = { summaryTokens: next, estimatedAfterTokens: 8_000 + delta, retainedTailTokens: 500,
      tokensSaved: 2_000 - delta, estimatedSavedTokens: 2_000 - delta, estimatedYield: (2_000 - delta) / 10_000 };
    expect(applied.details).toMatchObject(expected);
    expect(applied.metricsSnapshot).toMatchObject(expected);
    expect(revalidatePending(applied, context)).toEqual(applied);
    expect(apply({ summary: header, details: { ...staged.details, summaryTokens: price(header) } })?.details)
      .toMatchObject({ estimatedAfterTokens: 8_000, summaryTokens: price(header) });
  });

  it("refuses application when the saving ratio is below the minimum (0.05 < 0.1)", () => {
    expect(revalidatePending(pending(9_500), ctx(10_000) as never)).toBeNull();
  });

  it("accepts application when the saving ratio clears the minimum (0.20)", () => {
    const out = revalidatePending(pending(8_000), ctx(10_000) as never);
    expect(out).not.toBeNull();
    expect(out?.tokensBefore).toBe(10_000);
  });
});
