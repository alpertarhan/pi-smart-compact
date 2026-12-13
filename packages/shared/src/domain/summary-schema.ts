/** Section names used by readers of current and older Markdown handoffs. */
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
  return "unknown";
}
