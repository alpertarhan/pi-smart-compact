/**
 * Tabbed settings screen: one SettingsList per tab, built on first visit.
 * Every change is written through by the tab's own list, so closing the
 * screen has nothing to confirm.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey, type SettingItem, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { rule } from "../../packages/shared/src/ui/rule.ts";
import type { SmartSettingsList } from "../../packages/shared/src/ui/settings-list.ts";

export interface SettingsTabBuild {
  list: SmartSettingsList;
  /** Rows of `list`; the ones that open a submenu are tracked so tab keys pass through to editors. */
  items?: readonly SettingItem[];
  dispose?: () => void;
}

export interface SettingsTab {
  id: string;
  label: string;
  /** Dim lines under the tab header. */
  subtitle(): string[];
  /** True when a setting on this tab differs from its default. */
  changed(): boolean;
  /** Rebuild on every visit instead of keeping the first list. */
  fresh?: boolean;
  /** `close` ends the whole screen. */
  build(close: () => void): SettingsTabBuild;
}

type TabsTheme = Pick<Theme, "fg" | "bold">;


export class SettingsTabs implements Component {
  /** Warning shown between the subtitle and the list. */
  notice: string | null = null;
  /** What Esc does for the host: "close" on its own screen, "back" when nested. */
  escLabel = "close";
  private active = 0;
  private submenuOpen = false;
  private readonly built = new Map<string, SettingsTabBuild>();

  constructor(
    private readonly tabs: readonly SettingsTab[],
    private readonly theme: TabsTheme,
    private readonly onClose: () => void,
  ) {
    this.visit(0);
  }

  /** The visible list, so a host can follow nested focus through `submenuComponent`. */
  get submenuComponent(): Component | undefined {
    return this.built.get(this.tabs[this.active]!.id)?.list;
  }

  dispose(): void {
    for (const build of this.built.values()) build.dispose?.();
    this.built.clear();
  }

  private visit(index: number): void {
    this.active = index;
    const tab = this.tabs[index]!;
    if (this.built.has(tab.id) && !tab.fresh) return;
    this.built.get(tab.id)?.dispose?.();
    const build = tab.build(() => {
      this.dispose();
      this.onClose();
    });
    for (const item of build.items ?? []) {
      const open = item.submenu;
      if (!open) continue;
      item.submenu = (value, done) => {
        this.submenuOpen = true;
        return open(value, (...args) => {
          this.submenuOpen = false;
          done(...args);
        });
      };
    }
    build.list.escLabel = null; // the footer carries the hint
    this.built.set(tab.id, build);
  }

  private header(width: number): string {
    const { theme } = this;
    const cells = this.tabs.map((tab, index) => ({
      text: (index === this.active ? "[" + tab.label + "]" : tab.label) + (tab.changed() ? " •" : ""),
      active: index === this.active,
    }));
    const full = cells.map((cell) => cell.text).join("  ");
    const paint = (cell: (typeof cells)[number]) =>
      cell.active ? theme.fg("accent", theme.bold(cell.text)) : theme.fg("dim", cell.text);
    if (visibleWidth(full) <= width) return cells.map(paint).join("  ");
    return theme.fg("dim", "‹ ") + paint(cells[this.active]!) + theme.fg("dim", " ›  " + (this.active + 1) + "/" + cells.length);
  }

  render(width: number): string[] {
    const { theme } = this;
    const list = this.built.get(this.tabs[this.active]!.id)!.list;
    const lines = [
      this.header(width),
      rule(width, (text) => theme.fg("borderMuted", text)),
      ...this.tabs[this.active]!.subtitle().map((line) => theme.fg("dim", line)),
      ...(this.notice ? wrapTextWithAnsi(theme.fg("warning", this.notice), Math.max(1, width)) : []),
      "",
      ...list.render(width),
    ];
    if (!this.submenuOpen) lines.push("", theme.fg("dim", "←→/Tab tab · ↑↓ move · Enter change/open · r reset · Esc " + this.escLabel));
    return lines.map((line) => truncateToWidth(line, width, ""));
  }

  handleInput(data: string): void {
    if (!this.submenuOpen) {
      const step = matchesKey(data, Key.right) || matchesKey(data, Key.tab) ? 1
        : matchesKey(data, Key.left) || matchesKey(data, Key.shift("tab")) ? -1 : 0;
      if (step) {
        this.visit((this.active + step + this.tabs.length) % this.tabs.length);
        return;
      }
    }
    this.built.get(this.tabs[this.active]!.id)!.list.handleInput(data);
  }

  invalidate(): void {
    this.built.get(this.tabs[this.active]!.id)?.list.invalidate();
  }
}
