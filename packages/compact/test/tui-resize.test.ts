import { beforeAll, expect, it } from "bun:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../shared/src/ui/settings-list.ts";

beforeAll(() => initTheme("dark", false));

it("resizes a live list and its submenu without losing selection or clipping shortcuts", () => {
 const items = Array.from({ length: 32 }, (_, i) => ({
  id: String(i), label: "Setting " + i, currentValue: "on", description: "A very long help text. ".repeat(30),
 }));
 const child = new SmartSettingsList(items, 20, () => {}, () => {});
 const parent = new SmartSettingsList([{ id: "group", label: "Group", currentValue: "", submenu: () => child }], 7, () => {}, () => {});
 parent.handleInput("\r");
 child.selectItem("21");
 child.hint = (id) => "Selected " + id + " · Esc back";
 for (const [rows, height] of [[20, 30], [6, 10], [8, 17], [20, 30]] as const) {
  parent.setMaxVisible(rows, height);
  const lines = parent.render(60);
  const text = stripTerminalSequences(lines.join("\n"));
  expect(lines.length).toBeLessThanOrEqual(height);
  expect(lines.every(line => visibleWidth(line) <= 60)).toBe(true);
  expect(text.match(/Setting \d+/g)).toHaveLength(rows);
  expect(text).toContain("→ Setting 21");
  expect(text).toEndWith("Selected 21 · Esc back");
 }
});
