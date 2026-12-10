import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as log from "../utils/logger.ts";

/** Smart Compact's one footer status; Pi shows it on the line with the other extension statuses. */
export const FOOTER_STATUS_KEY = "smart-compact";

/** The parts of the line, each read from the module that owns the fact. */
export interface FooterStatusParts {
  /** A run or its delivery holding the session; shown in place of the pressure. */
  state?: string;
  /** The context pressure with its band. */
  pressure?: string;
  /** The policy's warning about a manual-only or disabled state; it stays when the mode goes. */
  note?: string;
  /** The last run's token change. */
  run?: string;
  issues?: string;
  mode?: string;
  /** The latest anchor, or the latest rewind while it is newer. */
  navigation?: string;
}

export interface FooterStatus {
  /** Read the parts again and write the line. */
  refresh(ctx: ExtensionContext): void;
  clear(ctx: ExtensionContext): void;
}

/** The width Pi's own footer renders with. */
function terminalWidth(): number {
  return process.stdout.columns || Number(process.env.COLUMNS) || 80;
}

/**
 * `compact <pressure or state> · <note> · <last run> · <issues> · <mode> · › <navigation>`.
 * A narrow terminal loses the mode first; then the navigation signal is cut, so the pressure and
 * the token change always stay. At 120 nothing is added.
 */
export function footerStatusLine(parts: FooterStatusParts, width: number): string | undefined {
  const head = parts.state ?? parts.pressure;
  if (!head) return undefined;
  const kept = ["compact " + head, parts.note, parts.run, parts.issues].filter(Boolean).join(" · ");
  const withMode = [kept, parts.mode].filter(Boolean).join(" · ");
  if (!parts.navigation) return withMode.length <= width ? withMode : kept;
  const signal = "› " + parts.navigation;
  const full = withMode + " · " + signal;
  if (full.length <= width) return full;
  if (kept.length + 3 + signal.length <= width) return kept + " · " + signal;
  const room = width - kept.length - 3;
  // shortcut: a cut can split a wide character, which is rare in an anchor name.
  return room > 1 ? kept + " · " + signal.slice(0, room - 1) + "…" : kept;
}

/** One owner, one key: every writer hands its part to the line instead of setting a status of its own. */
export function createFooterStatus(read: (ctx: ExtensionContext) => FooterStatusParts): FooterStatus {
  const report = (error: unknown) => log.debugError("Smart Compact footer status", error);
  return {
    refresh(ctx) {
      if (ctx.hasUI === false) return;
      let text: string | undefined;
      try {
        text = footerStatusLine(read(ctx), terminalWidth());
      } catch (error) {
        // A session Pi is tearing down can still hold a line; its loss must not break the caller.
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
