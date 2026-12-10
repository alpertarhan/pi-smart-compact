/**
 * Receipts and reports as display-only entries.
 *
 * A receipt is written with `appendEntry` and drawn by an entry renderer: it stays in the
 * transcript across a reload and never enters the model context. Without a UI nothing is
 * written; the notice path keeps warnings and errors on stderr.
 */

import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { notifyUser } from "../../../shared/src/utils/issues.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";

export const RECEIPT_ENTRY = "smart-compact-receipt";

export type ReceiptLevel = "info" | "warning" | "error";

export interface Receipt {
  version: 1;
  kind: "applied" | "summary-fallback" | "report";
  level: ReceiptLevel;
  text: string;
}

/** The host's shapes, read from its API so this file names no type it does not own. */
type Renderer = Parameters<ExtensionAPI["registerEntryRenderer"]>[1];
type RenderEntry = Parameters<Renderer>[0];
type RenderOptions = Parameters<Renderer>[1];
type RenderTheme = Parameters<Renderer>[2];

/** With a UI the text becomes a transcript entry; without one it keeps the notice path. */
export function showReceipt(
  pi: Pick<ExtensionAPI, "appendEntry">,
  ctx: ExtensionContext,
  receipt: Omit<Receipt, "version">,
): void {
  if (!ctx.hasUI) {
    notifyUser(ctx, receipt.text, receipt.level);
    return;
  }
  pi.appendEntry<Receipt>(RECEIPT_ENTRY, { version: 1, ...receipt });
}

/** Entries come back from persisted or foreign session data: keep only well-typed fields. */
function receiptOf(value: unknown): Omit<Receipt, "version"> {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    kind: raw.kind === "report" || raw.kind === "summary-fallback" ? raw.kind : "applied",
    level: raw.level === "warning" || raw.level === "error" ? raw.level : "info",
    text: typeof raw.text === "string" ? raw.text : "",
  };
}

/** A receipt sits quietly with the transcript chrome, a warning in its colour; a report is plain text. */
export function receiptRenderer(
  entry: RenderEntry,
  _options: RenderOptions,
  theme: RenderTheme,
): Text | undefined {
  const { kind, level, text } = receiptOf(entry.data);
  if (!text) return undefined;
  if (kind === "report") return new Text(sanitizeVisible(text), 1, 0);
  return new Text(theme.fg(level === "info" ? "dim" : level, sanitizeVisible(text)), 1, 0);
}

export function registerEntryRenderers(pi: Pick<ExtensionAPI, "registerEntryRenderer">): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer(RECEIPT_ENTRY, receiptRenderer);
}
