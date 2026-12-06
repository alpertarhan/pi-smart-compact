import { type Component, getKeybindings, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { ScrollState } from "./scroll.ts";

/** Scrollable read-only text; SettingsList renders submenus without a height. */
export class TextPanel implements Component {
  private readonly scroll = new ScrollState();
  private page = 1;
  private maxTop = 0;
  constructor(private readonly lines: () => string[], private readonly close: () => void) { }
  render(width: number): string[] {
    const out = this.lines().flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)).map((part) => "  " + part));
    this.page = Math.max(4, Math.min(18, (process.stdout.rows ?? 30) - 14));
    this.maxTop = Math.max(0, out.length - this.page);
    const [start, end] = this.scroll.window(out.length, this.page);
    return [...out.slice(start, end), "",
    this.maxTop ? "  ↑↓ / PgUp PgDn scroll · Esc back" : "  Enter / Esc back"];
  }
  handleInput(data: string): void {
    const keys = getKeybindings();
    if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return this.close();
    this.scroll.handle(data, keys, this.maxTop, this.page);
  }
  invalidate(): void { }
}
