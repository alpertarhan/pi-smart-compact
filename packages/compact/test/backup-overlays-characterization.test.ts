import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import {
  showBackupViewer,
  showUndoList,
} from "../src/ui/backup-overlays.ts";
import type { BackupEntry } from "../src/utils/backups.ts";

// Characterization of the undo overlays: the list shows one row per backup,
// Enter restores and v views; the viewer shows the content and closes on Esc
// (which its caller treats as "done looking").
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

type Component = { render(w: number): string[]; handleInput(d: string): void };

function capture(terminal = { rows: 24, columns: 80 }): { ctx: never; component: () => Component | undefined } {
  let component: Component | undefined;
  const ctx: never = {
    ui: {
      custom: (factory: (tui: never, theme: never, keybindings: never, done: (v: unknown) => void) => Component) => {
        let resolve: (v: unknown) => void = () => {};
        const done = new Promise<unknown>((res) => { resolve = res; });
        component = factory(
          { requestRender: () => {}, terminal } as never,
          theme as never,
          getKeybindings() as never,
          resolve,
        );
        (component as unknown as Record<string, unknown>).__done = done;
        return done;
      },
    },
  } as never;
  return { ctx, component: () => component };
}

const backups: BackupEntry[] = [
  { path: "/b/one.json", date: "2026-01-01", sizeBytes: 2_048, sessionId: "sess-one" },
  { path: "/b/two.json", date: "2026-01-02", sizeBytes: 8_192, sessionId: "sess-two" },
];

describe("backup overlays characterization", () => {
  beforeAll(() => initTheme("dark", false));

  it("preserves the highlighted backup and the exit hint on resize", async () => {
    const terminal = { rows: 38, columns: 80 };
    const h = capture(terminal);
    const all = Array.from({ length: 20 }, (_, index) => ({ ...backups[0]!, path: "/b/" + index }));
    const choice = showUndoList(h.ctx, all);
    const screen = h.component()!;
    screen.render(80);
    for (let index = 0; index < 12; index++) screen.handleInput(DOWN);
    terminal.rows = 16;
    const lines = screen.render(60);
    expect(lines.length).toBeLessThanOrEqual(13);
    expect(lines.join("\n")).toContain("Esc close");
    screen.handleInput("v");
    expect(await choice).toEqual({ path: "/b/12", action: "view" });
  });

  it("reflows the viewer when the terminal shrinks", () => {
    const terminal = { rows: 38, columns: 80 };
    const h = capture(terminal);
    void showBackupViewer(h.ctx, "text\n".repeat(100), "/b/example");
    h.component()!.render(80);
    terminal.rows = 16;
    const lines = h.component()!.render(60);
    expect(lines.length).toBeLessThanOrEqual(13);
    expect(lines.at(-1)).toContain("esc");
  });

  it("undo list shows the date, size and session id, and Enter restores the selected backup", async () => {
    const cap = capture();
    const done = showUndoList(cap.ctx as never, backups);
    const component = cap.component()!;
    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("2KB");
    expect(rendered).toContain("sess-one");
    expect(rendered).toContain("Enter restore · v view · Esc close");
    expect(rendered).toMatch(/^ {2}Smart compact undo/m);
    expect((component as { capturesViewportInput?: boolean }).capturesViewportInput).toBe(true);
    component.handleInput(DOWN);
    component.handleInput(ENTER);
    expect(await done).toEqual({ path: "/b/two.json", action: "restore" });
  });

  it("undo list views the selected backup on v and closes on Esc", async () => {
    const view = capture();
    const viewed = showUndoList(view.ctx as never, backups);
    view.component()!.handleInput("v");
    expect(await viewed).toEqual({ path: "/b/one.json", action: "view" });

    const close = capture();
    const closed = showUndoList(close.ctx as never, backups);
    close.component()!.handleInput(ESC);
    expect(await closed).toBeNull();
  });

  it("undo list keeps the size unit in the first column at 80 columns", () => {
    const cap = capture();
    void showUndoList(cap.ctx as never, [{ ...backups[0], date: "2026-12-10T19:04:28", sizeBytes: 138_240 }]);
    const rendered = cap.component()!.render(80).join("\n");
    expect(rendered).toContain("135KB");
    expect(rendered).not.toMatch(/2026|:28/);
  });

  it("viewer fits a 24-row terminal and is titled as a view", () => {
    const cap = capture();
    void showBackupViewer(cap.ctx as never, Array.from({ length: 100 }, (_, i) => "line " + i).join("\n"), "/b/one.json");
    const lines = cap.component()!.render(80);
    expect(lines.length).toBeLessThanOrEqual(22);
    expect(lines[0]).toContain("Backup content");
    expect(lines.at(-1)).toContain("esc");
  });

  it("viewer shows the backup content and closes on Esc", async () => {
    const cap = capture();
    const done = showBackupViewer(cap.ctx as never, "first\nsecond", "/b/one.json");
    const component = cap.component()!;
    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("first");
    expect(rendered).toContain("second");
    component.handleInput(ESC);
    await done;
  });
});
