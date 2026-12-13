/**
 * TUI overlays: progress, result screen.
 */

import { showReceipt, type Receipt } from "./receipts.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { rangeText, ScrollState } from "../../../shared/src/ui/scroll.ts";
import { rule } from "../../../shared/src/ui/rule.ts";
import {
 Container,
 getKeybindings,
 Key,
 type KeyId,
 matchesKey,
 Text,
 truncateToWidth,
 visibleWidth,
} from "@earendil-works/pi-tui";
import type { ProgressState, SmartCompactDetails } from "../../../shared/src/types.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import type { CompactMetricsEntry, EffectiveCompactionMode } from "../../../shared/src/types.ts";
import { formatSummarySplit, summarySourceSplit } from "../domain/telemetry.ts";

const MODE_LABELS: Record<EffectiveCompactionMode, string> = {
 fast: "Fast",
 balanced: "Balanced",
 thorough: "Thorough",
};
function tokenCount(value: number): string {
 return Math.round(value).toLocaleString() + "t";
}

/** A letter shortcut, with or without Shift (legacy and Kitty keyboard protocols). */
function letterKey(data: string, letter: string): boolean {
 return matchesKey(data, letter as KeyId) || matchesKey(data, ("shift+" + letter) as KeyId);
}

const PROGRESS_KEY = "smart-compact-progress";
const PROGRESS_PHASES = ["Extract", "Explore", "Synthesize", "Verify", "Apply"];

export function showProgressOverlay(
 ctx: ExtensionContext,
 state: ProgressState,
): void {
 if (!ctx || ctx.hasUI === false) return;
 try {
  // Progress lives in a transient widget below the editor, never the footer.
  ctx.ui.setWidget?.(
   PROGRESS_KEY,
   (_tui, theme) => ({
    render: (width: number) => {
     const story = PROGRESS_PHASES.map((phase, index) => {
      if (index === 1 && state.phase > 2 && !state.explorationRounds)
       return theme.fg("dim", "– Explore");
      if (index < state.phase - 1)
       return theme.fg("success", "✓ " + phase);
      if (index === state.phase - 1)
       return theme.fg("accent", theme.bold("● " + phase));
      return theme.fg("dim", "○ " + phase);
     }).join(theme.fg("dim", "  "));
     const safety = state.phase < 5 ? " · conversation unchanged" : "";
     return [
      truncateToWidth(story, width),
      truncateToWidth(
       theme.fg("muted", "↳ " + state.detail + safety),
       width,
      ),
     ];
    },
    invalidate: () => { },
   }),
   { placement: "belowEditor" },
  );
 } catch {
  /* non-interactive UI adapters may not implement persistent UI */
 }
}

export function clearCompactProgress(ctx: ExtensionContext): void {
 try {
  ctx.ui.setWidget?.(PROGRESS_KEY, undefined);
 } catch {
  /* non-interactive UI adapter */
 }
}

/** List keys follow the keybindings SelectList itself reads (remapped up/down/confirm/cancel); anything else types. */
export function isSelectKey(data: string): boolean {
 return (["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const).some(id => getKeybindings().matches(data, id));
}

/** The receipt of an applied run. It reports estimates, never the measured context. */
export function appliedReceipt(details: SmartCompactDetails): Omit<Receipt, "version"> {
 const before = details.tokensBefore ?? 0;
 const after =
  details.estimatedAfterTokens ?? Math.max(0, before - details.tokensSaved);
 const saving = Math.round(
  (details.estimatedYield ?? (before ? details.tokensSaved / before : 0)) *
  100,
 );
 const quality = details.qualityScore;
 const initial = details.provenance?.initialScore ?? quality;
 const repaired =
  details.provenance &&
  (details.provenance.deterministicPatched.length > 0 ||
   details.provenance.llmPatched ||
   details.provenance.qualityFloorUsed);
 const remainingGapCount = details.gaps?.length ?? 0;
 const verification = quality === undefined ? "coverage not measured" :
  "verified " +
  quality +
  "/100 coverage" +
  (repaired
   ? " (source " +
   initial +
   "/100" +
   (details.provenance?.qualityFloorUsed ? ", safety fallback" : "") +
   ")"
   : "") +
  " · " +
  remainingGapCount +
  (remainingGapCount === 1 ? " remaining gap" : " remaining gaps");
 const fallback = generationNote(details);
 const planned = details.plannedAfterTokens ?? after;
 return {
  kind: "applied",
  level: "info",
  text:
   "Smart compact applied — " +
   before.toLocaleString() +
   "t → planned ~" +
   planned.toLocaleString() +
   "t / ~" +
   after.toLocaleString() +
   "t applied estimate · saved " +
   saving +
   "% · " +
   verification +
   fallback,
 };
}

const notedSummaryFallbacks = new Set<string>();
// Consecutive fallbacks per session in this process; the metrics log seeds it and can miss runs.
const fallbackStreaks = new Map<string, number>();

/** Why a committed summary is deterministic text; one wording for notices and the result screen. */
function summaryFallbackCause(details: SmartCompactDetails): string {
 if (details.generationFallbacks?.length) return details.generationFallbacks.join(", ");
 if (details.provenance?.qualityFloorUsed) return "quality floor replaced the model summary";
 return "unknown";
}

function generationNote(details: SmartCompactDetails): string {
 if (details.summarySource === "fallback") return " · deterministic fallback summary, not LLM (" + summaryFallbackCause(details) + ")";
 if (details.generationFallbacks?.length) return " · fallback: " + details.generationFallbacks.join(", ");
 return details.method ? " · generation: " + details.method : "";
}

/**
 * One line for a committed deterministic fallback: cause (first generation
 * fallback) and summary route. Like native skips, an isolated fallback is
 * noted once per session and route; repeated fallbacks (this run and the
 * previous LLM summary attempt) warn every time. Zero-call plans and LLM
 * summaries stay silent and end the streak. `earlier`: this session's prior
 * metrics records; they seed the streak the first time a session is seen.
 */
export function notifySummaryFallback(
 pi: Pick<ExtensionAPI, "appendEntry">,
 ctx: ExtensionContext,
 sessionId: string,
 details: SmartCompactDetails,
 earlier: readonly CompactMetricsEntry[],
): void {
 if (details.summarySource === "llm") { fallbackStreaks.delete(sessionId); return; }
 if (details.summarySource !== "fallback") return;
 const split = summarySourceSplit([...earlier, { status: "success", summarySource: "fallback" }]);
 const previous = fallbackStreaks.get(sessionId);
 const streak = previous === undefined ? split.consecutiveFallbacks : previous + 1;
 if (previous === undefined && fallbackStreaks.size >= 500) fallbackStreaks.delete(fallbackStreaks.keys().next().value!);
 fallbackStreaks.set(sessionId, streak);
 const repeated = streak >= 2;
 const route = details.providerRoutes?.synthesize ?? details.model;
 const key = sessionId + "\u0000" + route;
 if (!repeated && notedSummaryFallbacks.has(key)) return;
 if (notedSummaryFallbacks.size >= 500) notedSummaryFallbacks.delete(notedSummaryFallbacks.values().next().value!);
 notedSummaryFallbacks.add(key);
 showReceipt(pi, ctx, {
  kind: "summary-fallback",
  level: repeated ? "warning" : "info",
  text:
   "Smart Compact: " + (repeated ? streak + " summaries in a row fell back" : "summary fell back")
   + " to deterministic text (cause: " + summaryFallbackCause(details) + "; summary model " + route + "). "
   + formatSummarySplit(split) + " this session. "
   + (repeated ? "/smart-compact status shows the errors; choose another summary model if this continues." : "Details: /smart-compact status."),
 });
}

export function resetSummaryFallbackNoticesForTests(): void {
 notedSummaryFallbacks.clear();
 fallbackStreaks.clear();
}

/**
 * Review (approval) or completion screen: outcome, warnings and the full summary.
 * The run's engine and pipeline diagnostics are not shown here; the receipt follows
 * in the transcript once the compaction is applied.
 */
export async function showResultScreen(
 ctx: ExtensionContext,
 details: SmartCompactDetails,
 opts: { approval?: boolean; summary?: string } = {},
): Promise<"apply" | "cancel" | "closed"> {
 const before = details.tokensBefore ?? 0;
 const after =
  details.estimatedAfterTokens ??
  Math.max(0, before - (details.tokensSaved ?? 0));
 const savedPercent = before > 0 ? Math.round((1 - after / before) * 100) : 0;
 const gaps = details.gaps;
 const provenance = details.provenance;
 return ctx.ui.custom<"apply" | "cancel" | "closed">(
  (tui, theme, keybindings, done) => {
   const body = new Container();
   const line = (text: string, color: ThemeColor = "dim") =>
    body.addChild(new Text(theme.fg(color, sanitizeVisible(text)), 2, 0));
   const heading = (text: string) =>
    body.addChild(new Text(theme.fg("accent", theme.bold(text)), 1, 0));
   const blank = () => body.addChild(new Text("", 0, 0));

   const build = () => {
    body.clear();
    heading(opts.approval ? "Review compaction" : "Compaction complete");
    if (opts.approval)
     line("Nothing changes until you press A. C or Esc keeps the conversation as it is.");
    blank();
    line(
     "Context  " +
     tokenCount(before) +
     " → ~" +
     tokenCount(after) +
     " · saves ~" +
     savedPercent +
     "% (estimate)",
     savedPercent >= 50 ? "success" : savedPercent >= 25 ? "warning" : "error",
    );
    if (details.qualityScore === undefined) line("Checks   coverage not measured");
    else line(
     "Checks   " +
     (details.verified
      ? "✓ passed"
      : gaps.length > 0
       ? "⚠ " + gaps.length + (gaps.length === 1 ? " gap remains" : " gaps remain")
       : "not verified") +
     " · " +
     details.qualityScore +
     "/100 coverage",
     !details.verified
      ? "warning"
      : details.qualityScore >= 80
       ? "success"
       : details.qualityScore >= 50
        ? "warning"
        : "error",
    );
    for (const gap of gaps) line("  • " + gap);
    if (provenance?.qualityFloorUsed)
     line("⚠ Safety fallback used · coverage is not raw synthesis quality", "warning");
    // The quality-floor case already has its safety-fallback warning above.
    if (details.summarySource === "fallback" && !provenance?.qualityFloorUsed)
     line("⚠ Deterministic fallback summary, not an LLM summary: " + summaryFallbackCause(details) + (details.qualityScore === undefined ? "" : " · coverage is of the fallback text"), "warning");
    else if (details.generationFallbacks?.length)
     line("⚠ Generation fallback: " + details.generationFallbacks.join(", "), "warning");
    if ((details.redactions ?? 0) > 0)
     line("⚠ " + details.redactions + " sensitive value(s) redacted", "warning");
    line(
     "Model    " +
     [
      details.model,
      (details.mode ? MODE_LABELS[details.mode] : details.profile) + " mode",
      details.method,
     ]
      .filter(Boolean)
      .join(" · "),
    );
    if (details.backupPath) line("Backup after apply: " + details.backupPath);
    if (opts.summary) {
     blank();
     heading(opts.approval ? "Summary to apply" : "Summary");
     body.addChild(new Text(theme.fg("text", sanitizeVisible(opts.summary)), 2, 0));
    }
   };
   build();

   const scroll = new ScrollState();
   let viewport = Number.MAX_SAFE_INTEGER;
   const accentRule = (width: number) => rule(width, (text) => theme.fg("accent", text));
   return {
    // Pi renders overlays without a height, so this screen sizes and scrolls
    // its own viewport against the same 85% cap as its overlay options.
    render: (width: number) => {
     const content = body.render(width);
     const keys =
      (opts.approval
       ? theme.fg("accent", theme.bold("A apply")) + theme.fg("dim", " · C/Esc cancel")
       : theme.fg("accent", theme.bold("Enter/Q/Esc close")));
     const scrollKeys = theme.fg("dim", " · ↑↓ PgUp/PgDn scroll");
     const rows = tui.terminal?.rows;
     // Size with the longest footer so the viewport never outgrows the cap.
     const tallFooter = new Text(keys + scrollKeys, 1, 0).render(width);
     viewport = rows
      ? Math.max(3, Math.floor(rows * 0.85) - 3 - tallFooter.length)
      : Number.MAX_SAFE_INTEGER;
     const scrolls = content.length > viewport;
     const [start, end] = scroll.window(content.length, viewport);
     const visible = content.slice(start, end);
     const position = scrolls ? " " + rangeText(start, end, content.length) + " " : "";
     const middle = scrolls
      ? truncateToWidth(
       accentRule(2) + theme.fg("dim", position) + accentRule(width - 2 - visibleWidth(position)),
       width,
       "",
      )
      : accentRule(width);
     return [
      accentRule(width),
      ...visible,
      middle,
      ...(scrolls ? tallFooter : new Text(keys, 1, 0).render(width)),
      accentRule(width),
     ];
    },
    invalidate: () => body.invalidate(),
    handleInput: (data: string) => {
     // The content height is only known at render, which clamps the offset.
     if (scroll.handle(data, keybindings, Number.MAX_SAFE_INTEGER, viewport, Math.max(1, viewport - 2))) {
      tui.requestRender();
      return;
     }
     // Approval is explicit: only A applies; Enter never does.
     if (opts.approval && letterKey(data, "a")) return done("apply");
     else if (
      opts.approval &&
      (letterKey(data, "c") ||
       keybindings.matches(data, "tui.select.cancel"))
     )
      return done("cancel");
     else if (
      !opts.approval &&
      (letterKey(data, "q") ||
       keybindings.matches(data, "tui.select.cancel") ||
       matchesKey(data, Key.enter))
     )
      return done("closed");
     tui.requestRender();
    },
   };
  },
  {
   overlay: true,
   overlayOptions: {
    width: "80%",
    minWidth: 60,
    anchor: "center",
    maxHeight: "85%",
   },
  },
 );
}
