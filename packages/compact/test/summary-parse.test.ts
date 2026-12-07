/**
 * Canonical summary parser.
 *
 * Goal: make sure `parseSummary` / `findSection` / `upsertSection` survive the
 * formatting drift that LLMs introduce, and that round-tripping through
 * `renderSummary` doesn't reorder canonical sections.
 */
import { describe, it, expect } from "bun:test";
import { parseSummary, findSection, upsertSection, appendToSection, renderSummary, summaryEvidenceLine } from "../src/domain/summary-parse.ts";
import { extractFileRefs } from "../src/utils/file-ref-detect.ts";
import type { SectionPlacement } from "../src/domain/summary-parse.ts";

describe("parseSummary", () => {
  it("classifies common section variants", () => {
    const md = "## Goal\nA\n## Constraints & Preferences\nB\n## Progress\nC\n## Key Decisions\nD\n## Files Modified\n- a.ts\n## Files Read\n- b.ts\n## Next Steps\n1. n\n## Critical Context\n- ctx\n## Topics Covered\n- t\n";
    const parsed = parseSummary(md);
    expect(parsed.sections.map(s => s.kind)).toEqual([
      "goal", "constraints", "progress", "decisions", "files-modified",
      "files-read", "next-steps", "critical-context", "topics",
    ]);
  });

  it("starts sections for H1/H2 and merges recognized aliases", () => {
    const parsed = parseSummary("# Goal\nA\n## Goals\nB\n## Done\nC\n");
    expect(parsed.sections.map(s => s.kind)).toEqual(["goal", "unknown"]);
    expect(parsed.sections[0].body).toBe("A\nB");
  });

  it("starts recognized H3 sections, including an H3-only summary", () => {
    const parsed = parseSummary("### Goal\nBuild it\n### Critical Context\n- Keep this\n### Next Steps\n1. Test it\n");
    expect(parsed.sections.map(s => s.kind)).toEqual(["goal", "critical-context", "next-steps"]);
    expect(findSection(parsed, "goal")?.body).toBe("Build it");
  });

  it("keeps unknown H3 progress subsections inside the parent body", () => {
    const md = "## Progress\n### Done\n- a\n### In Progress\n- b\n### Blocked\n- c\n## Files Modified\n- f.ts\n";
    const parsed = parseSummary(md);
    expect(parsed.sections.map(s => s.kind)).toEqual(["progress", "files-modified"]);
    expect(parsed.sections[0].body).toBe("### Done\n- a\n### In Progress\n- b\n### Blocked\n- c");
  });

  it("merges duplicate canonical kinds, dedupes exact lines, and keeps unknown sections separate", () => {
    const parsed = parseSummary("## Goal\nShared\n- first\n## Custom\none\n### Goal\nShared\n- second\n## Custom\ntwo\n");
    expect(parsed.sections.map(s => s.kind)).toEqual(["goal", "unknown", "unknown"]);
    expect(parsed.sections[0].body).toBe("Shared\n- first\n- second");
    expect(parsed.sections[1].body).toBe("one");
    expect(parsed.sections[2].body).toBe("two");
  });

  it("treats unrelated H1/H2 headings as unknown sections", () => {
    const parsed = parseSummary("## Some Other Heading\nbody");
    expect(parsed.sections[0].kind).toBe("unknown");
  });
  it("treats headings inside fenced code as section body text", () => {
    const parsed = parseSummary(
      "## Goal\nPreserve parser evidence\n```md\n## Progress\n- not a real section\n```\n## Progress\n- real progress\n",
    );
    expect(parsed.sections.map(section => section.kind)).toEqual(["goal", "progress"]);
    expect(findSection(parsed, "goal")?.body).toContain("## Progress");
    expect(findSection(parsed, "progress")?.body).toBe("- real progress");
  });

});

describe("findSection", () => {
  it("finds by kind without case sensitivity", () => {
    // Canonical classifier lowercases the heading text, so `## goal` and
    // `## GOAL` both resolve to kind=goal. This is the contract that lets
    // verification stop caring about LLM capitalization drift.
    const md = "## goal\nfoo\n";
    expect(findSection(md, "goal")).toBeDefined();
    expect(findSection(md, "goal")?.body).toBe("foo");
  });
});

describe("upsertSection", () => {
  it("replaces an existing section in-place", () => {
    const parsed = parseSummary("## Goal\nold\n## Next Steps\n1. x\n");
    const next = upsertSection(parsed, "goal", "new");
    expect(findSection(next, "goal")?.body).toBe("new");
    expect(next.sections[0].kind).toBe("goal");
    expect(next.sections[1].kind).toBe("next-steps");
  });

  it("inserts before an anchor when adding a new section", () => {
    const parsed = parseSummary("## Goal\ng\n## Next Steps\n1. n\n");
    const next = upsertSection(parsed, "open-loops", "- loop", "next-steps");
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "open-loops", "next-steps"]);
  });

  it("appends when the anchor is missing", () => {
    const parsed = parseSummary("## Goal\ng\n");
    const next = upsertSection(parsed, "open-loops", "- loop", "next-steps");
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "open-loops"]);
  });

  it("inserts after an anchor when placement.after is given", () => {
    const parsed = parseSummary("## Goal\ng\n## Open Loops\n- loop\n## Next Steps\n1. n\n");
    const next = upsertSection(parsed, "changes", "- delta", { after: "open-loops" });
    // Order must be: Goal, Open Loops, Changes, Next Steps — changes sits
    // directly behind Open Loops, not appended after Next Steps.
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "open-loops", "changes", "next-steps"]);
  });

  it("inserts before an anchor when placement.before is given", () => {
    const parsed = parseSummary("## Goal\ng\n## Next Steps\n1. n\n");
    const next = upsertSection(parsed, "changes", "- delta", { before: "next-steps" });
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "changes", "next-steps"]);
  });

  it("falls back to append when neither placement anchor exists", () => {
    const parsed = parseSummary("## Goal\ng\n");
    const next = upsertSection(parsed, "changes", "- delta", { after: "open-loops" });
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "changes"]);
  });

  it("treats a bare SectionKind as the legacy positional `before` arg", () => {
    const parsed = parseSummary("## Goal\ng\n## Next Steps\n1. n\n");
    const next = upsertSection(parsed, "open-loops", "- loop", "next-steps");
    expect(next.sections.map(s => s.kind)).toEqual(["goal", "open-loops", "next-steps"]);
  });
});

describe("appendToSection", () => {
  it("appends to an existing section body", () => {
    const parsed = parseSummary("## Files Modified\n- a.ts\n");
    const next = appendToSection(parsed, "files-modified", "- b.ts");
    expect(findSection(next, "files-modified")?.body).toContain("a.ts");
    expect(findSection(next, "files-modified")?.body).toContain("b.ts");
  });

  it("creates the section when missing", () => {
    const parsed = parseSummary("## Goal\ng\n");
    const next = appendToSection(parsed, "critical-context", "- ctx");
    expect(findSection(next, "critical-context")?.body).toBe("- ctx");
  });
});

describe("renderSummary", () => {
  it("preserves heading text by default to keep markdown close to LLM output", () => {
    // H1 stays H1-ish (we emit `## ` prefix on the originally captured label
    // text), but capitalization/spacing of the label is preserved.
    const parsed = parseSummary("# goal\nA\n## NEXT STEPS\nB\n");
    const rendered = renderSummary(parsed);
    expect(rendered).toContain("## goal");
    expect(rendered).toContain("## NEXT STEPS");
  });

  it("normalizes recognized headings when canonicalHeadings is enabled", () => {
    const parsed = parseSummary("# goal\nA\n## NEXT STEPS\nB\n");
    const rendered = renderSummary(parsed, { canonicalHeadings: true });
    expect(rendered).toContain("## Goal");
    expect(rendered).toContain("## Next Steps");
  });

  it("round-trips H3-only summaries deterministically", () => {
    const once = renderSummary(parseSummary("### Goal\nA\n### Next Steps\n- B\n"));
    expect(renderSummary(parseSummary(once))).toBe(once);
  });
});

describe("summaryEvidenceLine", () => {
	// Recorded (hollow-gecko session, 10.1.x): the delta section cut this loop
	// summary at 60 characters, landing inside `.json`, and the summary then
	// carried `OPENCLAW_HOME/.openclaw/openclaw.js`, a file that never
	// existed. The verifier flagged it as fabricated, correctly.
	const message = "No change Config valid: $OPENCLAW_HOME/.openclaw/openclaw.json Command timed out after 180 seconds";

	it("never manufactures a file by cutting through a path token", () => {
		for (const max of [30, 45, 49, 50, 51, 55, 60, 62]) {
			const line = summaryEvidenceLine(message, max);
			expect(line.length).toBeLessThanOrEqual(max);
			// Either the whole file name survives or none of it does.
			expect(extractFileRefs(line).every((ref) => ref.endsWith("openclaw.json"))).toBe(true);
			expect(/openclaw\.js\b/.test(line)).toBe(false);
			// Shorter cuts stay prefixes of longer renderings, so needle checks
			// built from them keep matching the rendered line.
			expect(summaryEvidenceLine(message, 150)).toContain(line);
		}
		expect(summaryEvidenceLine(message, 60)).toBe("No change Config valid: $OPENCLAW_HOME/.openclaw/");
		expect(extractFileRefs(summaryEvidenceLine(message, 100))).toEqual(["OPENCLAW_HOME/.openclaw/openclaw.json"]);
	});

	it("backs off to the token start when the split path has no separator in the kept part", () => {
		expect(summaryEvidenceLine("see openclaw.json for details", 15)).toBe("see");
		expect(summaryEvidenceLine("see openclaw.json for details", 17)).toBe("see openclaw.json");
	});

	it("leaves split plain words and short lines alone", () => {
		expect(summaryEvidenceLine("Install failed at step three now", 26)).toBe("Install failed at step thr");
		expect(summaryEvidenceLine("Install failed at step three now", 200)).toBe("Install failed at step three now");
		// Only a path-like token with nothing before it keeps the hard cut.
		expect(summaryEvidenceLine("averyveryverylongfilenamewithoutanyslashes.json", 20)).toBe("averyveryverylongfil");
	});
});

describe("CRLF fences", () => {
	const inner = "## Goal\nAudit\n## Progress\n```text\n## Files Modified\ndemo.ts\n```\n## Critical Context\n- Stable";

	it("keeps headings inside a fence as body text with CRLF line endings", () => {
		const kinds = (md: string) => parseSummary(md).sections.map((s) => s.kind);
		expect(kinds(inner.replace(/\n/g, "\r\n"))).toEqual(kinds(inner));
		expect(kinds(inner)).toEqual(["goal", "progress", "critical-context"]);
	});
});
