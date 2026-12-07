/** Text sanitizing and bounding helpers. */

const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** C0 and C1 controls except newline and tab; a lone CR is a control, CRLF counts as a newline. */
export function hasControlChars(text: string): boolean {
  CONTROL_CHARS.lastIndex = 0;
  return CONTROL_CHARS.test(text.replace(/\r\n/g, "\n"));
}

/** Drop terminal control characters from text a dialog shows, so it cannot move the cursor or erase lines. */
export function stripControlChars(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(CONTROL_CHARS, "");
}

/**
 * Bound agent-supplied prose (rewind reports, pivot carryovers, anchor
 * summaries) to an in-context budget without rejecting the call: keep the
 * head and tail and mark the omitted middle. Schema caps stay far above
 * these budgets so an over-long text is shortened once, never bounced back
 * for a retry loop.
 */
export function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = (omitted: number) => "\n… [" + omitted + " characters omitted] …\n";
  const budget = maxChars - marker(text.length).length;
  if (budget <= 0) return text.slice(0, maxChars); // no room for the marker
  // Never cut a surrogate pair in half: a lone half is not valid UTF-8.
  const surrogate = (index: number, low: boolean) => {
    const code = text.charCodeAt(index);
    return low ? code >= 0xdc00 && code <= 0xdfff : code >= 0xd800 && code <= 0xdbff;
  };
  let head = Math.ceil(budget * 0.6);
  if (head > 0 && surrogate(head - 1, false)) head--;
  let tailStart = text.length - (budget - Math.ceil(budget * 0.6));
  if (tailStart < text.length && surrogate(tailStart, true)) tailStart++;
  return text.slice(0, head) + marker(tailStart - head) + text.slice(tailStart);
}

export function normalizeFactKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}
