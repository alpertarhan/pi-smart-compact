import { beforeAll, describe, expect, it } from "bun:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { showStatusList } from "../src/ui/status-list.ts";
import type { StatusData } from "../src/app/status-data.ts";
import type { OpenLoop } from "../../shared/src/types.ts";

const loop: OpenLoop = {
  id: "loop-1", type: "follow-up", priority: "normal", status: "open",
  summary: "Finish authentication tests", files: ["src/auth.ts"],
};

describe("status list keys", () => {
  beforeAll(() => initTheme("dark", false));
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  function open() {
    let value = "";
    const changes: [string, string][] = [];
    const data: StatusData = {
      before: [{ title: "State", rows: [{ label: "Mode", value: "auto · trigger off" }] }],
      after: [],
      storage: async () => ({ rows: [], text: "inventory" }),
      metrics: async () => { reports++; return "report"; },
      loops: {
        rows: () => [{ id: "loop-1", label: loop.summary, value, description: "Files: src/auth.ts", dismissed: value === "dismissed" }],
        change(id, change) {
          changes.push([id, change]);
          value = change === "pin" ? "pinned" : change === "dismiss" ? "dismissed" : "high";
          return true;
        },
      },
    };
    let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
    let close: () => void = () => {};
    const ctx = {
      ui: {
        notify: () => {},
        custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
          close = resolve;
          component = factory({ requestRender: () => {}, terminal: { rows: 24, columns: 80 } }, theme, getKeybindings(), resolve);
        }),
      },
    } as never;
    let reports = 0;
    const closed = showStatusList(ctx, data);
    return { component: () => component!, changes, closed, reports: () => reports, close: () => close() };
  }

  it("p, d and r persist at once and update the row in place", () => {
    const screen = open();
    expect(screen.component().render(80).join("\n")).toContain("Smart compact status");
    screen.component().handleInput("i");
    screen.component().handleInput("p");
    expect(screen.component().render(80).join("\n")).toContain("pinned");
    screen.component().handleInput("r");
    screen.component().handleInput("d");
    expect(screen.changes).toEqual([["loop-1", "pin"], ["loop-1", "priority"], ["loop-1", "dismiss"]]);
    expect(screen.component().render(80).join("\n")).toContain("dismissed");
    expect(screen.component().render(80).join("\n")).toContain("d reopen");
  });

  it("m loads metrics on demand; Esc closes without loading a report", async () => {
    const withReport = open();
    withReport.component().handleInput("m");
    await Promise.resolve();
    withReport.component().handleInput("\x1b");
    withReport.component().handleInput("\x1b");
    await withReport.closed;
    expect(withReport.reports()).toBe(1);

    const plain = open();
    plain.component().handleInput("\x1b");
    await plain.closed;
    expect(plain.reports()).toBe(0);
  });
});
