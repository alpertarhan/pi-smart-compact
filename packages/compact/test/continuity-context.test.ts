import { describe, expect, it } from "bun:test";
import { getPreviousCompactionContext } from "../src/utils/helpers.ts";
import { TRUNC } from "../../shared/src/constants.ts";

describe("previous compaction continuity context", () => {
  it("takes the last compaction on the branch, whatever the timestamps", () => {
    const skewed = [
      { type: "compaction", timestamp: "2026-08-03T00:00:00Z", summary: "LATER_STAMP_EARLIER_ON_BRANCH" },
      { type: "compaction", timestamp: "2026-08-01T00:00:00Z", summary: "LAST_ON_BRANCH" },
    ];
    const context = getPreviousCompactionContext(skewed);
    expect(context).toContain("LAST_ON_BRANCH");
    expect(context).not.toContain("LATER_STAMP_EARLIER_ON_BRANCH");
  });

  it("ignores malformed details from another extension's compaction entry", () => {
    for (const details of [{ topics: "a, b" }, { topics: { length: 1 } }, "text", null, 5])
      expect(() =>
        getPreviousCompactionContext([{ type: "compaction", timestamp: "2026-08-01T00:00:00Z", summary: "s", details }]),
      ).not.toThrow();
  });

  it("bounds previous narrative while retaining its prefix", () => {
    const context = getPreviousCompactionContext([
      { type: "compaction", timestamp: "2026-08-01T00:00:00Z", summary: "x".repeat(TRUNC.PREVIOUS_SUMMARY * 2), details: { method: "eesv", topics: [] } },
    ]);

    expect(context).toContain("x".repeat(100));
    expect(context.length).toBeLessThan(TRUNC.PREVIOUS_SUMMARY + 300);
  });

  it("returns nothing without a compaction", () => {
    expect(getPreviousCompactionContext([{ type: "message" }])).toBe("");
  });
});
