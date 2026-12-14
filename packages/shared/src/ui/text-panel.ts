import { type Component, getKeybindings, wrapTextWithAnsi, truncateToWidth } from "@earendil-works/pi-tui";
import { ScrollState } from "./scroll.ts";

/** Scrollable read-only text; SettingsList renders submenus without a height. */
export class TextPanel implements Component {
  private readonly scroll = new ScrollState();
  private page = 1;
  private maxTop = 0;
  constructor(private readonly lines: () => string[], private readonly close: () => void,
    /** What Esc does here, shown in the key hint. */
    private readonly escLabel: string | (() => string) = "back") { }
  render(width: number, rows = process.stdout.rows ?? 30): string[] {
    const out = this.lines().flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)).map((part) => "  " + part));
    this.page = Math.max(1, Math.min(32, rows - 8));
    this.maxTop = Math.max(0, out.length - this.page);
    const [start, end] = this.scroll.window(out.length, this.page);
    const esc = typeof this.escLabel === "function" ? this.escLabel() : this.escLabel;
    return [...out.slice(start, end), "",
    truncateToWidth(this.maxTop ? "  ↑↓ / PgUp PgDn scroll · Esc " + esc : "  Enter / Esc " + esc, width)];
  }
  handleInput(data: string): void {
    const keys = getKeybindings();
    if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return this.close();
    this.scroll.handle(data, keys, this.maxTop, this.page);
  }
  invalidate(): void { }
}
