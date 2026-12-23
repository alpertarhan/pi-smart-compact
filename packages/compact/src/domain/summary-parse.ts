/**
 * Markdown ↔ CanonicalSummary parser.
 *
 * One structural parse: H1/H2 headings and recognized canonical H3 headings
 * start sections. Unknown H3 headings remain in their parent body so Progress
 * subsections retain their structure. `findSection(summary, "goal")` lets the
 * classifier handle aliases.
 *
 * Duplicate recognized kinds are merged at their first position with exact
 * duplicate body lines removed. Unknown sections remain independent.
 */

import { classifyHeading } from "../../../shared/src/domain/summary-schema.ts";
import type { BlockOrigin } from "../../../shared/src/types.ts";
import type {
	CanonicalSummary,
	Section,
	SectionKind,
} from "../../../shared/src/domain/summary-schema.ts";

/** H1/H2 always start sections; H3 starts one only when its kind is recognized. */
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;

export function decisionSource(origin: BlockOrigin | undefined): string {
	switch (origin) {
		case "user": return "User: ";
		case "model": return "Model: ";
		case "peer": return "Peer: ";
		case "observed": return "Observed: ";
		default: return "";
	}
}

/** A period or ellipsis added by the reducer must not hide a missing condition. */
export function directiveKey(text: string): string {
	return inlineEvidence(text).toLowerCase()
		.replace(/^(?:(?:#{1,6}|[-*+>]|\d+[.)])\s+)+/u, "")
		.replace(/[.!?…。！？]+$/u, "").trimEnd();
}

/** After a label, Markdown markers can be meaningful operators (e.g. "> 5%"). */
function inlineEvidence(value: string): string {
	return value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export const RESPONSE_SEPARATOR = " → ";

export function labelledEvidence(value: string, response = "", source = ""): string {
	const text = inlineEvidence(value);
	const answer = inlineEvidence(response);
	return (text ? source + text : "") + (answer ? RESPONSE_SEPARATOR + answer : "");
}

/** Collapse untrusted extracted evidence to one Markdown-safe line. */
export function summaryEvidenceLine(value: string, maxLength: number): string {
	const line = inlineEvidence(value).replace(/^(?:(?:#{1,6}|[-*+]|>)\s+)+/, "");
	if (line.length <= maxLength) return line;
	return cutBeforeSplitPath(line, maxLength).trim();
}

/** Same character class the file-reference scanner treats as one token. */
const PATH_TOKEN_CHAR_RE = /[\w./-]/;

/**
 * Cut at `max` without splitting a path-like token. A cut through
 * `openclaw.json` yields `openclaw.js`: a file that never existed, which a
 * later reader would look for. The
 * kept text ends at the last separator inside the split token (a true
 * directory prefix, which the scanner does not read as a file) or before the
 * token. The result stays a prefix of every longer rendering of the same
 * text, so needle checks built from shorter cuts keep matching. Only when
 * backing off would leave nothing does the hard cut stand.
 */
function cutBeforeSplitPath(line: string, max: number): string {
	const kept = line.slice(0, max);
	if (!PATH_TOKEN_CHAR_RE.test(line[max] ?? "") || !PATH_TOKEN_CHAR_RE.test(kept.slice(-1))) {
		return kept;
	}
	const tokenStart = kept.search(/[\w./-]+$/);
	const token = kept.slice(tokenStart) + (line.slice(max).match(/^[\w./-]*/)?.[0] ?? "");
	if (!/[./]/.test(token)) return kept;
	const lastSlash = kept.lastIndexOf("/");
	const cut = lastSlash >= tokenStart ? lastSlash + 1 : tokenStart;
	return cut > 0 ? kept.slice(0, cut) : kept;
}

function mergeBodies(first: string, second: string): string {
	const seen = new Set<string>();
	return [first, second]
		.filter(Boolean)
		.flatMap((body) => body.split("\n"))
		.filter((line) => (seen.has(line) ? false : (seen.add(line), true)))
		.join("\n")
		.trim();
}

export function parseSummary(markdown: string): CanonicalSummary {
	const sections: Section[] = [];
	const lines = markdown.split(/\r?\n/);
	let currentHeading = "";
	let currentKind: SectionKind = "unknown";
	let bodyLines: string[] = [];
	let fence: { marker: "`" | "~"; length: number } | null = null;
	let started = false;

	const flush = () => {
		if (!started) return;
		const body = bodyLines.join("\n").trim();
		const existing =
			currentKind === "unknown"
				? undefined
				: sections.find((s) => s.kind === currentKind);
		if (existing) existing.body = mergeBodies(existing.body, body);
		else
			sections.push({
				kind: currentKind,
				heading: currentHeading.trim(),
				body,
			});
	};

	for (const line of lines) {
		const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
		if (fenceMatch) {
			const marker = fenceMatch[1][0] as "`" | "~";
			const markerLength = fenceMatch[1].length;
			if (!fence) {
				fence = { marker, length: markerLength };
			} else if (
				marker === fence.marker &&
				markerLength >= fence.length &&
				!fenceMatch[2].trim()
			) {
				fence = null;
			}
			if (started) bodyLines.push(line);
			continue;
		}
		if (!fence) {
			const heading = line.match(HEADING_RE);
			if (heading) {
				const kind = classifyHeading(heading[2]);
				if (heading[1].length <= 2 || kind !== "unknown") {
					flush();
					// Normalize heading depth while preserving the model's label.
					currentHeading = "## " + heading[2].trim();
					currentKind = kind;
					bodyLines = [];
					started = true;
					continue;
				}
			}
		}
		if (started) bodyLines.push(line);
	}
	flush();

	return { sections };
}

/** Find the first section matching the requested kind. */
export function findSection(
	summary: CanonicalSummary | string,
	kind: SectionKind,
): Section | undefined {
	const parsed = typeof summary === "string" ? parseSummary(summary) : summary;
	return parsed.sections.find((s) => s.kind === kind);
}
