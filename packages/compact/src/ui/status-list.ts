/** The `/smart-compact status` screen: every row in one scrollable list, because Pi clips an inline screen at the bottom. */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Component, SettingItem } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { OPEN_ISSUES, type LoopChange, type StatusData, type StatusSection } from "../app/status-data.ts";

const KEYS = "p pin · d dismiss · r priority · m metrics report";

function sectionItems(sections: StatusSection[]): SettingItem[] {
  return sections.flatMap((section) => section.rows.map((row, index) => ({
    id: section.title === "Recent issues" ? "issue:" + index : section.title + ":" + index,
    label: section.title === "Last runs" ? "Last run " + row.label
      : section.title === "Recent issues" ? "Recent issue" + (section.rows.length > 1 ? " " + (index + 1) : "")
      : section.rows.length > 1 && index === 0 ? section.title + " · " + row.label : row.label,
    currentValue: row.value,
    ...(section.title === "Recent issues" ? { description: row.value } : {}),
  })));
}

function emptyRow(id: string, label: string): SettingItem {
  return { id, label, currentValue: "none" };
}

/** Resolves when the list closes; `onReport` runs after it closed, so the report lands under the transcript. */
export function showStatusList(ctx: ExtensionCommandContext, data: StatusData, onReport: () => void): Promise<void> {
  let reportRequested = false;
  return ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let list: SmartSettingsList;
    let loopIds = new Set<string>();

    const build = (selectedId?: string) => {
      const loops = data.loops.rows();
      loopIds = new Set(loops.map((row) => row.id));
      const items: SettingItem[] = [
        ...sectionItems(data.before),
        ...(loops.length ? loops.map((row) => ({
          id: row.id,
          label: "Open issue · " + row.label,
          currentValue: row.value,
          ...(row.description ? { description: row.description } : {}),
        })) : [emptyRow("loops:none", OPEN_ISSUES)]),
        ...data.after.flatMap((item) => item.title === "Recent issues" && !item.rows.length
          ? [emptyRow("issues:none", item.title)] : sectionItems([item])),
      ];
      list = new SmartSettingsList(
        items,
        Math.max(6, Math.min(20, tui.terminal.rows - 16)),
        () => {},
        () => done(),
        (id) => change(id, "priority"),
        new Set(loops.filter((row) => row.dismissed).map((row) => row.id)),
        undefined,
        "close",
      );
      if (selectedId) list.selectItem(selectedId);
    };
    const change = (id: string, kind: LoopChange) => {
      if (!loopIds.has(id)) return;
      if (!data.loops.change(id, kind)) {
        ctx.ui.notify("The open issue could not be saved; see the recent issues in /smart-compact status", "error");
        return;
      }
      build(id);
    };
    build();

    const component: Component = {
      // Pi gives page and prompt-jump keys to the transcript unless the focused component claims them.
      capturesViewportInput: true,
      render(width: number) {
        return [
          theme.fg("accent", theme.bold("Smart compact status")),
          theme.fg("dim", KEYS),
          ...list.render(width),
        ];
      },
      invalidate() {},
      handleInput(input: string) {
        if (keybindings.matches(input, "tui.select.cancel")) return done();
        if (input === "m") {
          reportRequested = true;
          return done();
        }
        const id = list.selectedId();
        if (id && input === "p") change(id, "pin");
        else if (id && input === "d") change(id, "dismiss");
        else list.handleInput(input);
        tui.requestRender();
      },
    };
    return component;
  }).then(() => { if (reportRequested) onReport(); });
}
