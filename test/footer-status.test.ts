import { describe, expect, it } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  FOOTER_STATUS_KEY,
  createFooterStatus,
  footerSegmentText,
  type FooterSegment,
} from "../packages/shared/src/ui/footer-status.ts";

const DUE: FooterSegment = { role: "warning", head: "• 88%", notes: ["compaction due", "trigger off"] };
const FAILED: FooterSegment = { role: "error", head: "• compaction failed", notes: ["verification gate: 3 gaps remain"] };

describe("the footer segment", () => {
  it("reads the head, then each note that fits", () => {
    expect(footerSegmentText(DUE, 80)).toBe("• 88% · compaction due · trigger off");
    expect(footerSegmentText({ role: "success", head: "• 41.3K › 9.1K" }, 80)).toBe("• 41.3K › 9.1K");
    expect(footerSegmentText(DUE, 24)).toBe("• 88% · compaction due");
  });

  it("keeps the dot and the key words when the width runs out", () => {
    expect(footerSegmentText(FAILED, 30)).toBe("• compaction failed · verific…");
    expect(footerSegmentText(FAILED, 22)).toBe("• compaction failed");
    expect(footerSegmentText({ role: "dim", head: "› anchor", notes: ["ship PR C"] }, 6)).toBe("› anc…");
  });
});

function harness(read: (ctx: ExtensionContext) => FooterSegment | undefined, hasUI: boolean | "broken" = true, withTheme = true) {
  const writes: Array<[string, string | undefined]> = [];
  const painted: Array<[string, string]> = [];
  const ctx = {
    hasUI,
    ui: {
      theme: withTheme ? { fg: (color: string, text: string) => { painted.push([color, text]); return `<${color}>${text}</>`; } } : undefined,
      setStatus(key: string, text?: string) {
        writes.push([key, text]);
        if (hasUI === "broken") throw new Error("broken renderer");
      },
    },
  } as unknown as ExtensionContext;
  return { footer: createFooterStatus(read), ctx, writes, painted };
}

describe("the footer status owner", () => {
  it("writes one coloured segment under one key, and clears it under the same key", () => {
    const h = harness(() => DUE);
    h.footer.refresh(h.ctx);
    h.footer.clear(h.ctx);
    expect(h.writes).toEqual([[FOOTER_STATUS_KEY, "<warning>• 88% · compaction due · trigger off</>"], [FOOTER_STATUS_KEY, undefined]]);
    expect(h.painted).toEqual([["warning", "• 88% · compaction due · trigger off"]]);
  });

  it("writes nothing when there is nothing to say or no UI, and plain text on a host without the theme", () => {
    const silent = harness(() => undefined);
    silent.footer.refresh(silent.ctx);
    expect(silent.writes).toEqual([[FOOTER_STATUS_KEY, undefined]]);
    const headless = harness(() => DUE, false);
    headless.footer.refresh(headless.ctx);
    expect(headless.writes).toEqual([]);
    const old = harness(() => DUE, true, false);
    old.footer.refresh(old.ctx);
    expect(old.writes).toEqual([[FOOTER_STATUS_KEY, "• 88% · compaction due · trigger off"]]);
  });

  it("survives a reader that throws and a renderer that is gone", () => {
    const broken = harness(() => { throw new Error("branch is gone"); }, "broken");
    expect(() => broken.footer.refresh(broken.ctx)).not.toThrow();
    const gone = harness(() => DUE, "broken");
    expect(() => gone.footer.refresh(gone.ctx)).not.toThrow();
    expect(() => gone.footer.clear(gone.ctx)).not.toThrow();
  });

  it("uses a key that Pi sorts ahead of other extensions, so the segment is the last to be cut", () => {
    for (const other of ["agm", "compact", "ponytail", "smart-compact"]) {
      expect(FOOTER_STATUS_KEY.localeCompare(other)).toBeLessThan(0);
    }
  });
});
