/**
 * Hand off to a new session (/smart-session handoff) on Pi's own dialogs: an optional
 * note, the whole seed in the scrolling viewer, then the choice. Nothing opens until
 * the choice; the session opens after the dialogs have closed.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { handoffHeader, type PreparedHandoff } from "../app/handoff-model.ts";
import { errorDetail, notifyUser } from "../../../shared/src/utils/issues.ts";
import { TextPanel } from "../../../shared/src/ui/text-panel.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";

/** `prepare` starts at the note; `preview` shows a ready seed read-only (dry-run). */
export type HandoffPanelSource =
  | { prepare: (note: string | undefined) => Promise<PreparedHandoff | null> }
  | { preview: PreparedHandoff };

const NOTHING = "Nothing to hand off yet. Write a note, or mark this point first (/smart-session).";
const BACK = "Go back";
const OPEN = "Open the new session";

/** The whole seed under its size and sources; Enter or Esc goes on. */
function showSeed(ctx: ExtensionCommandContext, prepared: PreparedHandoff, readOnly: boolean): Promise<unknown> {
  return ctx.ui.custom((tui, theme, _keybindings, done) => {
    const panel = new TextPanel(
      () => [theme.bold(sanitizeVisible(handoffHeader(prepared))), "", ...sanitizeVisible(prepared.handoff.content).split("\n")],
      () => done(undefined),
      readOnly ? "close" : "continue",
    );
    const component: Component & { capturesViewportInput: boolean } = {
      // Pi gives page and prompt-jump keys to the transcript unless the focused component claims them.
      capturesViewportInput: true,
      render: (width) => panel.render(width, tui.terminal.rows),
      handleInput: (data) => panel.handleInput(data),
      invalidate: () => panel.invalidate(),
    };
    return component;
  }, { overlay: true, overlayOptions: { width: "85%", anchor: "center", maxHeight: "85%" } });
}

/** Note, review, choice. Resolves with the handoff to open, which the caller opens after the dialogs closed. */
export async function showHandoffPanel(ctx: ExtensionCommandContext, source: HandoffPanelSource): Promise<PreparedHandoff | undefined> {
  if ("preview" in source) {
    await showSeed(ctx, source.preview, true);
    return undefined;
  }
  // Pi's editor answers undefined for Esc and the text, empty or not, for Enter.
  // Go back or Esc on the choice is one level back: the editor again, with the note as typed.
  let note: string | undefined;
  for (;;) {
    note = await ctx.ui.editor("Add a note for the next session (optional)", note);
    if (note === undefined) return undefined;
    // One of Pi's dialogs holds the wait while the seed is collected, the memory recall included. The same
    // signal closes the dialog when that ends and stops waiting when Esc does; a seed that arrives late is dropped.
    const controller = new AbortController();
    const collecting: Promise<string | undefined> = ctx.ui.select("Collecting the seed…", ["Cancel"], { signal: controller.signal });
    const outcome = source.prepare(note.trim() || undefined).then((prepared) => ({ prepared }), (error: unknown) => ({ error }));
    const first = await Promise.race([outcome, collecting]);
    controller.abort();
    // Esc or Cancel is one level back: the note editor again, with the note as typed.
    if (first === undefined || typeof first === "string") continue;
    // A failed or empty collection ends nothing either: the notice, then the note editor again with the note.
    if ("error" in first) {
      notifyUser(ctx, "Handoff failed: " + errorDetail(first.error), "error");
      continue;
    }
    if (!first.prepared) {
      notifyUser(ctx, NOTHING, "warning");
      continue;
    }
    await showSeed(ctx, first.prepared, false);
    if ((await ctx.ui.select("Open a new session with this handoff?", [BACK, OPEN])) === OPEN) return first.prepared;
  }
}
