// Summary pseudo-anchor (C): after a Smart Compact compaction commits, the
// summary becomes a synthetic anchor — a recall surface and pivot target for
// the post-compaction branch. In-session lists keep only the newest two
// synthetic anchors visible (older ones stay as data); cross-session lineage
// recall shows all of them, which is the handoff value.
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_SUMMARY_LIMIT, anchorFromEntry, boundedAnchorSummary, getAnchors, listAnchors } from "../../shared/src/app/navigation-data.ts";
import { buildSummaryAnchor, compactionDelta } from "../src/app/summary-anchor.ts";
import { emptyBlock } from "../src/engine/block.ts";

/** Apply the built entry through the writable session manager, like index.ts does via sendMessage. */
function appendSummaryAnchor(sm: SessionManager, details: { summary: string }): void {
  const entry = buildSummaryAnchor(sm, details);
  if (!entry) return;
  sm.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details);
}

function seeded(): SessionManager {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: "Work on the parser", timestamp: 1 });
  return sm;
}

describe("buildSummaryAnchor", () => {
  it("writes a synthetic anchor at the current leaf", () => {
    const sm = seeded();
    const leafBefore = sm.getLeafId();
    expect(leafBefore).toBeTruthy();
    appendSummaryAnchor(sm, { summary: "Parser work done.\n- details follow" });
    const record = getAnchors(sm).at(-1)!;
    expect(record.data.synthetic).toBe(true);
    expect(record.data.name.startsWith("compaction:")).toBe(true);
    expect(record.data.summary).toContain("Parser work done.");
    expect(record.data.targetId).toBe(leafBefore!);
    expect(record.onBranch).toBe(true);
    expect(anchorFromEntry(sm.getEntries().at(-1)!)?.synthetic).toBe(true);
  });

  it("names the anchor after the goal line, not the section heading", () => {
    const sm = seeded();
    appendSummaryAnchor(sm, { summary: "## Goal\nFix the parser before the release\n\n## Constraints & Preferences\n- Never push to main.\n" });
    expect(getAnchors(sm).at(-1)!.data.name).toBe("compaction: Fix the parser before the release");
  });

  it("names each compaction of a session differently", () => {
    const sm = seeded();
    appendSummaryAnchor(sm, { summary: "## Goal\nFix the parser\n" });
    appendSummaryAnchor(sm, { summary: "## Goal\nShip the release\n" });
    const names = getAnchors(sm).filter(record => record.data.synthetic).map(record => record.data.name);
    expect(names).toEqual(["compaction: Fix the parser", "compaction: Ship the release"]);
  });

  it("still writes an anchor for the tenth compaction with the same goal", () => {
    const sm = seeded();
    for (let n = 0; n < 12; n++) appendSummaryAnchor(sm, { summary: "## Goal\nSame goal\n" });
    const synthetic = getAnchors(sm).filter(record => record.data.synthetic);
    expect(synthetic).toHaveLength(12);
    expect(new Set(synthetic.map(record => record.data.name)).size).toBe(12);
  });

  it("uses the entry time as the name when the summary has no goal", () => {
    const sm = seeded();
    const entry = buildSummaryAnchor(sm, { summary: "## Constraints & Preferences\n- Keep it small.\n" }, { timestamp: "2026-12-10T09:30:00.000Z" })!;
    expect(entry.details.anchor.name).toBe("compaction: 2026-12-10 09:30");
  });

  it("keeps the summary in details only, so the model context does not carry it twice", () => {
    const sm = seeded();
    const entry = buildSummaryAnchor(sm, { summary: "Parser work done.\n- details follow" })!;
    expect(entry.content).toContain(entry.details.anchor.name);
    expect(entry.content).not.toContain("details follow");
    expect(entry.details.anchor.summary).toContain("details follow");
  });

  it("keeps names within 120 printable characters", () => {
    const sm = seeded();
    appendSummaryAnchor(sm, { summary: "L".repeat(300) });
    const record = getAnchors(sm).at(-1)!;
    expect(record.data.name.length).toBeLessThanOrEqual(120);
    expect(record.data.name).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it("caps the stored summary at the anchor summary limit", () => {
    const sm = seeded();
    appendSummaryAnchor(sm, { summary: "S".repeat(20_000) });
    const record = getAnchors(sm).at(-1)!;
    expect(record.data.summary.length).toBeLessThanOrEqual(12_000);
  });

  it("omits a whole decision when the anchor limit would remove its condition", () => {
    const sm = seeded();
    const permission = "\n- User: You may publish.";
    const prefix = "## Goal\nVerify release\n\n## Key Decisions\n- Model: Test first. [d1]".padEnd(ANCHOR_SUMMARY_LIMIT - permission.length);
    appendSummaryAnchor(sm, { summary: prefix + permission + " Only to staging. [d2]" });
    const { summary } = getAnchors(sm).at(-1)!.data;
    expect(summary.length).toBeLessThanOrEqual(ANCHOR_SUMMARY_LIMIT);
    expect(summary.includes("You may publish.")).toBe(false);
    expect(summary).toEndWith("Test first. [d1]\n[truncated]");
  });

  it("keeps multiline constraints together even when a continuation looks like a bullet", () => {
    const sm = seeded();
    const prefix = "## Goal\nVerify release\n\n## Constraints & Preferences\n- Keep the logs. [c1]";
    const rule = "\n- You may publish.\n- Only to staging. " + "More detail. ".repeat(1_000) + "[c2]";
    appendSummaryAnchor(sm, { summary: prefix + rule });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe(prefix + "\n[truncated]");
  });

  it("ignores an embedded Progress heading until the constraint ends", () => {
    const sm = seeded();
    const prefix = "## Goal\nVerify\n\n## Constraints & Preferences\n- Keep logs. [c8]";
    const permission = " You may publish.\n## Progress\n";
    const start = (prefix + "\n- ").padEnd(ANCHOR_SUMMARY_LIMIT - 20 - permission.length, "x");
    const summary = start + permission + "Only to QA. [c9]\n\n## Progress\n### Done\n- Finished.";
    appendSummaryAnchor(sm, { summary });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe(prefix + "\n[truncated]");
  });

  it.each(["Only to QA.", "- Only to QA."])("does not cut an older rule before a continuation: %s", continuation => {
    const sm = seeded();
    const prefix = "## Goal\nCheck\n\n## Constraints & Preferences\n- Keep logs. [c1]";
    const end = "You may publish; see [c3]\n" + continuation + " [c9]";
    const start = (prefix + "\n- ").padEnd(ANCHOR_SUMMARY_LIMIT - end.length, "x");
    appendSummaryAnchor(sm, { summary: start + end + "\n\n## Progress\n### Done\n- Done." });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe(prefix + "\n[truncated]");
  });

  it("does not split a legacy rule at an embedded id before several bullet continuations", () => {
    const sm = seeded();
    const prefix = "## Goal\nCheck\n\n## Constraints & Preferences\n- Keep logs. [c1]";
    const end = "You may publish; see [c3]\n";
    const start = (prefix + "\n- ").padEnd(ANCHOR_SUMMARY_LIMIT - end.length - 40, "x");
    appendSummaryAnchor(sm, { summary: start + end + "- Confirm approvals before publication.\n- Only to QA. [c9]\n\n## Progress\nDone" });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe(prefix + "\n[truncated]");
  });

  it.each(["- See checklist.", "- See release note [c4]"])("does not cut a mixed legacy continuation after %s", continuation => {
    const head = "## Constraints & Preferences\n- Publish now. [c7]";
    const body = head + "\n" + continuation + "\nOnly on QA. [c1]\n\n## Progress\n### Done";
    for (const extra of [12, continuation.length + 13]) {
      expect(boundedAnchorSummary(body, head.length + extra)).not.toContain("Publish now.");
    }
  });

  it("keeps ambiguous legacy bullet runs intact through intervening plain lines", () => {
    for (const extra of ["", "\n- See release note [c4]"]) {
      const head = "## Constraints & Preferences\n- Publish now. [c7]" + extra;
      const body = head + "\n- See checklist.\nConfirm approvals first.\nScope is defined in [c4]\nOnly on QA. [c1]\n\n## Progress";
      for (let limit = head.length; limit < body.indexOf("\n\n## Progress"); limit++) {
        expect(boundedAnchorSummary(body, limit)).not.toContain("Publish now.");
      }
    }
  });

  it("does not mistake a long continuation at the cut for the last line of a rule", () => {
    const head = "## Constraints & Preferences\n- Publish now. [c7]";
    const body = head + "\n- See checklist.\n" + "Confirm approvals first. ".repeat(12)
      + "\nScope is defined in [c4]\nOnly on QA. [c1]";
    for (const extra of [40, 100, 200]) {
      expect(boundedAnchorSummary(body, head.length + extra)).not.toContain("Publish now.");
    }
  });

  it("keeps a complete section when the next heading exceeds the remaining space", () => {
    const sm = seeded();
    const prefix = "## Goal\nCheck\n\n## Constraints & Preferences\n- Keep logs. [c1]\n\n## Progress\n### Done\n- Done.";
    const progress = prefix.padEnd(ANCHOR_SUMMARY_LIMIT - 16, "x");
    appendSummaryAnchor(sm, { summary: progress + "\n\n## Key Decisions\n- Model: Verify. [d1]" });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe(progress + "\n[truncated]");
  });

  it("does not parse arbitrary Markdown as a rendered summary", () => {
    const sm = seeded();
    const summary = "## Notes\n- You may publish. [c3]\n## Scope\n" + "Check first. ".repeat(930) + "Only to staging.";
    appendSummaryAnchor(sm, { summary });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe("[truncated]");
  });

  it("does not split adjacent bullets in unstructured summary text", () => {
    const sm = seeded();
    const summary = "Release notes\n- You may publish.\n- " + "Check first. ".repeat(930) + "Only to staging.";
    appendSummaryAnchor(sm, { summary });
    expect(getAnchors(sm).at(-1)!.data.summary).toBe("[truncated]");
  });

  it("suffixes a duplicate name instead of dropping or overwriting the anchor", () => {
    const sm = seeded();
    appendSummaryAnchor(sm, { summary: "Same summary." });
    const before = getAnchors(sm).length;
    expect(() => appendSummaryAnchor(sm, { summary: "Same summary." })).not.toThrow();
    expect(getAnchors(sm).length).toBe(before + 1);
    expect(getAnchors(sm).at(-1)!.data.name).toBe("compaction: Same summary. \u00b7 2");
  });

  it("does nothing without completed history", () => {
    const sm = SessionManager.inMemory();
    expect(() => appendSummaryAnchor(sm, { summary: "Orphan." })).not.toThrow();
    expect(getAnchors(sm)).toHaveLength(0);
  });
});

describe("linked compaction changes", () => {
  const prior = { text: "Keep it local.", ev: [], gen: 1, born: 1 };
  const issue = { ...prior, id: "i1", kind: "issue", status: "closed", origin: "observed", closedGen: 1 };
  const peer = { ...prior, id: "c2", kind: "constraint", status: "open", origin: "peer" };
  const added = { ...issue, id: "i3", gen: 2, born: 2, status: "open", closedGen: undefined };
  const delta = (entries: unknown[], previous: unknown[] = [issue, peer]) => {
    const sm = seeded();
    const root = sm.getLeafId()!;
    const block = { ...emptyBlock(), gen: 1, seq: 3, entries: previous };
    const first = sm.appendCompaction("before", root, 1_000, { engine: "block/1", block });
    appendSummaryAnchor(sm, { summary: "before" });
    const at = sm.getBranch().length - 1;
    sm.appendCompaction("after", root, 1_000, { engine: "block/1", blockBaseEntryId: first,
      block: { ...block, gen: 2, seq: 5, entries } });
    return compactionDelta(sm.getBranch(), at);
  };

  it("counts lost, contradicted and restored proof, not an unchanged repeat", () => {
    const verified = { ...prior, kind: "decision", id: "d1", origin: "user", status: "open", ev: ["m1"], wholeTurnId: "m1" };
    const missing = { ...verified, ev: [], wholeTurnId: undefined };
    const withheld = { ...missing, sourceMismatch: true };
    expect(delta([missing], [verified])?.updated).toBe(1);
    expect(delta([withheld], [missing])?.updated).toBe(1);
    expect(delta([verified], [withheld])?.updated).toBe(1);
    expect(delta([{ ...verified, ev: ["m1", "m2"], wholeTurnId: "m2" }], [verified])?.updated).toBe(0);
  });

  it("counts gaining or losing rule evidence, not a repeated citation", () => {
    const rule = { ...peer, origin: "user" };
    const sourced = { ...rule, ev: ["u1"] };
    expect(delta([sourced], [rule])?.updated).toBe(1);
    expect(delta([rule], [sourced])?.updated).toBe(1);
    expect(delta([{ ...sourced, ev: ["u1", "u2"] }], [sourced])?.updated).toBe(0);
  });

  it("counts the user's adoption of a peer rule without hiding new work", () => {
    expect(delta([{ ...peer, gen: 2, origin: "user" }, added])).toMatchObject({ updated: 1, added: 1 });
  });

  it("counts adoption and a later user correction in one window as one changed rule", () => {
    expect(delta([{ ...peer, gen: 2, origin: "user", text: "Use the hosted service instead." }, added]))
      .toMatchObject({ updated: 1, added: 1 });
  });

  it("counts explicit tombstones even when the entry was also born in that window", () => {
    const replaced = { ...added, status: "superseded", closedGen: 2, by: "i4" };
    const replacement = { ...added, id: "i4" };
    expect(delta([peer, replaced, replacement])).toMatchObject({ superseded: 1, added: 1 });
  });

  it("counts an explicit supersession after a closed issue recurs in the same window", () => {
    expect(delta([{ ...issue, gen: 2, status: "superseded", closedGen: 2, by: "i3" }, peer, added]))
      .toMatchObject({ reopened: 0, superseded: 1, added: 1 });
  });
});

describe("synthetic anchor visibility budget", () => {
  it("keeps only the newest two synthetic anchors in lists; user anchors always show", () => {
    const sm = seeded();
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "Anchor: user-a\n\nuser anchor", true,
      { anchor: { name: "user-a", summary: "user anchor", targetId: sm.getLeafId()! } });
    appendSummaryAnchor(sm, { summary: "First compaction." });
    appendSummaryAnchor(sm, { summary: "Second compaction." });
    appendSummaryAnchor(sm, { summary: "Third compaction." });
    const names = listAnchors(sm).anchors.map(record => record.data.name);
    expect(names).toContain("user-a");
    expect(names).toContain("compaction: Third compaction.");
    expect(names).toContain("compaction: Second compaction.");
    expect(names).not.toContain("compaction: First compaction.");
  });

  it("keeps older synthetic anchors as data even when hidden from lists", () => {
    const sm = seeded();
    for (const summary of ["One.", "Two.", "Three."]) appendSummaryAnchor(sm, { summary });
    const synthetic = getAnchors(sm).filter(record => record.data.synthetic);
    expect(synthetic).toHaveLength(3);
  });
});
