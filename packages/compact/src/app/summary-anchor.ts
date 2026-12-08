/** Summary pseudo-anchor (C): the compaction summary as a recall surface and pivot target. */

import type { AnchorState } from "../../../shared/src/app/navigation-types.ts";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_NAME_LIMIT, ANCHOR_SUMMARY_LIMIT, anchorFromEntry } from "../../../shared/src/app/navigation-data.ts";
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
  const summary = details.summary.slice(0, ANCHOR_SUMMARY_LIMIT);
  const anchor: AnchorState = { name, summary, targetId, synthetic: true };
  // The compaction summary is already in context; repeating it here would bill it twice per request.
  // Every reader (lists, recall, pivot) uses details.anchor, so content is only a pointer.
  const content = `Anchor: ${name} (marks the compaction summary above; read it with smart_navigation view)`;
  return { customType: ANCHOR_CUSTOM_TYPE, content, display: false, details: { anchor } };
}
