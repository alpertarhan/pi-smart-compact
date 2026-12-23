/** Summary pseudo-anchor (C): the compaction summary as a recall surface and pivot target. */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { CompactionDelta } from "../../../shared/src/app/extensions.ts";
import { BLOCK_ENGINE_ID } from "../../../shared/src/constants.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { decisionOrigin, isBlockRecord } from "../engine/block.ts";
import { RECEIPT_ENTRY } from "../ui/receipts.ts";
import type { AnchorState } from "../../../shared/src/app/navigation-types.ts";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_NAME_LIMIT, anchorFromEntry, boundedAnchorSummary } from "../../../shared/src/app/navigation-data.ts";
import { findSection } from "../domain/summary-parse.ts";

const SCRUB_RE = /[\x00-\x1f\x7f]/g;

interface SummaryAnchorSession {
  getLeafId(): string | null;
  getEntries(): unknown[];
}

interface SummaryAnchorEntry {
  customType: typeof ANCHOR_CUSTOM_TYPE;
  content: string;
  display: boolean;
  details: { anchor: AnchorState };
}

/** Walk the linked blocks, not just the endpoints: closure evidence expires after one generation. */
export function compactionDelta(branch: readonly SessionEntry[], at: number): CompactionDelta | undefined {
  const marker = branch[at];
  const anchor = anchorFromEntry(marker);
  if (!anchor?.synthetic || marker.type !== "custom_message") return;
  // Pi can defer posting the anchor until an overflow retry finishes. The captured leaf stays fixed.
  let start = at - 1;
  while (start >= 0 && branch[start].id !== anchor.targetId) {
    if (branch[start].type === "compaction") return;
    start--;
  }
  // In the TUI the apply and fallback receipts advance the leaf before the anchor is built.
  let first = branch[start];
  while (first?.type === "custom" && first.customType === RECEIPT_ENTRY) first = branch[--start];
  if (first?.type !== "compaction" || typeof first.summary !== "string" || boundedAnchorSummary(first.summary) !== anchor.summary
    || !isRecord(first.details) || first.details.engine !== BLOCK_ENGINE_ID || !isBlockRecord(first.details.block)) return;
  let previous = first.details.block;
  let baseId = first.id;
  const counts = { added: 0, updated: 0, closed: 0, reopened: 0, superseded: 0, missing: 0 };
  for (let i = at + 1; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== "compaction") continue;
    const details = entry.details;
    if (!isRecord(details) || details.engine !== BLOCK_ENGINE_ID || details.blockBaseEntryId !== baseId
      || !isBlockRecord(details.block)) return;
    const current = details.block;
    if (current.gen !== previous.gen + 1 || current.seq < previous.seq) return;
    const remaining = new Map(previous.entries.map(item => [item.id, item]));
    for (const item of current.entries) {
      const old = remaining.get(item.id);
      remaining.delete(item.id);
      if (old ? old.kind !== item.kind || old.born !== item.born : item.born !== current.gen) return;
      // A user can adopt a carried rule and revise it in the same window.
      if (old && old.origin !== item.origin && !(item.kind === "constraint" && item.origin === "user")) return;
      if (item.status !== "open") {
        if (item.closedGen !== current.gen) return;
        if (item.status === "closed") counts.closed++;
        else if (item.by) counts.superseded++;
        else return;
      } else if (!old) counts.added++;
      else if (old.status === "closed") counts.reopened++;
      else if (old.status !== "open") return;
      else if (decisionOrigin(item) !== decisionOrigin(old) || item.sourceMismatch !== old.sourceMismatch
        || (item.kind === "constraint" && item.origin === "user" && !item.ev.length !== !old.ev.length)
        || item.text !== old.text || item.rejected !== old.rejected) counts.updated++;
    }
    for (const item of remaining.values()) if (item.status === "open") counts.missing++;
    previous = current;
    baseId = entry.id;
  }
  if (baseId === first.id) return;
  return { fromGeneration: first.details.block.gen, toGeneration: previous.gen, ...counts };
}

/** The first readable sentence: headings and list markers are not names. */
function nameSource(text: string): string {
  return text.split("\n").map(line => line.trim()).find(line => line && !/^#+\s|^[-*]\s|^[|:~-]+$/.test(line))?.replace(/^[-*]\s+/, "") ?? "";
}

/**
 * The goal line of a summary. Every summary starts with the same "## Goal"
 * heading, so naming an anchor by its first line gave every compaction of a
 * session the same name and dropped the tenth.
 */
function goalLine(summary: string): string {
  return nameSource(findSection(summary, "goal")?.body ?? "");
}

function entryTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Build a synthetic anchor for a committed compaction summary.
 *
 * Best-effort bookkeeping: without a leaf, nothing is written and nothing
 * throws — callers run this inside post-apply bookkeeping that must not fail
 * the commit path. The anchor targets the post-compaction leaf so pivots land
 * on the summary boundary; `synthetic: true` lets list views keep only the
 * newest few visible. Value = recall surface + pivot target.
 *
 * A goal that repeats across compactions gets a numbered suffix, however many
 * there are: no compaction loses its recall surface.
 */
export function buildSummaryAnchor(
  sm: SummaryAnchorSession,
  details: { summary: string },
  at: { timestamp?: string } = {},
): SummaryAnchorEntry | null {
  const targetId = sm.getLeafId();
  if (!targetId) return null;
  const taken = new Set(sm.getEntries().flatMap(entry => {
    const anchor = anchorFromEntry(entry);
    return anchor ? [anchor.name] : [];
  }));
  // No goal text (a first compaction before any user direction, or a summary
  // without the section): the first readable line, else the entry time.
  const named = goalLine(details.summary) || nameSource(details.summary) || (at.timestamp ? entryTime(at.timestamp) : "");
  if (!named) return null;
  // Reserve room for the collision suffix (" · N" fits in 6 characters).
  const base = ("compaction: " + named).replace(SCRUB_RE, " ").trim().slice(0, ANCHOR_NAME_LIMIT - 6);
  let name = base;
  for (let attempt = 2; taken.has(name); attempt++) name = `${base} · ${attempt}`;
  const summary = boundedAnchorSummary(details.summary);
  const anchor: AnchorState = { name, summary, targetId, synthetic: true };
  // The compaction summary is already in context; repeating it here would bill it twice per request.
  // Every reader (lists, recall, pivot) uses details.anchor, so content is only a pointer.
  const content = `Anchor: ${name} (marks the compaction summary above; read it with smart_navigation view)`;
  return { customType: ANCHOR_CUSTOM_TYPE, content, display: false, details: { anchor } };
}
