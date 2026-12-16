import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
 expandHint,
 expandedRow,
 failedRow,
 metaLine,
 previewBlock,
 rawFallbackRow,
 statusLabel,
 summarizeLine,
 type ToolRowResult,
} from "../../../shared/src/ui/tool-rows.ts";

type ToolText = { type: "text"; text: string };
export type ToolResult = { content: ToolText[]; details: unknown };

/** Count receipt states into honest buckets for the recall row; derived
 * from the refresh that already ran — no new status calls. */
export function receiptCounts(receipts: ReadonlyArray<{ state?: string }>): string {
 const buckets = { done: 0, pending: 0, failed: 0, unknown: 0 };
 for (const receipt of receipts) {
  const state = receipt.state ?? "unknown";
  if (state === "completed" || state === "deleted") buckets.done++;
  else if (state === "failed") buckets.failed++;
  else if (state === "unknown") buckets.unknown++;
  else buckets.pending++;
 }
 return buckets.done + " completed, " + buckets.pending + " pending, " + buckets.failed + " failed, " + buckets.unknown + " unknown";
}

export function renderRecallRow(
 result: ToolRowResult,
 expanded: boolean,
 theme: Theme,
 context: { isError: boolean },
): Text {
 if (context.isError) return failedRow(theme, result, expanded, "recall failed:");
 const details = result.details as Record<string, unknown> | undefined;
 if (!details) return rawFallbackRow(theme, result, expanded);
 const lines: string[] = [];

 const mnemopi = details.mnemopi as { state?: string; reason?: string; facts?: Array<{ kind?: string; title?: string; content?: string }> } | undefined;
 if (mnemopi) {
  if (mnemopi.state === "recalled") {
   lines.push(
    statusLabel(theme, mnemopi.facts?.length ? "done" : "skipped") +
    " " +
    theme.fg("muted", (mnemopi.facts?.length ?? 0) + " mnemopi match(es)"),
   );
   if (!expanded) {
    lines.push(
     ...previewBlock(
      (mnemopi.facts ?? []).map((fact) =>
       "[" + (fact.kind ?? "fact") + "] " + summarizeLine(fact.title ?? "", 100) +
       (fact.content ? " — " + summarizeLine(fact.content, 80) : ""),
      ),
      false,
      3,
     ),
    );
   }
  } else {
   const status = mnemopi.state === "failed" ? "failed" : mnemopi.state === "skipped" ? "skipped" : "pending";
   lines.push(statusLabel(theme, status) + " " + theme.fg("muted", "mnemopi " + (mnemopi.state ?? "")));
   if (mnemopi.reason) lines.push(theme.fg("dim", summarizeLine(mnemopi.reason, 140)));
  }
  return expanded ? expandedRow(theme, result, lines) : new Text(lines.join("\n"), 0, 0);
 }

 const remote = details.remote as
  | { state?: string; reason?: string; facts?: Array<{ id?: string; documentId?: string; type?: string; preview?: string }>; receipts?: Array<{ state?: string }> }
  | undefined;
 if (remote) {
  if (remote.state === "ok") {
   lines.push(
    statusLabel(theme, remote.facts?.length ? "done" : "skipped") +
    " " +
    theme.fg("muted", (remote.facts?.length ?? 0) + " remote fact(s)"),
   );
   if (remote.receipts?.length) {
    lines.push(
     metaLine(theme, "prior saves", receiptCounts(remote.receipts)),
    );
   }
   if (!expanded) {
    // Bounded fact previews derived from the results that already came
    // back — no extra calls, no raw UUID walls.
    lines.push(
     ...previewBlock(
      (remote.facts ?? []).map((fact) =>
       (fact.type ? "[" + fact.type + "] " : "") + summarizeLine(fact.preview ?? "", 110),
      ),
      false,
      3,
     ),
    );
    lines.push(expandHint(theme));
   }
  } else {
   const status =
    remote.state === "failed" ? "failed" : remote.state === "not-configured" || remote.state === "skipped" ? "skipped" : "pending";
   lines.push(statusLabel(theme, status) + " " + theme.fg("muted", "hindsight " + (remote.state ?? "")));
   if (remote.reason) lines.push(theme.fg("dim", summarizeLine(remote.reason, 140)));
  }
  return expanded ? expandedRow(theme, result, lines) : new Text(lines.join("\n"), 0, 0);
 }

 return rawFallbackRow(theme, result, expanded);
}

export function renderSaveRow(
 result: ToolRowResult,
 expanded: boolean,
 theme: Theme,
 context: { isError: boolean },
): Text {
 if (context.isError) return failedRow(theme, result, expanded, "save failed:");
 const details = result.details as Record<string, unknown> | undefined;
 if (!details) return rawFallbackRow(theme, result, expanded);
 const lines: string[] = [];
 const finish = () =>
  expanded ? expandedRow(theme, result, lines) : new Text(lines.join("\n"), 0, 0);

 if (details.approved === false) {
  lines.push(statusLabel(theme, "cancelled") + " " + theme.fg("muted", "not saved — user did not approve"));
  return finish();
 }

 const mnemopi = details.mnemopi as { state?: string; reason?: string; closed?: boolean; memoryId?: string } | undefined;
 if (mnemopi) {
  if (mnemopi.state === "saved") {
   lines.push(statusLabel(theme, "done") + " " + theme.fg("muted", "mnemopi saved"));
   if (expanded && typeof details.ref === "string") lines.push(metaLine(theme, "ref", details.ref));
  } else if (mnemopi.state === "resolved") {
   // Mnemopi reports closed:boolean: false = no matching active fact.
   if (mnemopi.closed) {
    lines.push(statusLabel(theme, "done") + " " + theme.fg("muted", "mnemopi resolved"));
   } else {
    lines.push(statusLabel(theme, "skipped") + " " + theme.fg("muted", "no matching active fact — nothing changed"));
   }
   if (expanded && typeof details.ref === "string") lines.push(metaLine(theme, "ref", details.ref));
  } else {
   const status = mnemopi.state === "failed" ? "failed" : "pending";
   lines.push(statusLabel(theme, status) + " " + theme.fg("muted", "mnemopi " + (mnemopi.state ?? "done")));
   if (mnemopi.reason) lines.push(theme.fg("dim", summarizeLine(mnemopi.reason, 140)));
  }
  return finish();
 }

 const remote = details.remote as
  | { state?: string; reason?: string; title?: string; documentId?: string; operationId?: string; target?: string }
  | undefined;
 if (remote) {
  const state = remote.state ?? "unknown";
  if (state === "completed") {
   lines.push(statusLabel(theme, "done") + " " + theme.fg("muted", "saved & searchable"));
  } else if (state === "accepted") {
   lines.push(statusLabel(theme, "pending") + " " + theme.fg("muted", "accepted — indexing unconfirmed"));
  } else if (state === "failed") {
   lines.push(statusLabel(theme, "failed") + " " + theme.fg("muted", "not saved"));
  } else if (state === "not-configured") {
   lines.push(statusLabel(theme, "skipped") + " " + theme.fg("muted", "hindsight not configured"));
  } else if (state === "deleted") {
   lines.push(statusLabel(theme, "done") + " " + theme.fg("muted", "deleted remotely"));
  } else if (state === "not-found") {
   lines.push(statusLabel(theme, "skipped") + " " + theme.fg("muted", "already absent — nothing deleted"));
  } else if (state === "pending") {
   lines.push(statusLabel(theme, "pending") + " " + theme.fg("muted", "not deleted — retry when the save has finished"));
  } else {
   lines.push(statusLabel(theme, "pending") + " " + theme.fg("muted", "outcome unknown"));
  }
  if (details.backgroundTracking === true) lines.push(theme.fg("dim", "tracking in background; update will not start a turn"));
  if (remote.title) lines.push(metaLine(theme, "fact", remote.title));
  // Refs are expanded-only in the human view (UUID noise when collapsed);
  // they are always present in the model-facing content. The native
  // expansion hint uses the configured keybinding.
  if (typeof details.ref === "string" && expanded) {
   lines.push(metaLine(theme, "ref", details.ref));
  } else if (typeof details.ref === "string" && (state === "completed" || state === "accepted")) {
   lines.push(expandHint(theme));
  }
  if (expanded || state === "unknown" || state === "failed") {
   if (remote.operationId) lines.push(metaLine(theme, "operation", remote.operationId));
   if (remote.documentId) lines.push(metaLine(theme, "document", remote.documentId));
   if (remote.target) lines.push(metaLine(theme, "server", remote.target));
  }
  if (remote.reason) lines.push(theme.fg("dim", summarizeLine(remote.reason, 140)));
  return finish();
 }

 // Ref-only details are refusals (inactive backend, wrong digest, missing
 // fact) or unknown outcomes: render the actual result text, never green.
 return rawFallbackRow(theme, result, expanded);
}
