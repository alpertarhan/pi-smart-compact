import { describe, expect, it } from "bun:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import { TextPanel } from "../../shared/src/ui/text-panel.ts";
import { ScrollState } from "../../shared/src/ui/scroll.ts";
import { showBackupViewer } from "../src/ui/backup-overlays.ts";
import { showMetricsDashboardUI } from "../src/ui/metrics-dashboard-overlay.ts";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const keys = {
  up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~", home: "\x1b[H", end: "\x1b[F",
  enter: "\r", esc: "\x1b",
};

type Component = { render(w: number): string[]; handleInput(d: string): void };

function capture() {
  let component: Component | undefined;
  const ctx = {
    ui: {
      custom: (factory: (...args: unknown[]) => Component) =>
        new Promise((resolve) => {
          component = factory({ requestRender: () => { }, terminal: { rows: 50, columns: 80 } }, theme, getKeybindings(), resolve);
        }),
    },
  } as never;
  return { ctx, component: () => component! };
}

const footer = (lines: string[]) => lines.find((line) => line.includes(" of "))?.trim();

describe("ScrollState", () => {
  it("moves by line and page, jumps to the ends and clamps", () => {
    const scroll = new ScrollState();
    const kb = getKeybindings();
    expect(scroll.window(100, 10)).toEqual([0, 10]);
    expect(scroll.handle(keys.down, kb, 90, 10)).toBe(true);
    expect(scroll.top).toBe(1);
    scroll.handle(keys.pageDown, kb, 90, 10);
    expect(scroll.top).toBe(11);
    scroll.handle(keys.end, kb, 90, 10);
    expect(scroll.top).toBe(90);
    scroll.handle(keys.down, kb, 90, 10);
    expect(scroll.top).toBe(90);
    scroll.handle(keys.pageUp, kb, 90, 10, 8);
    expect(scroll.top).toBe(82);
    scroll.handle(keys.home, kb, 90, 10);
    expect(scroll.top).toBe(0);
    scroll.handle(keys.up, kb, 90, 10);
    expect(scroll.top).toBe(0);
  });

  it("leaves other keys alone", () => {
    expect(new ScrollState().handle("x", getKeybindings(), 5, 5)).toBe(false);
  });

  it("clamps to the content when it shrinks", () => {
    const scroll = new ScrollState();
    scroll.top = 50;
    expect(scroll.window(12, 10)).toEqual([2, 12]);
    expect(scroll.window(3, 10)).toEqual([0, 3]);
  });
});

describe("scroll viewers keep their keys and footer text", () => {
  it("backup viewer: 40-line pages, en dash footer, q/Esc closes", async () => {
    const cap = capture();
    const closed = showBackupViewer(cap.ctx, Array.from({ length: 100 }, (_, i) => "line " + i).join("\n"), "/b/x.json");
    const view = cap.component();
    expect(footer(view.render(80))).toBe("showing 1–40 of 100");
    view.handleInput(keys.pageDown);
    expect(footer(view.render(80))).toBe("showing 41–80 of 100");
    view.handleInput(keys.end);
    expect(footer(view.render(80))).toBe("showing 61–100 of 100");
    view.handleInput(keys.down);
    expect(footer(view.render(80))).toBe("showing 61–100 of 100");
    view.handleInput(keys.home);
    view.handleInput(keys.down);
    expect(footer(view.render(80))).toBe("showing 2–41 of 100");
    view.handleInput("q");
    await closed;
  });

  it("dashboard: hyphen footer, b returns to the menu", async () => {
    const cap = capture();
    const report = Array.from({ length: 200 }, (_, i) => "row " + i).join("\n");
    const done = showMetricsDashboardUI(cap.ctx, { entries: [], report });
    const view = cap.component();
    view.handleInput(keys.enter); // first menu item: overview
    expect(footer(view.render(100))).toMatch(/^showing 1-\d+ of 200$/);
    view.handleInput(keys.end);
    expect(footer(view.render(100))).toMatch(/^showing \d+-200 of 200$/);
    view.handleInput("b");
    expect(view.render(100).join("\n")).toContain("Choose what to inspect");
    view.handleInput(keys.esc);
    expect(await done).toBeUndefined();
  });

  it("text panel: the hint names the Esc action it was given", () => {
    for (const [label, shown] of [[undefined, "back"], ["close", "close"]] as const) {
      const short = new TextPanel(() => ["x"], () => { }, label);
      expect(short.render(80).at(-1)).toBe("  Enter / Esc " + shown);
      const long = new TextPanel(() => Array.from({ length: 60 }, (_, i) => "l" + i), () => { }, label);
      expect(long.render(80).at(-1)).toBe("  ↑↓ / PgUp PgDn scroll · Esc " + shown);
    }
  });

  it("text panel: scrolls without a position footer; Enter closes", () => {
    let closed = false;
    const panel = new TextPanel(() => Array.from({ length: 60 }, (_, i) => "line " + i), () => { closed = true; });
    const first = panel.render(80);
    expect(first[0]).toBe("  line 0");
    expect(first.at(-1)).toContain("scroll");
    panel.handleInput(keys.down);
    expect(panel.render(80)[0]).toBe("  line 1");
    panel.handleInput(keys.end);
    expect(panel.render(80).at(-3)).toBe("  line 59");
    panel.handleInput(keys.enter);
    expect(closed).toBe(true);
  });
});
