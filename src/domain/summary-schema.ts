/**
 * Canonical summary schema.
 *
 * The summary that smart-compact produces is consumed by humans (in the result
 * screen and `Pending Compaction` banner) but also re-parsed downstream by the
 * verification phase and by the delta extractor.
 *
 * It is a tiny canonical representation: a discriminated `Section` array with
 * a `kind` tag. Markdown stays the human/LLM interface, but every check runs
 * on the parsed `CanonicalSummary` ("does a section with kind=goal exist?"),
 * not on lowercased markdown, so heading variants and reordering cannot cause
 * phantom gaps.
 *
 * We do not try to parse the body of every section into structured fields
 * here. Body text remains free-form so the LLM can express nuance. Specific
 * sections (`progress`, `files-modified`, etc.) have their bodies inspected
 * by helpers in `summary-parse.ts` when the verification logic needs to look
 * deeper.
 */

import {
  SECTION_GOAL, SECTION_CONSTRAINTS, SECTION_PROGRESS, SECTION_DECISIONS,
  SECTION_FILES_MODIFIED, SECTION_FILES_READ, SECTION_FILES_DELETED, SECTION_NEXT_STEPS,
  SECTION_CRITICAL_CONTEXT, SECTION_TOPICS, SECTION_OPEN_LOOPS, SECTION_CHANGES,
} from "../constants.ts";

export type SectionKind =
  | "goal"
  | "constraints"
  | "progress"
  | "decisions"
  | "files-modified"
  | "files-read"
  | "files-deleted"
  | "next-steps"
  | "critical-context"
  | "topics"
  | "open-loops"
  | "changes"
  | "verification-note"
  | "unknown";

export interface Section {
  kind: SectionKind;
  /** Parsed heading with normalized H2 depth; the user-facing label is preserved. */
  heading: string;
  /** Body of the section, leading/trailing whitespace trimmed. */
  body: string;
}

export interface CanonicalSummary {
  sections: Section[];
}

/**
 * Map a free-form heading text to a known `SectionKind`. We match generously
 * because LLMs reshape capitalization and punctuation: `## Goal`, `# Goal`,
 * `Goals:`, `## GOAL` should all resolve to `goal`.
 */
export function classifyHeading(raw: string): SectionKind {
  const text = raw.replace(/^#+\s*/, "").replace(/[:\s]+$/, "").trim().toLowerCase();
  if (!text) return "unknown";
  if (text === "goal" || text === "goals" || text === "objective" || text === "objectives") return "goal";
  if (text.startsWith("constraint") || text.includes("preference")) return "constraints";
  if (text === "progress" || text === "status") return "progress";
  if (text.includes("key decision") || text === "decisions") return "decisions";
  if (text.includes("file") && text.includes("modif")) return "files-modified";
  if (text.includes("file") && (text.includes("read") || text.includes("viewed"))) return "files-read";
  if (text.includes("file") && (text.includes("delet") || text.includes("remov"))) return "files-deleted";
  if (text.includes("next step") || text === "next actions") return "next-steps";
  if (text.includes("critical context") || text === "important context") return "critical-context";
  if (text === "topics" || text.includes("topics covered")) return "topics";
  if (text.includes("open loop") || text.includes("unresolved")) return "open-loops";
  if (text.includes("changes since") || text === "changes") return "changes";
  if (text.includes("verification")) return "verification-note";
  return "unknown";
}

/** Canonical heading text used when synthesizing a missing section. */
export function canonicalHeading(kind: SectionKind): string {
  return CANONICAL_HEADINGS[kind] ?? "## Section";
}

const CANONICAL_HEADINGS: Record<SectionKind, string> = {
  goal: SECTION_GOAL,
  constraints: SECTION_CONSTRAINTS,
  progress: SECTION_PROGRESS,
  decisions: SECTION_DECISIONS,
  "files-modified": SECTION_FILES_MODIFIED,
  "files-read": SECTION_FILES_READ,
  "files-deleted": SECTION_FILES_DELETED,
  "next-steps": SECTION_NEXT_STEPS,
  "critical-context": SECTION_CRITICAL_CONTEXT,
  topics: SECTION_TOPICS,
  "open-loops": SECTION_OPEN_LOOPS,
  changes: SECTION_CHANGES,
  "verification-note": "## Verification Note",
  unknown: "## Section",
};
