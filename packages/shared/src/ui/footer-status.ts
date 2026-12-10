import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as log from "../utils/logger.ts";

/**
 * Smart Compact's one footer segment. The plain key keeps Pi's natural status order: the
 * segment appears after the statuses before it without moving the others, and its leading
 * dot sets it apart from the status in front.
 */
export const FOOTER_STATUS_KEY = "smart-compact";

/** The theme roles this segment uses. Success and error were added to DESIGN.md for it. */
export type FooterRole = "accent" | "error" | "warning" | "dim" | "success";

/** One state: the dot or arrow with the key words, then notes in falling importance. */
export interface FooterSegment {
  role: FooterRole;
  head: string;
  notes?: string[];
}

export interface FooterStatus {
  /** Read the state again and write or clear the segment. */
  refresh(ctx: ExtensionContext): void;
  clear(ctx: ExtensionContext): void;
}

/** The width Pi's own footer renders with. */
function terminalWidth(): number {
  return process.stdout.columns || Number(process.env.COLUMNS) || 80;
}

/**
 * The head always stays, so the dot and the key words survive a narrow terminal. Each note
 * follows whole while it fits; the first one is shortened once, later ones are dropped.
 */
export function footerSegmentText(segment: FooterSegment, width: number): string {
  const cut = (text: string) => text.length <= width ? text : text.slice(0, Math.max(0, width - 1)) + "…";
  let text = cut(segment.head);
  for (const [index, note] of (segment.notes ?? []).entries()) {
    const room = width - text.length - 3;
    if (room >= note.length) text += " · " + note;
    else if (index === 0 && room >= 8) text += " · " + note.slice(0, room - 1) + "…";
    else break;
  }
  return text;
}

type Painter = (role: FooterRole, text: string) => string;

/** Pi 1.9.0 hands the theme to extensions; an older host gets plain text. */
function painter(ctx: ExtensionContext): Painter | undefined {
  const theme = (ctx.ui as { theme?: { fg(role: FooterRole, text: string): string } }).theme;
  return theme ? (role, text) => theme.fg(role, text) : undefined;
}

/** One owner, one key: every writer hands its state to the segment instead of setting a status of its own. */
export function createFooterStatus(read: (ctx: ExtensionContext) => FooterSegment | undefined): FooterStatus {
  const report = (error: unknown) => log.debugError("Smart Compact footer status", error);
  return {
    refresh(ctx) {
      if (ctx.hasUI === false) return;
      let text: string | undefined;
      try {
        const segment = read(ctx);
        const plain = segment ? footerSegmentText(segment, terminalWidth()) : undefined;
        text = plain === undefined ? undefined : painter(ctx)?.(segment!.role, plain) ?? plain;
      } catch (error) {
        // A session Pi is tearing down can still hold the line; its loss must not break the caller.
        report(error);
        return;
      }
      try {
        ctx.ui.setStatus(FOOTER_STATUS_KEY, text);
      } catch (error) {
        report(error);
      }
    },
    clear(ctx) {
      if (ctx.hasUI === false) return;
      try {
        ctx.ui.setStatus(FOOTER_STATUS_KEY, undefined);
      } catch (error) {
        report(error);
      }
    },
  };
}
