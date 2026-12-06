import { beforeAll, describe, expect, it } from "bun:test";
import { getSettingsListTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, SettingsList } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../packages/shared/src/ui/settings-list.ts";

beforeAll(() => initTheme("dark", false));

const FIX = "Fix packages/shared/src/ui/settings-list.ts (internalsOf) and deepestFocusable in src/ui/settings-overlay.ts for the new pi-tui SettingsList.";

function need(ok: boolean, what: string): void {
  if (!ok) throw new Error("pi-tui SettingsList changed: " + what + ". " + FIX);
}

describe("pi-tui SettingsList internals read by SmartSettingsList", () => {
  const sub: Component = { render: () => ["sub"], invalidate: () => { } };
  const items = [
    { id: "a", label: "A", currentValue: "1" },
    { id: "b", label: "B", currentValue: "2", submenu: () => sub },
  ];

  it("keeps items, selectedIndex and submenuComponent as instance fields", () => {
    const raw = new SettingsList(items.map((item) => ({ ...item })), 5, getSettingsListTheme(), () => { }, () => { }) as unknown as Record<string, unknown>;
    need(Array.isArray(raw.items), "the private 'items' array is gone");
    need(typeof raw.selectedIndex === "number", "the private 'selectedIndex' number is gone");
    need("submenuComponent" in raw, "the private 'submenuComponent' field is gone");
  });

  it("selectedId follows selectItem, and an open submenu shows in submenuComponent", () => {
    const list = new SmartSettingsList(items.map((item) => ({ ...item })), 5, () => { }, () => { });
    const raw = list as unknown as { submenuComponent?: unknown };
    list.selectItem("b");
    need(list.selectedId() === "b", "selectItem no longer moves the index that selectedId reads");
    need(!raw.submenuComponent, "submenuComponent is set while no submenu is open");
    list.handleInput("\r");
    need(raw.submenuComponent === sub, "an opened submenu is no longer stored in submenuComponent");
    expect(list.selectedId()).toBe("b");
  });
});
