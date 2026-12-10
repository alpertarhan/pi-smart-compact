import { describe, expect, it } from "bun:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import {
  showBackupViewer,
  showRestoreAction,
  showRestorePicker,
  showUndoList,
} from "../src/ui/backup-overlays.ts";
import type { BackupEntry } from "../src/utils/backups.ts";

// Characterization of the restore overlays (Tier B U8 area): the picker
// shows one row per backup and returns the chosen path on Enter; the action
// menu returns view/restore on Enter; the viewer shows the content and
// closes on Esc (which its caller treats as "done looking").
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

type Component = { render(w: number): string[]; handleInput(d: string): void };

function capture(): { ctx: never; component: () => Component | undefined } {
  let component: Component | undefined;
  const ctx: never = {
    ui: {
      custom: (factory: (tui: never, theme: never, keybindings: never, done: (v: unknown) => void) => Component) => {
        let resolve: (v: unknown) => void = () => {};
        const done = new Promise<unknown>((res) => { resolve = res; });
        component = factory(
          { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as never,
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
  it("picker lists each backup and Enter returns its path", async () => {
    const cap = capture();
    const done = showRestorePicker(cap.ctx as never, backups);
    const component = cap.component()!;
    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("sess-one");
    component.handleInput(DOWN);
    component.handleInput(ENTER);
    expect(await done).toBe("/b/two.json");
  });

  it("action menu asks view vs restore and Enter picks the first row", async () => {
    const cap = capture();
    const done = showRestoreAction(cap.ctx as never, "/b/one.json");
    const component = cap.component()!;
    expect(component.render(80).join("\n")).toContain("Restore into a new session");
    component.handleInput(ENTER);
    expect(await done).toBe("view");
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
