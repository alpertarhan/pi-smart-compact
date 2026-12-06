import { getKeybindings, Key, matchesKey } from "@earendil-works/pi-tui";

type Keys = Pick<ReturnType<typeof getKeybindings>, "matches">;

/** "a–b of n" for rows shown (start is zero-based, end exclusive); `dash` is the caller's separator. */
export function rangeText(start: number, end: number, total: number, dash = "–"): string {
 return (start + 1) + dash + end + " of " + total;
}

/** Scroll offset and the keys that move it, shared by every scrollable screen. */
export class ScrollState {
 top = 0;

 /** Clamp to the content and return the visible [start, end) range. */
 window(total: number, page: number): [number, number] {
  this.top = Math.max(0, Math.min(this.top, total - page));
  return [this.top, Math.min(total, this.top + page)];
 }

 /**
  * Apply a scroll key; false when `data` is not one. Pass a huge `maxTop`
  * when the content height is only known at render (window() clamps then).
  */
 handle(data: string, keys: Keys, maxTop: number, page: number, pageStep = page): boolean {
  if (keys.matches(data, "tui.select.up")) this.top -= 1;
  else if (keys.matches(data, "tui.select.down")) this.top += 1;
  else if (keys.matches(data, "tui.select.pageUp")) this.top -= pageStep;
  else if (keys.matches(data, "tui.select.pageDown")) this.top += pageStep;
  else if (matchesKey(data, Key.home)) this.top = 0;
  else if (matchesKey(data, Key.end)) this.top = maxTop;
  else return false;
  this.top = Math.max(0, Math.min(this.top, maxTop));
  return true;
 }
}
