import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "bun:test";
import {
  FOOTER_STATUS_KEY,
  createFooterStatus,
  footerStatusLine,
  type FooterStatusParts,
} from "../packages/shared/src/ui/footer-status.ts";

const LINE: FooterStatusParts = {
  pressure: "62%",
  run: "41.3K to 9.1K",
  issues: "3 issues",
  mode: "balanced",
  navigation: "anchor: ship PR C",
};
const FULL = "compact 62% · 41.3K to 9.1K · 3 issues · balanced · › anchor: ship PR C";

describe("the one footer line", () => {
  it("reads pressure, the last run, issues, the mode, then the navigation signal", () => {
    expect(FULL.length).toBeLessThanOrEqual(80);
    expect(footerStatusLine(LINE, 80)).toBe(FULL);
    expect(footerStatusLine(LINE, 120)).toBe(FULL);
  });

  it("shows a run's state in place of the pressure", () => {
    const line = footerStatusLine({ ...LINE, state: "2 notifications queued · compacting" }, 120);
    expect(line).toBe(
      "compact 2 notifications queued · compacting · 41.3K to 9.1K · 3 issues · balanced · › anchor: ship PR C",
    );
  });

  it("reads the policy's note after the pressure and keeps it when the mode goes", () => {
    const noted = { ...LINE, note: "trigger off" };
    expect(footerStatusLine(noted, 86)).toBe("compact 62% · trigger off · 41.3K to 9.1K · 3 issues · balanced · › anchor: ship PR C");
    expect(footerStatusLine(noted, 75)).toBe("compact 62% · trigger off · 41.3K to 9.1K · 3 issues · › anchor: ship PR C");
    expect(footerStatusLine(noted, 60)).toBe("compact 62% · trigger off · 41.3K to 9.1K · 3 issues · › an…");
  });

  it("leaves out the parts it does not have, and is empty without a pressure or a state", () => {
    expect(footerStatusLine({ pressure: "42% · cleanup available" }, 80)).toBe("compact 42% · cleanup available");
    expect(footerStatusLine({ mode: "balanced", navigation: "anchor: ship PR C" }, 80)).toBeUndefined();
  });

  it("drops the mode at 60 columns, then cuts the navigation signal; pressure and the token change stay", () => {
    expect(footerStatusLine(LINE, 60)).toBe("compact 62% · 41.3K to 9.1K · 3 issues · › anchor: ship PR C");
    const cut = footerStatusLine(LINE, 50);
    expect(cut).toBe("compact 62% · 41.3K to 9.1K · 3 issues · › anchor…");
    expect(cut?.length).toBe(50);
    expect(footerStatusLine(LINE, 30)).toBe("compact 62% · 41.3K to 9.1K · 3 issues");
  });
});

function harness(read: (ctx: ExtensionContext) => FooterStatusParts, hasUI: boolean | "broken" = true) {
  const writes: Array<[string, string | undefined]> = [];
  const ctx = {
    hasUI,
    ui: {
      setStatus(key: string, text?: string) {
        writes.push([key, text]);
        if (hasUI === "broken") throw new Error("broken renderer");
      },
    },
  } as unknown as ExtensionContext;
  return { footer: createFooterStatus(read), ctx, writes };
}

describe("the footer status owner", () => {
  it("writes the line under one key, and clears it under the same key", () => {
    const h = harness(() => LINE);
    h.footer.refresh(h.ctx);
    h.footer.clear(h.ctx);
    expect(h.writes).toEqual([[FOOTER_STATUS_KEY, FULL], [FOOTER_STATUS_KEY, undefined]]);
    expect(FOOTER_STATUS_KEY).toBe("smart-compact");
  });

  it("writes nothing without a UI", () => {
    const h = harness(() => LINE, false);
    h.footer.refresh(h.ctx);
    h.footer.clear(h.ctx);
    expect(h.writes).toEqual([]);
  });

  it("survives a reader that throws and a renderer that is gone", () => {
    const broken = harness(() => { throw new Error("branch is gone"); }, "broken");
    expect(() => broken.footer.refresh(broken.ctx)).not.toThrow();
    const gone = harness(() => LINE, "broken");
    expect(() => gone.footer.refresh(gone.ctx)).not.toThrow();
    expect(() => gone.footer.clear(gone.ctx)).not.toThrow();
  });
});
