import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import type { CompactConfig } from "../../shared/src/types.ts";
import { recordIssue, resetIssuesForTests } from "../../shared/src/utils/issues.ts";
import { createFooterParts } from "../src/app/footer-status.ts";

const WINDOW = 100_000;

function harness(tokens: number | null, branch: unknown[], options: { note?: string; held?: string; signal?: string; mode?: CompactConfig["mode"] } = {}) {
  const ctx = {
    hasUI: true,
    model: { provider: "openai", id: "test", contextWindow: WINDOW },
    getContextUsage: () => ({ tokens, contextWindow: tokens === null ? null : WINDOW, percent: tokens === null ? null : tokens / WINDOW * 100 }),
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionContext;
  return createFooterParts({
    config: () => ({ ...DEFAULT_CONFIG, mode: options.mode ?? "balanced", prepareContextPercent: 40 }),
    policy: { footerNote: () => options.note },
    held: () => options.held,
    navigation: () => ({ signal: () => options.signal }),
  })(ctx);
}

describe("the footer parts", () => {
  beforeEach(() => resetIssuesForTests());

  it("gives the pressure with its band, in plain words", () => {
    expect(harness(20_000, []).pressure).toBe("20%");
    expect(harness(62_000, []).pressure).toBe("62% · cleanup available");
    expect(harness(91_000, []).pressure).toBe("91% · compaction due");
  });

  it("prints ? for a pressure it cannot know yet", () => {
    expect(harness(null, []).pressure).toBe("?%");
  });

  it("gives the last run's token change from the compaction entry", () => {
    expect(harness(9_000, [{ type: "compaction", tokensBefore: 41_300, details: { tokensSaved: 32_200 } }]).run).toBe("41.3K to 9.1K");
    expect(harness(9_000, [{ type: "compaction", tokensBefore: 41_300 }]).run).toBe("41.3K compacted");
    expect(harness(9_000, [{ type: "compaction", tokensBefore: 41_300, details: { tokensSaved: "many" } }]).run).toBe("41.3K compacted");
    expect(harness(9_000, [{ type: "message" }]).run).toBeUndefined();
  });

  it("counts the recent issues", () => {
    expect(harness(20_000, []).issues).toBeUndefined();
    recordIssue({ key: "footer.one", message: "one" });
    expect(harness(20_000, []).issues).toBe("1 issue");
    recordIssue({ key: "footer.two", message: "two" });
    expect(harness(20_000, []).issues).toBe("2 issues");
  });

  it("names the mode, and the policy's note before it", () => {
    const plain = harness(20_000, []);
    expect(plain.mode).toBe("balanced");
    expect(plain.note).toBeUndefined();
    const noted = harness(20_000, [], { note: "trigger off" });
    expect(noted.note).toBe("trigger off");
    expect(noted.mode).toBe("balanced");
    expect(harness(20_000, [], { mode: "fast" as const }).mode).toBe("fast");
  });

  it("carries the delivery's state and the navigation's signal as they are", () => {
    const parts = harness(20_000, [], { held: "1 notification queued · compacting", signal: "rewound 14m" });
    expect(parts.state).toBe("1 notification queued · compacting");
    expect(parts.navigation).toBe("rewound 14m");
  });
});
