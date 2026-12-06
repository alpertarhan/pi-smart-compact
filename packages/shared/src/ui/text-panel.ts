import { type Component, getKeybindings, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Scrollable read-only text; SettingsList renders submenus without a height. */
export class TextPanel implements Component {
  private top = 0;
  private page = 1;
  private maxTop = 0;
  constructor(private readonly lines: () => string[], private readonly close: () => void) { }
  render(width: number): string[] {
    const out = this.lines().flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)).map((part) => "  " + part));
    this.page = Math.max(4, Math.min(18, (process.stdout.rows ?? 30) - 14));
    this.maxTop = Math.max(0, out.length - this.page);
    this.top = Math.min(this.top, this.maxTop);
    return [...out.slice(this.top, this.top + this.page), "",
    this.maxTop ? "  ↑↓ / PgUp PgDn scroll · Esc back" : "  Enter / Esc back"];
  }
  handleInput(data: string): void {
    const keys = getKeybindings();
    if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return this.close();
    if (keys.matches(data, "tui.select.up")) this.top--;
    else if (keys.matches(data, "tui.select.down")) this.top++;
    else if (keys.matches(data, "tui.select.pageUp")) this.top -= this.page;
    else if (keys.matches(data, "tui.select.pageDown")) this.top += this.page;
    else if (matchesKey(data, Key.home)) this.top = 0;
    else if (matchesKey(data, Key.end)) this.top = this.maxTop;
    this.top = Math.max(0, Math.min(this.top, this.maxTop));
  }
  invalidate(): void { }
}
