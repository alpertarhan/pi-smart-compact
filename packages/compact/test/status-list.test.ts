import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { showStatusList } from "../src/ui/status-list.ts";
import type { LoopRow, StatusData, StatusSection } from "../src/app/status-data.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const DOWN = "\x1b[B";
const PAGE_DOWN = "\x1b[6~";

function loopRows(count: number, values: Record<string, string> = {}): LoopRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: "loop-" + index,
    label: "Open issue number " + index + " that needs attention",
    value: values["loop-" + index] ?? "",
    description: "Files: src/file-" + index + ".ts",
    dismissed: false,
  }));
}

function fullData(loops: number, changes: [string, string][] = [], recent = 5): StatusData {
  const values: Record<string, string> = {};
  const section = (title: string, rows: [string, string][]): StatusSection => ({
    title, rows: rows.map(([label, value]) => ({ label, value })),
  });
  return {
    before: [
      section("State", [["Mode", "auto · automatic"], ["Blocked", "no model"], ["Warning", "cache cold"]]),
      section("Agent tool", [["Agent tool", "available"]]),
    ],
    after: [
      section("Recent issues", Array.from({ length: recent }, () => ["", "x".repeat(150)])),
      section("Last runs", Array.from({ length: recent }, (_, index) => ["19:0" + index, "done · 10 → 5 tokens · 1s"])),
      section("Storage", [["Backups", "3 files"], ["Cache", "pruned"], ["Session files", "4 scanned"]]),
    ],
    storageText: "",
    loops: {
      rows: () => loopRows(loops, values),
      change(id, change) {
        changes.push([id, change]);
        values[id] = change === "pin" ? "pinned" : change === "dismiss" ? "dismissed" : "high";
        return true;
      },
    },
  };
}

function open(data: StatusData) {
  let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
  const ctx = {
    ui: {
      notify: () => {},
      custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
        component = factory({ requestRender: () => {}, terminal: { rows: 24, columns: 80 } }, theme, getKeybindings(), resolve);
      }),
    },
  } as never;
  let reports = 0;
  let closed = false;
  const promise = showStatusList(ctx, data, () => { reports++; }).then(() => { closed = true; });
  const screen = () => {
    expect(component).toBeDefined();
    return component!;
  };
  const text = () => screen().render(80).join("\n");
  return { screen, text, promise, reports: () => reports, closed: () => closed };
}

describe("status list", () => {
  beforeAll(() => initTheme("dark", false));

  it("fits 20 lines at the real maximum and ends with the list hint", () => {
    const lines = open(fullData(8)).screen().render(80);
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines.at(-1)).toContain("Esc close");
  });

  it("scrolls to the rows below the first page", () => {
    const view = open(fullData(8));
    expect(view.text()).not.toContain("Storage · Backups");
    for (let i = 0; i < 6; i++) view.screen().handleInput(PAGE_DOWN);
    expect(view.text()).toContain("Storage · Backups");
    expect(view.text()).toMatch(/\((\d+)\/\1\)/);
  });

  it("keeps the page keys away from the transcript viewport", () => {
    const component = open(fullData(2)).screen() as unknown as { capturesViewportInput?: boolean };
    expect(component.capturesViewportInput).toBe(true);
  });

  it("p, d and r act on the selected open issue; m reports, Esc does not", async () => {
    const changes: [string, string][] = [];
    const view = open(fullData(2, changes));
    expect(view.text()).toContain("Smart compact status");
    expect(view.text()).toContain("p pin · d dismiss · r priority · m metrics report");
    view.screen().handleInput("p");
    expect(changes).toEqual([]);
    for (let i = 0; i < 4; i++) view.screen().handleInput(DOWN);
    view.screen().handleInput("p");
    expect(changes).toEqual([["loop-0", "pin"]]);
    expect(view.text()).toContain("pinned");
    view.screen().handleInput("d");
    view.screen().handleInput("r");
    expect(changes.slice(1)).toEqual([["loop-0", "dismiss"], ["loop-0", "priority"]]);

    view.screen().handleInput("m");
    await view.promise;
    expect(view.reports()).toBe(1);

    const plain = open(fullData(2));
    plain.screen().handleInput("\x1b");
    await plain.promise;
    expect(plain.reports()).toBe(0);
  });

  it("labels rows as the brief describes", () => {
    const first = open(fullData(1, [], 1));
    const text = first.text();
    for (const label of ["State · Mode", "Blocked", "Agent tool", "Open issue · Open issue number 0"]) {
      expect(text).toContain(label);
    }
    const empty = open({ ...fullData(0, [], 0), before: [{ title: "State", rows: [{ label: "Mode", value: "auto" }] }] });
    const lines = empty.screen().render(80).join("\n");
    expect(lines).toContain("Open issues");
    expect(lines).toContain("Recent issues");
    expect(lines).not.toContain("Open issue ·");
    const one = open(fullData(0, [], 1)).text();
    expect(one).toContain("Recent issue ");
  });
});
