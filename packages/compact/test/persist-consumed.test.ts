/**
 * C1 regression: durable state (project fingerprint + compaction state) must
 * be persisted only after the host emits the correlated session_compact.
 * session_before_compact stages the payload; persistAppliedState is the shared
 * confirmed-apply commit point for manual, auto, and tool paths.
 */
import { afterAll, describe, it, expect, beforeAll } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  commitAppliedCompaction,
  persistAppliedState,
} from "../src/app/steps/persist.ts";
import { createCompactionCommitStore } from "../src/app/compaction-commit-store.ts";
import { loadProjectFingerprint } from "../../shared/src/utils/fingerprint.ts";
import { loadCompactionState, loadScopedCompactionState, saveCompactionState } from "../src/utils/state.ts";
import { readMetricsLog } from "../src/utils/cache.ts";
import { VERSION } from "../../shared/src/constants.ts";
import { buildSuccessMetrics } from "../src/app/steps/metrics.ts";
import { noteArchivedReads } from "../src/app/context-evidence.ts";
import { createServices } from "../src/infra/services.ts";
const originalHome = process.env.HOME;

let home: string;
beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-consumed-"));
  process.env.HOME = home;
});
afterAll(async () => {
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function minimalExtraction() {
  return {
    modifiedFiles: [{ path: "src/a.ts", toolCalls: 1, lastModifiedIndex: 0 }],
    readFiles: ["src/b.ts"],
    deletedFiles: [],
    errors: [],
    decisions: [],
    constraints: [],
    topics: [],
    timeline: [],
    mediaAttachments: [],
    mainGoal: "test goal",
    lastUserMessages: [],
    lastErrors: [],
    messageCount: 3,
  };
}

describe("persistAppliedState", () => {
  it("writes fingerprint + compaction state only when called for an applied payload", async () => {
    const projectId = "test-project-consumed";
    await persistAppliedState({
      runId: "run-applied-1",
      summary: "## Goal\nx",
      firstKeptEntryId: "e1",
      originBranchHeadId: "e1",
      tokensBefore: 100,
      details: {} as never,
      sessionId: "s1",
      projectId,
      extraction: minimalExtraction() as never,
      compactionState: {
        goal: "test goal",
        decisions: [],
        constraints: [],
        modifiedFiles: ["src/a.ts"],
        readFiles: [],
        deletedFiles: [],
        unresolvedErrors: [],
        resolvedErrors: [],
        openLoops: [],
        topics: [],
        nextActions: [],
        criticalContext: [],
        sessionType: "implementation",
        compactionVersion: VERSION,
        updatedAt: Date.now(),
      } as never,
    });

    const fp = loadProjectFingerprint(projectId);
    expect(fp).not.toBeNull();
    expect(fp!.sessionCount).toBe(1);
    const state = loadCompactionState(projectId);
    expect(state).not.toBeNull();
    expect(state!.goal).toBe("test goal");
  });

  it("keeps session-scoped state but writes no shared files under the unknown project id", async () => {
    const base = { runId: "run-unknown", summary: "## Goal\nx", firstKeptEntryId: "e1", originBranchHeadId: "e1", tokensBefore: 100, details: {} as never, sessionId: "s-unknown", projectId: "unknown", extraction: minimalExtraction() as never };
    const state = { goal: "scoped goal", decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [], openLoops: [], topics: [], nextActions: [], criticalContext: [], sessionType: "implementation", compactionVersion: VERSION, updatedAt: Date.now() };
    const scoped = await persistAppliedState({ ...base, compactionState: { ...state, scope: { schemaVersion: 2, projectId: "unknown", sessionId: "s-unknown", branchHeadId: "e1" } } as never });
    expect(scoped).toEqual([]);
    expect(loadScopedCompactionState({ projectId: "unknown", sessionId: "s-unknown", branchHeadId: "e1" })?.goal).toBe("scoped goal");
    expect(loadCompactionState("unknown")).toBeNull();
    expect(loadProjectFingerprint("unknown")).toBeNull();
    const unscoped = await persistAppliedState({ ...base, compactionState: state as never });
    expect(unscoped).toEqual([]);
    expect(loadCompactionState("unknown")).toBeNull();
  });

  it("does not persist a staged candidate before explicit applied commit", async () => {
    const projectId = "test-project-commit-point";
    const candidate = {
      runId: "run-commit-point",
      sessionId: "s-commit",
      projectId,
      summary: "summary",
      firstKeptEntryId: "e1",
      tokensBefore: 10,
      details: { runId: "run-commit-point" },
      extraction: minimalExtraction(),
      metricsSnapshot: {
        totalCalls: 0,
        totalInput: 0,
        totalOutput: 0,
        totalCacheHit: 0,
        avgLatency: 0,
        cacheHitRate: 0,
        status: "success",
      },
    } as never;
    const store = createCompactionCommitStore();
    store.stage(candidate);
    expect(loadProjectFingerprint(projectId)).toBeNull();
    expect(
      readMetricsLog().some((entry) => entry.sessionId === "s-commit"),
    ).toBe(false);

    await commitAppliedCompaction(store.take("run-commit-point", "s-commit")!);
    expect(loadProjectFingerprint(projectId)?.sessionCount).toBe(1);
    expect(
      readMetricsLog().filter((entry) => entry.sessionId === "s-commit"),
    ).toHaveLength(1);
  });

  it("a discarded candidate does not consume the archived-read counter", async () => {
    const rc = { runId: "r", services: createServices(), sessionId: "s-reads", phaseTimings: [], verificationGaps: [], summaryModel: { provider: "p", id: "m" }, pipelineStart: Date.now(), flags: {} } as never;
    noteArchivedReads("s-reads", 2);
    buildSuccessMetrics(rc, "success");
    const store = createCompactionCommitStore();
    store.stage({
      runId: "run-reads", sessionId: "s-reads", summary: "s", firstKeptEntryId: "e1", tokensBefore: 1,
      details: { runId: "run-reads" }, metricsSnapshot: buildSuccessMetrics(rc, "success"),
    } as never);
    await commitAppliedCompaction(store.take("run-reads", "s-reads")!);
    expect(readMetricsLog().find((entry) => entry.sessionId === "s-reads")?.archivedReads).toBe(2);
  });

  it("writes the prepared backup only at confirmed commit and records complete persistence", async () => {
    const backupPath = path.join(home, "confirmed-backup.md");
    const candidate = {
      runId: "run-backup-confirmed",
      sessionId: "s-backup",
      summary: "summary",
      firstKeptEntryId: "e1",
      tokensBefore: 10,
      details: { runId: "run-backup-confirmed" },
      preparedBackup: {
        path: backupPath,
        content: "# Smart Compact Backup\n\nexact",
      },
      metricsSnapshot: {
        totalCalls: 0,
        totalInput: 0,
        totalOutput: 0,
        totalCacheHit: 0,
        avgLatency: 0,
        cacheHitRate: 0,
        status: "success",
      },
    } as never;
    const store = createCompactionCommitStore();
    store.stage(candidate);
    expect(fs.existsSync(backupPath)).toBe(false);
    expect(
      await commitAppliedCompaction(
        store.take("run-backup-confirmed", "s-backup")!,
      ),
    ).toEqual([]);
    expect(fs.readFileSync(backupPath, "utf8")).toContain("exact");
    expect(
      readMetricsLog().find((entry) => entry.sessionId === "s-backup")
        ?.persistenceStatus,
    ).toBe("complete");
  });

  it("writes the backup before the continuity state", async () => {
    const projectId = "test-project-backup-order";
    let stateExistedAtBackup: boolean | undefined;
    await commitAppliedCompaction({
      runId: "run-backup-order",
      sessionId: "s-backup-order",
      summary: "summary",
      firstKeptEntryId: "e1",
      originBranchHeadId: "e1",
      tokensBefore: 10,
      details: {} as never,
      projectId,
      compactionState: { goal: "ordered", decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [], openLoops: [], topics: [], nextActions: [], criticalContext: [], sessionType: "implementation", compactionVersion: VERSION, updatedAt: Date.now() } as never,
      preparedBackup: {
        path: path.join(home, "order-backup.md"),
        sessionId: "s-backup-order",
        createdAt: new Date().toISOString(),
        materialize: () => {
          stateExistedAtBackup = loadCompactionState(projectId) !== null;
          return "exact";
        },
      },
    } as never);
    expect(stateExistedAtBackup).toBe(false);
    expect(loadCompactionState(projectId)?.goal).toBe("ordered");
  });

  it("surfaces backup persistence failure in return value and telemetry", async () => {
    const blocker = path.join(home, "not-a-directory");
    fs.writeFileSync(blocker, "x");
    const failures = await commitAppliedCompaction({
      runId: "run-backup-failed",
      sessionId: "s-backup-failed",
      summary: "summary",
      firstKeptEntryId: "e1",
      originBranchHeadId: "e1",
      tokensBefore: 10,
      details: { runId: "run-backup-failed" } as never,
      preparedBackup: {
        path: path.join(blocker, "backup.md"),
        content: "exact",
        sessionId: "s-backup-failed",
        createdAt: new Date().toISOString(),
      },
      metricsSnapshot: {
        totalCalls: 0,
        totalInput: 0,
        totalOutput: 0,
        totalCacheHit: 0,
        avgLatency: 0,
        cacheHitRate: 0,
        status: "success",
      },
    });
    expect(failures).toContain("conversation backup");
    const metric = readMetricsLog().find(
      (entry) => entry.sessionId === "s-backup-failed",
    );
    expect(metric?.persistenceStatus).toBe("partial");
    expect(metric?.persistenceFailures).toContain("conversation backup");
  });
  it("surfaces metrics persistence failure after a confirmed apply", async () => {
    const blockedHome = path.join(home, "blocked-metrics-home");
    fs.writeFileSync(blockedHome, "not a directory");
    process.env.HOME = blockedHome;
    try {
      const failures = await commitAppliedCompaction({
        runId: "run-metrics-failed",
        sessionId: "s-metrics-failed",
        summary: "summary",
        firstKeptEntryId: "e1",
        originBranchHeadId: "e1",
        tokensBefore: 10,
        details: { runId: "run-metrics-failed" } as never,
        metricsSnapshot: {
          totalCalls: 0,
          totalInput: 0,
          totalOutput: 0,
          totalCacheHit: 0,
          avgLatency: 0,
          cacheHitRate: 0,
          status: "success",
        },
      });
      expect(failures).toContain("metrics log");
    } finally {
      process.env.HOME = home;
    }
  });

  it("is a no-op without projectId (legacy payloads) and never throws", async () => {
    const failures = await persistAppliedState({
      runId: "run-applied-3",
      summary: "x",
      firstKeptEntryId: "e",
      originBranchHeadId: "e",
      tokensBefore: 0,
      details: {} as never,
      sessionId: "s",
    });
    expect(failures).toEqual([]);
  });

  it("reports project state it cannot persist without projectId", async () => {
    const failures = await persistAppliedState({
      runId: "run-applied-4",
      summary: "x",
      firstKeptEntryId: "e",
      originBranchHeadId: "e",
      tokensBefore: 0,
      details: {} as never,
      sessionId: "s",
      compactionState: { scope: "session" } as never,
    });
    expect(failures).toEqual(["project state (project identity unavailable)"]);
  });
});

describe("commitAppliedCompaction vs overrides saved after staging", () => {
  const scope = { schemaVersion: 2, projectId: "p-override", sessionId: "s-override", branchHeadId: "H", branchAncestryIds: ["H"] };
  const loop = { id: "l1", summaryKey: "fix flaky test", summary: "fix flaky test", status: "open", priority: "medium", source: "extracted" };
  const state = (extra: object = {}) => ({
    goal: "g", decisions: [], constraints: [], modifiedFiles: [], readFiles: [], deletedFiles: [],
    unresolvedErrors: [], resolvedErrors: [], openLoops: [loop], topics: [], nextActions: [], criticalContext: [],
    sessionType: "implementation", compactionVersion: VERSION, updatedAt: Date.now(), scope, ...extra,
  }) as never;
  const staged = () => ({
    runId: "r-override", summary: "s", firstKeptEntryId: "H", originBranchHeadId: "H", tokensBefore: 1,
    details: {} as never, sessionId: "s-override", projectId: "p-override", compactionState: state(),
  }) as never;

  it("keeps loop and fact overrides saved at the same head after the candidate was staged", async () => {
    const candidate = staged();
    // The same save `/smart-compact loops` performs.
    expect(saveCompactionState("p-override", state({
      loopOverrides: [{ id: "l1", summaryKey: "fix flaky test", pinned: true, status: "resolved" }],
      factOverrides: [{ id: "f1", kind: "constraint", summaryKey: "no net", status: "resolved", updatedAt: 1 }],
      updatedAt: Date.now() + 1000,
    }))).toBe(true);
    expect(await commitAppliedCompaction(candidate)).toEqual([]);
    const after = loadScopedCompactionState({ projectId: "p-override", sessionId: "s-override", branchHeadId: "H" }, ["H"]);
    expect(after?.loopOverrides?.map((o) => o.summaryKey)).toEqual(["fix flaky test"]);
    expect(after?.factOverrides?.map((o) => o.summaryKey)).toEqual(["no net"]);
    expect(after?.openLoops[0]?.status).toBe("resolved");
  });

  it("does not throw when the newer snapshot carries a non-array loopOverrides", async () => {
    const candidate = staged();
    expect(saveCompactionState("p-override", state({ loopOverrides: 7, updatedAt: Date.now() + 2000 }))).toBe(true);
    const failures = await commitAppliedCompaction(candidate);
    console.log("commit failures with damaged snapshot:", JSON.stringify(failures));
    expect(failures).toEqual([]);
    const after = loadScopedCompactionState({ projectId: "p-override", sessionId: "s-override", branchHeadId: "H" }, ["H"]);
    expect(after?.goal).toBe("g");
  });
});
