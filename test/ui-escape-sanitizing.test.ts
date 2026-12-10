import { beforeAll, describe, expect, it } from "bun:test";
import { type ExtensionContext, initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { showBackupViewer } from "../packages/compact/src/ui/backup-overlays.ts";
import { showAnchorList } from "../packages/session/src/ui/anchor-list.ts";
import { showResultScreen } from "../packages/compact/src/ui/overlays.ts";
import type { SmartCompactDetails } from "../packages/shared/src/types.ts";

beforeAll(() => initTheme("dark", false));
const ENTER = "\r";
const DOWN = "\x1b[B";
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function anchorsList(summary: string, name = "anchor-0") {
  const anchors = [{ id: "entry-0", data: { name, targetId: "target-0", summary }, onBranch: true, timestamp: "2026-09-27T10:00:00.000Z" }];
  const actions = {
    availability: () => ({ enabled: true, recall: true, pivot: true }),
    list: () => ({ anchors, total: 1, nextOffset: null }),
    recall: () => Promise.withResolvers<never>().promise,
    create: async () => ({ ok: true, message: "saved" }),
    pivot: async () => ({ ok: true, message: "Returned." }),
    guide: async () => "guide text",
  } as never;
  let component: any = null;
  const ctx: any = {
    ui: {
      // The list stays open: these tests only read what it draws.
      custom: (factory: any) => new Promise<never>(() => {
        component = factory({ requestRender: () => { }, terminal: { rows: 40, columns: 80 } }, theme, getKeybindings(), () => { });
      }),
    },
  };
  void showAnchorList(ctx, actions);
  return component;
}

describe("terminal escape handling for session text", () => {
  it("anchors list does not emit the raw escape sequence from a summary, in the row or the viewer", () => {
    const list: any = anchorsList("before ESC\x1b[2J\x1b[1;9H AFTER");
    const row = list.render(100).join("\n");
    expect(row).toContain("before ESC");
    expect(row).not.toContain("\x1b[2J");
    list.handleInput("v");
    expect(list.render(100).join("\n")).not.toContain("\x1b[2J");
  });

  it("anchors list does not emit an escape sequence from a name", () => {
    const list: any = anchorsList("summary", "evil\x1b]0;pwned\x07name");
    expect(list.render(100).join("\n")).not.toContain("\x1b]0;pwned");
  });

  it("backup viewer does not emit the raw escape sequence", () => {
    const content = "line one\nmalicious\x1b]0;pwned\x07line\nline three";
    let component: any = null;
    const ctx: any = {
      ui: {
        custom: (factory: any) => {
          component = factory({ requestRender: () => { }, terminal: { rows: 40, columns: 80 } }, theme, getKeybindings(), () => { });
          return Promise.resolve(undefined);
        },
      },
    };
    void showBackupViewer(ctx, content, "/backup/test");
    expect(component.render(100).join("\n")).not.toContain("\x1b]0;pwned");
  });

  it("review screen does not emit the raw escape sequence from the summary or a gap", () => {
    const details: SmartCompactDetails = {
      method: "eesv", chunkCount: 1, topics: [], readFiles: [], modifiedFiles: [],
      totalMessages: 10, totalTokensSummarized: 1000, llmCalls: 2, profile: "balanced", backupPath: null,
      tokensSaved: 500, verified: false, gaps: ["gap\x1b[2Jtext"], explorationRounds: 1, explorationBoundaries: 1,
      model: "openai/test", qualityScore: 60, tokensBefore: 1500,
      provenance: { initialScore: 95, deterministicPatched: [], llmPatched: false, finalScore: 100, remainingGaps: [] },
    };
    let component: { render(width: number): string[] } | undefined;
    const ctx = {
      ui: {
        custom: async (factory: (...args: unknown[]) => { render(width: number): string[] }) => {
          component = factory({ requestRender: () => {} }, theme, { matches: () => false }, () => {});
          return "closed" as const;
        },
      },
    } as unknown as ExtensionContext;
    void showResultScreen(ctx, details, { summary: "ok\x1b[2J hidden" });
    const out = component!.render(100).join("\n");
    expect(out).toContain("hidden");
    expect(out).not.toContain("\x1b[2J");
  });
});
