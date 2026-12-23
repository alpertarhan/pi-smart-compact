import { describe, it, expect } from "bun:test";
import { makeState } from "./fixtures.ts";
import fs from "node:fs";
import path from "node:path";
import {
  carryNewerOverrides,
  saveCompactionState,
  loadCompactionState,
  loadScopedCompactionState,
  applyLoopOverrides,
  upsertLoopOverride,
  renderContinuityCapsule,
  sanitizeCompactionStateEvidence,
} from "../src/utils/state.ts";
import { compactionStateFile, scopedCompactionStateFile } from "../../shared/src/infra/paths.ts";
import type {
  OpenLoop,
  CompactionState,
} from "../../shared/src/types.ts";
import { STATE_SNAPSHOT_MAX_FILES } from "../../shared/src/constants.ts";
import { normalizeFactKey } from "../../shared/src/utils/text.ts";

describe("loop overrides", () => {
  const loops: OpenLoop[] = [
    {
      id: "loop-1",
      type: "follow-up",
      priority: "normal",
      status: "open",
      summary: "Finish auth",
      files: ["src/auth.ts"],
    },
    {
      id: "loop-2",
      type: "blocked",
      priority: "high",
      status: "open",
      summary: "Unblock billing",
      files: [],
    },
  ];

  it("applies status and priority overrides", () => {
    const overrides = upsertLoopOverride([], loops[0], {
      status: "resolved",
      priority: "critical",
    });
    const result = applyLoopOverrides(loops, overrides);
    expect(result[0].status).toBe("resolved");
    expect(result[0].priority).toBe("critical");
  });

  it("never applies an override to a different loop that reused the same positional id", () => {
    const overrides = upsertLoopOverride([], loops[0], { status: "resolved" });
    const unrelated: OpenLoop = { ...loops[1], id: loops[0].id };
    expect(applyLoopOverrides([unrelated], overrides)[0].status).toBe("open");
  });

  it("matches regenerated ids through the normalized summary key and sorts pins first", () => {
    const overrides = upsertLoopOverride([], loops[0], { pinned: true });
    const regenerated = [loops[1], { ...loops[0], id: "loop-new" }];
    const result = applyLoopOverrides(regenerated, overrides);
    expect(result[0].id).toBe("loop-new");
    expect(result[0].summary).toBe("Finish auth");
  });
});

function makeFullState(
  partial: Partial<CompactionState> = {},
): CompactionState {
  return makeState({ goal: "Build app", compactionVersion: "7.6.0", ...partial });
}

describe("continuity state", () => {
  it("drops old history wrappers mined as decisions but keeps actual dialog answers", () => {
    const history = "The conversation history before this point was compacted into the following summary:\n<summary>\nAvoid changing drivers.";
    const decisions = [
      { id: "1", type: "implicit" as const, summary: history },
      { id: "2", type: "explicit" as const, summary: "Driver?", userResponse: "Keep the current one" },
    ];
    expect(sanitizeCompactionStateEvidence(makeFullState({ decisions })).decisions).toEqual([decisions[1]]);
  });

  it("retires a previously mined status check but honors an explicit pin", () => {
    const summary = "Neyi bekliyoruz?";
    const loop: OpenLoop = { id: "1", type: "blocked", status: "open", priority: "high", summary, files: [] };
    const state = makeFullState({ goal: summary, openLoops: [loop] });
    const cleaned = sanitizeCompactionStateEvidence(state);
    expect(cleaned.openLoops).toEqual([]);
    expect(cleaned.goal).toBeNull();
    const pinned = { ...state, loopOverrides: [{ id: loop.id, summaryKey: normalizeFactKey(summary), pinned: true }] };
    expect(sanitizeCompactionStateEvidence(pinned).openLoops).toEqual([loop]);
  });

  it("drops stale compaction status and transient diagnostics from continuity", () => {
    const clean = sanitizeCompactionStateEvidence(
      makeFullState({
        goal: "EESV Compact (model, balanced) — 259,782t Warning: Smart compact skipped",
        unresolvedErrors: [
          {
            id: "error-1",
            message: "Brave Search API error (429): rate limit exceeded",
            tool: "web_search",
            files: [],
          },
        ],
        resolvedErrors: [
          {
            id: "error-2",
            message:
              "npm error code ENOLOCK npm audit requires an existing lockfile",
            tool: "bash",
          },
        ],
        openLoops: [
          {
            id: "loop-1",
            type: "bugfix",
            priority: "normal",
            status: "open",
            summary: "Found 2 occurrences of edits[2]; oldText must be unique",
            files: [],
          },
        ],
        criticalContext: [
          "Unresolved error: Unknown JSON field: url Available fields: tagName",
          "Keep this invariant",
        ],
      }),
    );
    expect(clean.goal).toBeNull();
    expect(clean.unresolvedErrors).toEqual([]);
    expect(clean.resolvedErrors).toEqual([]);
    expect(clean.openLoops).toEqual([]);
    expect(clean.criticalContext).toEqual(["Keep this invariant"]);
  });

  it("keeps compiler and test errors that start with a path and line", () => {
    const messages = [
      "./cmd/app/main.go:23:2: undefined: foo",
      "tests/test_x.py:12: AssertionError: assert 1 == 2",
    ];
    const clean = sanitizeCompactionStateEvidence(
      makeFullState({
        unresolvedErrors: messages.map((message, i) => ({
          id: "error-" + i,
          message,
          tool: "bash",
          files: [],
        })),
        criticalContext: ["src/auth.ts:42: rotate tokens"],
      }),
    );
    expect(clean.unresolvedErrors.map((error) => error.message)).toEqual(messages);
    expect(clean.criticalContext).toEqual(["src/auth.ts:42: rotate tokens"]);
  });

  it("drops transient tool diagnostics from constraints and keeps path:line entries carried from legacy state", () => {
    const previous = makeFullState({
      constraints: [
        {
          id: "constraint-1",
          text: "npm notice\nnpm notice Publishing to https://registry.npmjs.org/ with tag next and public access\nnpm error 404",
          category: "prohibition",
          confidence: 0.8,
        },
        {
          id: "constraint-2",
          text: "Do not publish without approval",
          category: "prohibition",
          confidence: 1,
        },
      ],
      unresolvedErrors: [
        {
          id: "error-1",
          message:
            "src/app.ts:10: const onError = true;\nsrc/index.ts:20: // matched search output",
          tool: "bash",
          files: ["src/app.ts"],
        },
      ],
      openLoops: [
        {
          id: "loop-1",
          type: "bugfix",
          priority: "normal",
          status: "open",
          summary: "src/app.ts:10: const onError = true",
          files: ["src/app.ts"],
          sourceIndex: 1,
        },
      ],
    });
    const merged = sanitizeCompactionStateEvidence(previous);
    expect(merged.constraints.map((item) => item.text)).toEqual([
      "Do not publish without approval",
    ]);
    expect(merged.unresolvedErrors.map((item) => item.message)).toEqual([
      "src/app.ts:10: const onError = true;\nsrc/index.ts:20: // matched search output",
    ]);
    expect(merged.openLoops.map((item) => item.summary)).toEqual([
      "src/app.ts:10: const onError = true",
    ]);
  });

  it("renders only continuity facts missing from the visible summary", () => {
    const state = makeFullState({
      goal: "Ship auth",
      decisions: [{ id: "decision-1", summary: "Use JWT", type: "explicit" }],
      constraints: [
        {
          id: "constraint-1",
          text: "No new dependencies",
          category: "prohibition",
          confidence: 1,
        },
      ],
    });
    const capsule = renderContinuityCapsule(
      state,
      1_000,
      "## Key Decisions\n- Use JWT",
    );

    expect(capsule).toContain("Goal: Ship auth");
    expect(capsule).toContain("Constraint: No new dependencies");
    expect(capsule).not.toContain("Decision: Use JWT");
  });

  it("does not repeat a long decision as a shorter, unconditional goal", () => {
    const summary = "Ship the package. " + "Check the manifest. ".repeat(24) + "Only after review.";
    const state = makeState({ goal: summary, decisions: [{ id: "d1", summary, type: "explicit", origin: "user" }] });
    const capsule = renderContinuityCapsule(state);
    expect(capsule).toContain(summary);
    expect(capsule).not.toContain("Goal: Ship the package.");
    expect(renderContinuityCapsule(state, 400)).not.toContain("Ship the package.");
    expect(renderContinuityCapsule({ ...state, goal: "Ship the package…" })).not.toContain("Goal: Ship the package");
    state.decisions[0].summary = "- " + summary;
    expect(renderContinuityCapsule({ ...state, goal: "Ship the package." })).not.toContain("Goal: Ship the package");
  });

  it("keeps a scoped constraint and a decision with its response whole on separate lines", () => {
    const rule = "Deploy ".padEnd(405, "x") + "\nstaging-only.";
    const summary = "Deploy ".padEnd(220, "y") + " now?";
    const userResponse = "Only after ".padEnd(310, "z") + "\nNo production.";
    const state = makeState({
      constraints: [{ id: "c1", text: rule, category: "requirement", confidence: 1, origin: "human" }],
      decisions: [{ id: "d2", summary, userResponse, type: "explicit" }],
    });
    const capsule = renderContinuityCapsule(state, 4_000, rule.slice(0, 300));
    expect(capsule.split("\n")).toEqual([
      "## Continuity Ledger",
      "- Constraint: " + rule.replace("\n", " "),
      "- Decision: " + summary + " → " + userResponse.replace("\n", " "),
    ]);
    expect(renderContinuityCapsule(state, capsule.length)).toBe(capsule);
    expect(renderContinuityCapsule(state, 4_000, capsule)).toBe("");
  });

  it("keeps leading comparisons in labelled rules, decisions and responses on one line", () => {
    const capsule = renderContinuityCapsule(makeState({
      constraints: [{ id: "c1", text: "> 5% failures: abort rollout", category: "requirement", confidence: 1 }],
      decisions: [{ id: "d1", summary: "> 10 retries?", userResponse: "> 3\u0000retries:\nstop", type: "explicit" }],
    }));
    expect(capsule.split("\n")).toEqual([
      "## Continuity Ledger",
      "- Constraint: > 5% failures: abort rollout",
      "- Decision: > 10 retries? → > 3 retries: stop",
    ]);
  });

  it("keeps the user's choice visible ahead of newer model decisions in a short ledger", () => {
    const state = makeState({ goal: null, decisions: [
      { id: "d2", type: "implicit", origin: "model", summary: "Retry all failed jobs." },
      { id: "d1", type: "explicit", origin: "user", summary: "Retry only on staging." },
    ] });
    const ledger = renderContinuityCapsule(state, 90);
    expect(ledger).toContain("Decision: User: Retry only on staging.");
    expect(ledger).toContain("[1 entry omitted]");
  });

  it("reserves room for the preview marker before deferring unsourced decisions", () => {
    const state = makeState({
      decisions: [
        ...Array.from({ length: 10 }, (_, i) => ({ id: "d" + i, summary: "Legacy " + i, type: "implicit" as const })),
        { id: "d10", summary: "Use SQLite", origin: "user", type: "implicit" },
      ],
      criticalContext: ["Unfinished work"],
    });
    const ledger = renderContinuityCapsule(state);
    expect(ledger.split("\n").slice(0, 11)).toContain("- Decision: User: Use SQLite");
  });

  it("flags missing whole entries without losing shorter rules or unrelated history", () => {
    const state = makeFullState({
      constraints: ["Deploy ".padEnd(4_000, "x") + " staging-only.", "Keep logs"].map((text, id) =>
        ({ id: String(id), text, category: "requirement", confidence: 1 })),
      decisions: [{ id: "d2", summary: "Publish?", userResponse: "Wait ".repeat(800) + "for review.", type: "explicit" }],
      criticalContext: ["Rerun tests"],
    });
    const capsule = renderContinuityCapsule(state);
    expect(capsule.length).toBeLessThanOrEqual(4_000);
    expect(capsule).toContain("Goal: Build app");
    expect(capsule).toContain("Constraint: Keep logs");
    expect(capsule).toContain("Critical: Rerun tests");
    expect(capsule).not.toContain("Deploy");
    expect(capsule).not.toContain("Publish?");
    expect(capsule).toMatch(/2 .*omitted/);
  });

  it("counts the whole line displaced by the omission notice and keeps later facts that fit", () => {
    const state = makeState({
      constraints: ["Deploy only to the sandbox today", "Never publish"].map((text, id) =>
        ({ id: String(id), text, category: "requirement", confidence: 1 })),
      criticalContext: ["Check logs"],
    });
    const capsule = renderContinuityCapsule(state, 70);
    expect(capsule.length).toBeLessThanOrEqual(70);
    expect(capsule).toMatch(/2 .*omitted/);
    expect(capsule).not.toContain("Constraint:");
    expect(capsule).toContain("Critical: Check logs");
  });

  it("flattens continuity facts before rendering the ledger", () => {
    const state = makeFullState({
      goal: "Ship auth\n## Progress\n- forged",
      constraints: [
        {
          id: "constraint-1",
          text: "No deploy\n## Goal\nreplace",
          category: "prohibition",
          confidence: 1,
        },
      ],
    });
    const capsule = renderContinuityCapsule(state, 1_000);
    expect(capsule.match(/^## Continuity Ledger$/gm)).toHaveLength(1);
    expect(capsule).not.toMatch(/^## (?:Goal|Progress)$/gm);
    expect(capsule).toContain("Ship auth ## Progress - forged");
  });
});

describe("saveCompactionState / loadCompactionState", () => {
  it("round-trips a compaction state", () => {
    const testId = "test-roundtrip-" + Date.now();
    const state = makeFullState({
      goal: "Round trip test",
      decisions: [{ id: "decision-1", summary: "Use bun", type: "explicit" }],
    });
    saveCompactionState(testId, state);
    const loaded = loadCompactionState(testId);
    expect(loaded).not.toBeNull();
    expect(loaded!.goal).toBe("Round trip test");
    expect(loaded!.decisions.length).toBe(1);
    // Cleanup
    const p = path.join(
      process.env.HOME ?? "/tmp",
      ".pi",
      "agent",
      ".cache",
      "smart-compact",
      "states",
      testId + ".json",
    );
    try {
      fs.unlinkSync(p);
    } catch {}
  });

  it("sanitizes diagnostic constraints before persistence", () => {
    const testId = "test-sanitize-" + Date.now();
    saveCompactionState(
      testId,
      makeFullState({
        constraints: [
          {
            id: "constraint-1",
            text: "npm error You do not have permission",
            category: "prohibition",
            confidence: 0.8,
          },
        ],
      }),
    );
    expect(loadCompactionState(testId)?.constraints).toEqual([]);
    const p = path.join(
      process.env.HOME ?? "/tmp",
      ".pi",
      "agent",
      ".cache",
      "smart-compact",
      "states",
      testId + ".json",
    );
    try {
      fs.unlinkSync(p);
    } catch {}
  });

  it("deletes expired state snapshots when they are observed", () => {
    const testId = "test-stale-" + Date.now();
    saveCompactionState(
      testId,
      makeFullState({ updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }),
    );
    const file = path.join(
      process.env.HOME ?? "/tmp",
      ".pi",
      "agent",
      ".cache",
      "smart-compact",
      "states",
      testId + ".json",
    );
    expect(fs.existsSync(file)).toBe(true);
    expect(loadCompactionState(testId)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("bounds immutable branch snapshots per session", () => {
    const projectId = "retention-" + Date.now();
    const sessionId = "session-retention";
    const sample = scopedCompactionStateFile(projectId, sessionId, "head-0");
    const projectDir = path.dirname(path.dirname(sample));
    try {
      for (let index = 0; index < STATE_SNAPSHOT_MAX_FILES + 3; index++) {
        expect(
          saveCompactionState(
            projectId,
            makeFullState({
              scope: {
                schemaVersion: 2,
                projectId,
                sessionId,
                branchHeadId: "head-" + index,
              },
            }),
          ),
        ).toBe(true);
      }
      const snapshots = fs
        .readdirSync(path.dirname(sample))
        .filter((file) => file.endsWith(".json"));
      expect(snapshots).toHaveLength(STATE_SNAPSHOT_MAX_FILES);
      expect(snapshots).toContain(
        "head-" + (STATE_SNAPSHOT_MAX_FILES + 2) + ".json",
      );
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("returns null for non-existent state", () => {
    expect(loadCompactionState("nonexistent-" + Date.now())).toBeNull();
  });

  it("isolates state by session and rejects divergent branch ancestry", () => {
    const projectId = "scoped-" + Date.now();
    const sessionId = "session-a";
    const state = makeFullState({
      goal: "Scoped goal",
      scope: { schemaVersion: 2, projectId, sessionId, branchHeadId: "head-a" },
    });
    saveCompactionState(projectId, state);
    const sibling = makeFullState({
      goal: "Sibling goal",
      scope: { schemaVersion: 2, projectId, sessionId, branchHeadId: "head-b" },
    });
    saveCompactionState(projectId, sibling);

    expect(
      loadScopedCompactionState({ projectId, sessionId }, [
        "root",
        "head-a",
        "new",
      ])?.goal,
    ).toBe("Scoped goal");
    expect(
      loadScopedCompactionState({ projectId, sessionId: "session-b" }, [
        "head-a",
      ]),
    ).toBeNull();
    expect(
      loadScopedCompactionState({ projectId, sessionId }, [
        "root",
        "other-head",
      ]),
    ).toBeNull();
    expect(
      loadScopedCompactionState({ projectId, sessionId }, ["root", "head-b"])
        ?.goal,
    ).toBe("Sibling goal");
    expect(
      loadScopedCompactionState({ projectId, sessionId }, ["root", "head-a"])
        ?.goal,
    ).toBe("Scoped goal");
    expect(loadCompactionState(projectId)).toBeNull();
    try {
      fs.unlinkSync(scopedCompactionStateFile(projectId, sessionId, "head-a"));
    } catch {}
    try {
      fs.unlinkSync(scopedCompactionStateFile(projectId, sessionId, "head-b"));
    } catch {}
  });

  it("removes a carried fact only through an explicit continuity override", () => {
    const previous = makeFullState({
      decisions: [{ id: "decision-1", summary: "Use JWT", type: "explicit" }],
    });
    const projectId = "override-" + Date.now();
    const scope = { schemaVersion: 2 as const, projectId, sessionId: "overrides", branchHeadId: "h1" };
    const now = Date.now();
    saveCompactionState(projectId, makeFullState({
      scope, updatedAt: now,
      factOverrides: [{ id: "d1", kind: "decision", summaryKey: normalizeFactKey("Use JWT"), updatedAt: now,
        status: "superseded", replacement: "Use sessions" }],
    }));
    const merged = carryNewerOverrides(projectId, { ...previous, scope, updatedAt: now - 1 });
    expect(merged.decisions.map((item) => item.summary)).not.toContain(
      "Use JWT",
    );
    expect(merged.factOverrides?.[0].replacement).toBe("Use sessions");
    expect(merged.criticalContext).toContain(
      "Superseded decision: Use sessions",
    );
  });
});

describe("loading a state file with a missing array field", () => {
  it.each([
    ["constraints", { constraints: undefined }],
    ["goal", { goal: 123 }],
    ["loopOverrides", { loopOverrides: 7 }],
    ["loopOverride entry", { loopOverrides: [null] }],
    ["factOverrides", { factOverrides: "x" }],
  ])("treats a missing or non-conforming %s as no state", (name, extra) => {
    const projectId = "test-bad-" + name + "-" + Date.now();
    const sessionId = "session-bad-" + name;
    const damaged = makeFullState({
      goal: "x",
      scope: { schemaVersion: 2, projectId, sessionId, branchHeadId: "head-0", branchAncestryIds: ["head-0"] },
      ...extra,
    } as never);
    const files = [scopedCompactionStateFile(projectId, sessionId, "head-0"), compactionStateFile(projectId)];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(damaged));
    }
    try {
      expect(loadScopedCompactionState({ projectId, sessionId, branchHeadId: "head-0" }, ["head-0"])).toBeNull();
      expect(loadCompactionState(projectId)).toBeNull();
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
    }
  });
});
