import { describe, expect, it } from "bun:test";
import { readerSignature, revalidatePending } from "../src/app/pending-slot.ts";
import type { PendingCompaction } from "../packages/shared/src/types.ts";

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
  it("refuses application when the saving ratio is below the minimum (0.05 < 0.1)", () => {
    expect(revalidatePending(pending(9_500), ctx(10_000) as never)).toBeNull();
  });

  it("accepts application when the saving ratio clears the minimum (0.20)", () => {
    const out = revalidatePending(pending(8_000), ctx(10_000) as never);
    expect(out).not.toBeNull();
    expect(out?.tokensBefore).toBe(10_000);
  });
});
