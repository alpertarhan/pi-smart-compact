import { beforeAll, describe, expect, it } from "bun:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { fakeCustom } from "./fixtures.ts";
import { showStatusList } from "../src/ui/status-list.ts";
import type { LoopRow, StatusData, StatusSection } from "../src/app/status-data.ts";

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
    ],
    storage: async () => ({ rows: [], text: "Inventory details" }),
    metrics: async () => "Metrics details",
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
  const fake = fakeCustom<{ render(width: number): string[]; handleInput(data: string): void }>();
  const ctx = { ui: { notify: () => {}, custom: fake.custom } } as never;
  let closed = false;
  const promise = showStatusList(ctx, data).then(() => { closed = true; });
  const screen = () => {
    expect(fake.component).toBeDefined();
    return fake.component!;
  };
  const text = () => stripTerminalSequences(screen().render(80).join("\n"));
  return { screen, text, promise, closed: () => closed };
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
    expect(view.text()).not.toContain("Scan session files");
    for (let i = 0; i < 6; i++) view.screen().handleInput(PAGE_DOWN);
    expect(view.text()).toContain("Scan session files");
    expect(view.text()).toMatch(/\((\d+)\/\1\)/);
  });

  it("keeps the page keys away from the transcript viewport", () => {
    const component = open(fullData(2)).screen() as unknown as { capturesViewportInput?: boolean };
    expect(component.capturesViewportInput).toBe(true);
  });

  it("shows p, d and r only on the open issues screen and preserves selection", async () => {
    const changes: [string, string][] = [];
    const view = open(fullData(2, changes));
    expect(view.text()).toContain("Smart compact status");
    expect(view.text()).not.toContain("p pin");
    expect(view.text()).toContain("m metrics");
    view.screen().handleInput("p");
    expect(changes).toEqual([]);
    for (let i = 0; i < 4; i++) view.screen().handleInput(DOWN);
    view.screen().handleInput("\r");
    expect(view.text()).toContain("p pin · d dismiss · r priority");
    view.screen().handleInput("p");
    expect(changes).toEqual([["loop-0", "pin"]]);
    expect(view.text()).toContain("pinned");
    view.screen().handleInput("d");
    view.screen().handleInput("r");
    expect(changes.slice(1)).toEqual([["loop-0", "dismiss"], ["loop-0", "priority"]]);

    view.screen().handleInput("\x1b");
    expect(view.text()).toContain("→ Open issues");
    view.screen().handleInput("\x1b");
    await view.promise;
    expect(view.closed()).toBe(true);
  });

  it("opens a scrollable report without closing Status or writing to the transcript", async () => {
    const view = open(fullData(0));
    for (const [key, label] of [["m", "Metrics details"], ["s", "Inventory details"]] as const) {
      view.screen().handleInput(key);
      await Promise.resolve();
      await Promise.resolve();
      expect(view.text()).toContain(label);
      expect(view.closed()).toBe(false);
      view.screen().handleInput("\x1b");
      expect(view.text()).toContain("Smart compact status");
    }
  });

  it("cancels an active inventory and ignores a late result", async () => {
    let signal: AbortSignal | undefined;
    const view = open({ ...fullData(0), storage: async (current) => {
      signal = current;
      return { rows: [], text: "Stale results" };
    } });
    view.screen().handleInput("s");
    expect(view.text()).toContain("Scanning");
    view.screen().handleInput("\x1b");
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(view.text()).toContain("Smart compact status");
    expect(view.text()).not.toContain("Stale results");
  });

  it("labels rows as the brief describes", () => {
    const first = open(fullData(1, [], 1));
    const text = first.text();
    for (const label of ["State · Mode", "Blocked", "Agent tool", "Open issues"]) {
      expect(text).toContain(label);
    }
    first.screen().handleInput("i");
    expect(first.text()).toContain("Open issue number 0");
    const empty = open({ ...fullData(0, [], 0), before: [{ title: "State", rows: [{ label: "Mode", value: "auto" }] }] });
    const lines = empty.screen().render(80).join("\n");
    expect(lines).toContain("Open issues");
    expect(lines).toContain("Recent issues");
    expect(lines).not.toContain("Open issue ·");
    const one = open(fullData(0, [], 1)).text();
    expect(one).toContain("Recent issue ");
  });
});
