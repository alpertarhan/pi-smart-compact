import { describe, expect, it } from "bun:test";
import { getPreviousCompactionContext } from "../src/utils/helpers.ts";
import { TRUNC } from "../../shared/src/constants.ts";

describe("previous compaction continuity context", () => {
  it("uses the newest compaction by timestamp even when active entries are reordered", () => {
    const context = getPreviousCompactionContext([
      { type: "compaction", timestamp: "2026-08-02T00:00:00Z", summary: "new summary", details: { method: "eesv", topics: ["new"] } },
      { type: "compaction", timestamp: "2026-08-01T00:00:00Z", summary: "old summary", details: { method: "eesv", topics: ["old"] } },
    ]);

    expect(context).toContain("new summary");
    expect(context).not.toContain("old summary");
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
});

it("takes the last compaction on the branch when asked for branch order, whatever the timestamps", () => {
  const skewed = [
    { type: "compaction", timestamp: "2026-08-03T00:00:00Z", summary: "LATER_STAMP_EARLIER_ON_BRANCH" },
    { type: "compaction", timestamp: "2026-08-01T00:00:00Z", summary: "LAST_ON_BRANCH" },
  ];
  expect(getPreviousCompactionContext(skewed)).toContain("LATER_STAMP_EARLIER_ON_BRANCH");
  expect(getPreviousCompactionContext(skewed, "branch")).toContain("LAST_ON_BRANCH");
});
