import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { createServices } from "../packages/compact/src/infra/services.ts";
import { showBackupViewer } from "../packages/compact/src/ui/backup-overlays.ts";
import { createNavigationPanel } from "../packages/session/src/ui/navigation-overlay.ts";
import { showResultScreen } from "../packages/compact/src/ui/overlays.ts";
import type { SmartCompactDetails, StructuredExtraction } from "../packages/shared/src/types.ts";

beforeAll(() => initTheme("dark", false));
const ENTER = "\r";
const DOWN = "\x1b[B";
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function navigationPanel(summary: string, name = "anchor-0") {
  const anchors = [{ id: "entry-0", data: { name, targetId: "target-0", summary }, onBranch: true, timestamp: "2026-09-27T10:00:00.000Z" }];
  const actions = {
    availability: () => ({ enabled: true, recall: true, pivot: true }),
    list: () => ({ anchors, total: 1, nextOffset: null }),
    recall: () => Promise.withResolvers<never>().promise,
    create: async () => ({ ok: true, message: "saved" }),
    pivot: async () => ({ ok: true, message: "Returned." }),
    guide: async () => "guide text",
  } as never;
  return createNavigationPanel(actions, {
    close: () => { },
    requestRender: () => { },
    notify: () => { },
    theme,
    tui: { terminal: { rows: 40, columns: 80 }, requestRender: () => { } } as unknown as TUI,
    keybindings: getKeybindings() as KeybindingsManager,
  });
}

describe("terminal escape handling for session text", () => {
  it("navigation anchor detail does not emit the raw escape sequence", () => {
    const panel: any = navigationPanel("before ESC\x1b[2J\x1b[1;9H AFTER");
    panel.handleInput(ENTER);
    panel.handleInput(DOWN);
    panel.handleInput(ENTER);
    const out = panel.render(100).join("\n");
    expect(out).toContain("before ESC");
    expect(out).not.toContain("\x1b[2J");
  });

  it("navigation anchor list does not emit an escape sequence from a name", () => {
    const panel: any = navigationPanel("summary", "evil\x1b]0;pwned\x07name");
    panel.handleInput(ENTER);
    expect(panel.render(100).join("\n")).not.toContain("\x1b]0;pwned");
  });

  it("backup viewer does not emit the raw escape sequence", () => {
    const content = "line one\nmalicious\x1b]0;pwned\x07line\nline three";
    let component: any = null;
    const ctx: any = {
      ui: {
        custom: (factory: any) => {
          component = factory({ requestRender: () => { } }, theme, getKeybindings(), () => { });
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
    const extraction: StructuredExtraction = {
      modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [], constraints: [], topics: [],
      timeline: [], mainGoal: "auth", lastUserMessages: [], lastErrors: [], messageCount: 10,
    };
    let component: any = null;
    const ctx: any = {
      ui: {
        custom: (factory: any) => {
          component = factory({ requestRender: () => { } }, theme, { matches: () => false }, () => { });
          return Promise.resolve("closed");
        },
      },
    };
    void showResultScreen(ctx, details, extraction, createServices(), { summary: "ok\x1b[2J hidden" });
    const out = component.render(100).join("\n");
    expect(out).toContain("hidden");
    expect(out).not.toContain("\x1b[2J");
  });
});
