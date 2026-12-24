import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { captureContextTool, captureSmartCompactCommand, fakePi } from "./helpers/fake-pi.ts";
import { buildSessionProjection, collectEntriesForBranchSummary, createEventBus, CURRENT_SESSION_VERSION, SessionManager, type FileEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import smartCompactExtension from "../src/index.ts";
import sessionExtension from "../packages/session/src/extension.ts";
import { extensionLinks } from "../packages/shared/src/app/extensions.ts";
import { collectHandoffSources } from "../packages/session/src/app/session-handoff.ts";
import { branchEntryIds } from "../packages/shared/src/infra/session-identity.ts";
import { resetLlmClient, setLlmClient } from "../packages/compact/src/infra/llm-client.ts";
import { REDUCER_PROMPT } from "../packages/compact/src/engine/reduce.ts";
import * as pendingSlots from "../packages/compact/src/app/pending-slot.ts";
import { withoutResearchNotice } from "../packages/compact/src/engine/render.ts";
import { makeAssistantMessage, promptOf } from "../packages/compact/test/fixtures.ts";
import { buildMetricsReport } from "../packages/compact/src/ui/metrics-report.ts";
import { __resetProcessCalibrationForTests } from "../packages/compact/src/infra/services.ts";
import { deriveProjectIdFromCwd } from "../packages/shared/src/utils/fingerprint.ts";
import { resetConfigCache } from "../packages/shared/src/utils/config.ts";
import { loadScopedCompactionState, loadScopedLoopOverrides, paddedOverrideState, saveCompactionState } from "../packages/compact/src/utils/state.ts";
import { readMetricsLog } from "../packages/compact/src/utils/cache.ts";
import { recentIssues, resetIssuesForTests } from "../packages/shared/src/utils/issues.ts";
import { createSessionRunLock } from "../packages/shared/src/app/session-run-lock.ts";
import { nativeContinuityDir, runLocksDir } from "../packages/shared/src/infra/paths.ts";
import { resetSummaryFallbackNoticesForTests } from "../packages/compact/src/ui/overlays.ts";
import { describeEffectiveState } from "../packages/compact/src/app/effective-state.ts";
import { loadConfig } from "../packages/shared/src/utils/config.ts";
import {
  makeTokenEstimator,
  TokenCalibrationStore,
} from "../packages/shared/src/utils/tokens.ts";

const originalHome = process.env.HOME;
let home: string;
let cwd: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-lifecycle-e2e-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "psc-lifecycle-project-"));
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({
      smartCompact: {
        autoTrigger: true,
        autoTriggerTimeoutMs: 120_000,
        minContextPercent: 0,
        mode: "fast",
        backupEnabled: false,
        profiles: {
          aggressive: {
            summaryBudgetTokens: 3_000,
            keepRecentTokens: 10_000,
            singlePassMaxTokens: 100_000,
            batchMaxTokens: 18_000,
          },
        },
        requireApproval: false,
      },
    }),
  );
  process.env.HOME = home;
  resetConfigCache();
  resetLlmClient();
  resetIssuesForTests();
  // Reported usage in these fixtures feeds process-wide token calibration;
  // start every case from the uncalibrated estimator.
  __resetProcessCalibrationForTests();
});

afterEach(() => {
  resetLlmClient();
  process.env.HOME = originalHome;
  resetConfigCache();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

function activeBranch() {
  return Array.from({ length: 52 }, (_, index) => {
    const role: "user" | "assistant" = index % 2 === 0 ? "user" : "assistant";
    const evidence =
      index === 0
        ? "Preserve lifecycle continuity. We decided to use SQLite. "
        : role === "user"
          ? "Lifecycle evidence segment. "
          : "Lifecycle evidence recorded. ";
    return {
      type: "message",
      id: "entry-" + index,
      parentId: index > 0 ? "entry-" + (index - 1) : null,
      timestamp: "2026-08-09T00:00:00.000Z",
      message: {
        role,
        // Sized so the accurate (density-corrected) estimator keeps the
        // fast-mode 100K LLM-input budget headroom for the single-pass call.
        content: [{ type: "text", text: evidence + "x".repeat(10_000) }],
      },
    };
  });
}

function fallbackContext(sessionId: string, hasCredentials: boolean) {
  const branch = activeBranch();
  const model = { provider: "openai", id: "lifecycle", api: "openai-responses", input: ["text"], contextWindow: 300_000, maxTokens: 16_384 };
  const estimator = makeTokenEstimator(model.provider, model.id, new TokenCalibrationStore());
  const tokens = branch.reduce((sum, entry) => sum + estimator.message(entry.message), 0);
  return {
    hasUI: true, cwd, model, isIdle: () => true,
    modelRegistry: {
      getAvailable: () => [model], find: () => model,
      getApiKeyAndHeaders: async () => hasCredentials ? { ok: true, apiKey: "k", headers: {} } : { ok: false },
    },
    sessionManager: { getBranch: () => branch, buildContextEntries: () => branch, getSessionId: () => sessionId },
    getContextUsage: () => ({ tokens, contextWindow: model.contextWindow, percent: tokens / model.contextWindow * 100 }),
    ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => null },
  };
}

function installLifecycleModel() {
  const inputs: number[] = [];
  setLlmClient({
    complete: async (_model, body) => {
      // Realistic input keeps token calibration honest; one batch goes straight to the reducer.
      const input = Math.ceil(JSON.stringify(body).length / 4);
      inputs.push(input);
      if (!promptOf(body).startsWith(REDUCER_PROMPT)) throw new Error("Expected a reducer request");
      const text = JSON.stringify({ goal: { text: "Preserve lifecycle continuity" }, ops: [], done: [], inFlight: [], next: [] });
      return makeAssistantMessage(text, {
        stopReason: "stop",
        usage: { input, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: input + 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
    },
  });
  return inputs;
}

// Only the applied run's own provider usage belongs in Pi's totals.
function expectRunUsage(usage: Usage | undefined, input: number | undefined) {
  if (input === undefined) {
    expect(usage).toBeUndefined();
    return;
  }
  expect(usage).toBeDefined();
  const { cost, ...tokens } = usage!;
  expect(tokens).toEqual({ input, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: input + 100 });
  expect(cost.input).toBeCloseTo(input / 1_000_000, 12);
  expect(cost.output).toBeCloseTo(1_000 / 1_000_000, 12);
  expect(cost.total).toBeCloseTo((input + 1_000) / 1_000_000, 12);
}

/** Native notification/transform dispatch runs every handler, not just the first. */
async function dispatch(handlers: Map<string, Array<(event: any, ctx: any) => unknown>>, name: string, event: any, ctx: any): Promise<any> {
  let result: any;
  for (const handler of handlers.get(name) ?? []) {
    const next: any = await handler(event, ctx);
    if (next !== undefined) result = next;
    if (next?.cancel) break;
  }
  return result;
}

describe("extension lifecycle end to end", () => {
  it.each(["settled", "changed base", "forced prompt", "changed tools", "changed output schema", "changed script tool"])("validates staged work after run sections disappear: %s", async change => {
    const { pi, handlers, tools } = fakePi({ active: ["smart_compact"] });
    smartCompactExtension(pi);
    const calls = installLifecycleModel();
    const ctx = { ...fallbackContext("run-prompt", true), getSystemPrompt: () => "stable" };
    if (change === "changed script tool") {
      pi.setActiveTools(["smart_compact", "codemode"]);
      tools.set("script_only", { name: "script_only", exposure: "codemode", description: "original" });
    }
    const signal = new AbortController().signal;
    const options = { sections: { custom: "per-run instructions" }, forceSystemPrompt: undefined as string | undefined };
    const prompt = "stable\n\n<custom>\nper-run instructions\n</custom>";
    if (change === "forced prompt") options.forceSystemPrompt = prompt;
    await dispatch(handlers, "before_agent_start", { systemPromptOptions: options }, ctx);
    const running = { ...ctx, getSystemPrompt: () => prompt };
    const tool = captureContextTool(tools, "smart_compact");
    const staged = await tool.execute("stage", { mode: "fast" }, signal, undefined, running);
    expect(staged.details.runId).toBeString();
    expect(calls).toHaveLength(1);
    if (change === "changed base") ctx.getSystemPrompt = () => "new base";
    if (change === "changed tools") pi.setActiveTools(["smart_compact", "read"]);
    if (change === "changed output schema") Object.assign(tools.get("smart_compact")!, { outputSchema: { type: "string" } });
    if (change === "changed script tool") Object.assign(tools.get("script_only")!, { description: "changed" });
    await dispatch(handlers, "agent_settled", {}, ctx);
    const result = await dispatch(handlers, "session_before_compact", { reason: "threshold", signal }, ctx);
    expect(result.compaction.details.runId === staged.details.runId).toBe(change === "settled");
    expect(calls).toHaveLength(change === "settled" ? 1 : 2);
    await dispatch(handlers, "session_shutdown", {}, ctx);
  });

  it("runs correlated host apply once", async () => {
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);

    const branch: any[] = activeBranch();
    const estimator = makeTokenEstimator(
      "openai",
      "lifecycle",
      new TokenCalibrationStore(),
    );
    const totalTokens = branch.reduce(
      (sum, entry) => sum + estimator.message(entry.message as any),
      0,
    );
    const notifications: string[] = [];
    const widgets: Array<unknown> = [];
    const model = {
      provider: "openai",
      id: "lifecycle",
      api: "openai-responses",
      input: ["text", "image"],
      contextWindow: 300_000,
      maxTokens: 16_384,
    };
    const ctx = {
      cwd,
      hasUI: true,
      isIdle: () => true,
      model,
      modelRegistry: {
        getAvailable: () => [model],
        find: () => model,
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: "test-key",
          headers: {},
        }),
      },
      sessionManager: {
        getBranch: () => branch,
        buildContextEntries: () => branch,
        getSessionId: () => "lifecycle-session",
      },
      getContextUsage: () => ({
        tokens: totalTokens,
        contextWindow: model.contextWindow,
        percent: (totalTokens / model.contextWindow) * 100,
      }),
      compact: () => {
        throw new Error(
          "auto hook must return its compaction instead of calling compact()",
        );
      },
      ui: {
        notify: (message: string) => notifications.push(message),
        setWidget: (_key: string, value: unknown) => widgets.push(value),
        setStatus: () => {},
        custom: async () => null,
      },
    };
    const inputs = installLifecycleModel();

    const before = (event: any, ctx: any) => dispatch(handlers, "session_before_compact", event, ctx);
    const response = (await before(
      { reason: "threshold", signal: new AbortController().signal },
      ctx,
    ));
    if (!response?.compaction) {
      throw new Error(
        "auto hook returned no compaction: " +
          JSON.stringify({ totalTokens, notifications }),
      );
    }
    expect(response?.compaction?.summary).toContain(
      "Preserve lifecycle continuity",
    );
    expect(response?.compaction?.details?.runId).toBeString();
    expect(widgets.some((value) => value != null)).toBe(true);
    expect(readMetricsLog().filter(entry => entry.status === "success")).toHaveLength(0);

    expect(inputs).toHaveLength(1);
    const projectId = deriveProjectIdFromCwd(cwd)!;
    const scope = { projectId, sessionId: "lifecycle-session" };
    const ancestry = branchEntryIds(branch);
    expect(response.compaction.details).toMatchObject({
      summarySource: "llm", engineRung: 1, block: { goal: "Preserve lifecycle continuity" },
    });
    expect(loadScopedLoopOverrides(scope, ancestry)).toBeNull();
    expect(response.compaction.details).not.toHaveProperty("compactionState");
    const applied = (event: unknown, ctx: unknown) => dispatch(handlers, "session_compact", event, ctx);
    const event = {
      type: "session_compact",
      fromExtension: true,
      compactionEntry: {
        id: "compaction-entry",
        details: response.compaction.details,
      },
    };
    await applied(event, ctx);

    const appliedRow = readMetricsLog().find(entry => entry.runId === response.compaction.details.runId);
    expect(appliedRow?.coverage).toMatchObject({ blocker: "none", issuesOmitted: 0, decisionsDropped: 0 });
    expect(JSON.stringify(appliedRow?.coverage)).not.toContain("Preserve lifecycle continuity");
    const state = loadScopedCompactionState(scope, ancestry);
    expect(state).toBeNull();
    expect(loadScopedLoopOverrides(scope, ancestry)).toEqual([]);
    expect(
      readMetricsLog().filter(
        (entry) =>
          entry.sessionId === "lifecycle-session" && entry.status === "success",
      ),
    ).toHaveLength(1);

    await applied(event, ctx);
    expect(loadScopedLoopOverrides(scope, ancestry)).toEqual([]);
    expect(
      readMetricsLog().filter(
        (entry) =>
          entry.sessionId === "lifecycle-session" && entry.status === "success",
      ),
    ).toHaveLength(1);

    const failedResponse = (await before(
      { reason: "threshold", signal: new AbortController().signal },
      ctx,
    ));
    const failedRunId = failedResponse.compaction.details.runId as string;
    const failed = (event: unknown, ctx: unknown) => dispatch(handlers, "session_compact_failed", event, ctx);
    const failedEvent = {
      type: "session_compact_failed",
      reason: "threshold",
      errorMessage: "Compaction failed: synthetic host failure",
      aborted: false,
      willRetry: false,
      fromExtension: true,
    };
    await failed(failedEvent, ctx);
    expect(
      readMetricsLog().filter(
        (entry) => entry.runId === failedRunId && entry.status === "error",
      ),
    ).toHaveLength(1);

    expect(readMetricsLog().find(entry => entry.runId === failedRunId)?.coverage).toBeUndefined();
    // Failure delivery is idempotent, and a late success cannot commit the
    // candidate that the failed lifecycle already discarded.
    await failed(failedEvent, ctx);
    await applied(
      {
        fromExtension: true,
        compactionEntry: {
          id: "failed-compaction-entry",
          details: failedResponse.compaction.details,
        },
      },
      ctx,
    );
    expect(loadScopedLoopOverrides(scope, ancestry)).toEqual([]);
    expect(
      readMetricsLog().filter((entry) => entry.runId === failedRunId),
    ).toHaveLength(1);

    const abortedResponse = (await before(
      { reason: "threshold", signal: new AbortController().signal },
      ctx,
    ));
    const abortedRunId = abortedResponse.compaction.details.runId as string;
    await failed({ ...failedEvent, errorMessage: undefined, aborted: true }, ctx);
    expect(
      readMetricsLog().filter(
        (entry) => entry.runId === abortedRunId && entry.status === "cancelled",
      ),
    ).toHaveLength(1);

    // A native failure not supplied by an extension must not touch a staged
    // smart-compaction candidate.
    const unaffectedResponse = (await before(
      { reason: "threshold", signal: new AbortController().signal },
      ctx,
    ));
    const unaffectedRunId = unaffectedResponse.compaction.details.runId as string;
    await failed({ ...failedEvent, fromExtension: false }, ctx);
    await applied(
      {
        fromExtension: true,
        compactionEntry: {
          id: "unaffected-compaction-entry",
          details: unaffectedResponse.compaction.details,
        },
      },
      ctx,
    );
    expect(
      readMetricsLog().filter(
        (entry) => entry.runId === unaffectedRunId && entry.status === "success",
      ),
    ).toHaveLength(1);

    // A foreign compaction (another extension's, or Pi's own) displaces a
    // staged candidate: the candidate is recorded as discarded (neutral, not
    // a failure) and the user learns the applied summary is not Continuity's.
    const displacedResponse = (await before(
      { reason: "threshold", signal: new AbortController().signal },
      ctx,
    ));
    const displacedRunId = displacedResponse.compaction.details.runId as string;
    const notificationsBefore = notifications.length;
    await applied(
      { fromExtension: true, compactionEntry: { id: "foreign-extension-entry", details: { summary: "theirs" } } },
      ctx,
    );
    expect(readMetricsLog().filter((entry) => entry.runId === displacedRunId)).toEqual([
      expect.objectContaining({ status: "discarded", fallbackReason: "native-apply:foreign" }),
    ]);
    expect(notifications.slice(notificationsBefore).join("\n")).toMatch(
      /Another extension's compaction was applied instead of Continuity's prepared summary; that summary \(\d+ model calls?\) was discarded/,
    );
    // A late apply of the displaced run cannot commit it any more.
    await applied(
      { fromExtension: true, compactionEntry: { id: "late-entry", details: displacedResponse.compaction.details } },
      ctx,
    );
    expect(loadScopedLoopOverrides(scope, ancestry)).toEqual([]);
    expect(readMetricsLog().filter((entry) => entry.runId === displacedRunId)).toHaveLength(1);

    for (const engine of ["another-extension", "block/1"]) {
      const another = await before({ reason: "threshold", signal: new AbortController().signal }, ctx);
      const displacedId = another.compaction.details.runId;
      await applied({ fromExtension: true, compactionEntry: {
        id: "foreign-id", details: { runId: "their-run", engine },
      } }, ctx);
      expect(readMetricsLog().filter(row => row.runId === displacedId)).toEqual([
        expect.objectContaining({ status: "discarded", fallbackReason: "native-apply:foreign" }),
      ]);
    }

    // Pi's built-in compaction with nothing staged while automatic compaction
    // is on: one notice per session, no metrics entry.
    const metricsBefore = readMetricsLog().length;
    await applied({ fromExtension: false, compactionEntry: { id: "native-entry" } }, ctx);
    await applied({ fromExtension: false, compactionEntry: { id: "native-entry-2" } }, ctx);
    expect(readMetricsLog()).toHaveLength(metricsBefore);
    expect(notifications.filter((message) => message.includes("Pi's built-in compaction was applied without a Continuity summary"))).toHaveLength(1);

    await dispatch(handlers, "session_shutdown", {}, ctx);
  }, 20_000);

  it("checks scrubbed decisions against the same source for Session and native compaction", async () => {
    configure({ scrubPii: true });
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);
    const session = SessionManager.inMemory(cwd);
    const first = session.appendMessage({ role: "user", content: "Ask build@example.org first.", timestamp: 1 });
    const text = "Ask [REDACTED:email] first.";
    const block = { v: 1, gen: 1, seq: 2, goal: null, cover: { from: first, to: first }, entries: [
      { id: "d1", kind: "decision", origin: "user", text, status: "open", ev: [first], wholeTurnId: first, gen: 1, born: 1 },
    ] };
    session.appendCompaction("Smart summary", first, 1_000, { engine: "block/1", block });
    const ctx = { cwd, hasUI: false, sessionManager: session, ui: { notify() {}, setWidget() {}, setStatus() {} } };
    const { ledger } = await collectHandoffSources(ctx, { pinPaths: [] }, { state: extensionLinks(pi).compact });
    const native = session.appendCompaction("Pi summary", first, 1_000);
    await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: false, compactionEntry: session.getEntry(native) }, ctx);
    const result = await dispatch(handlers, "before_agent_start", { type: "before_agent_start" }, ctx);
    for (const capsule of [ledger, result?.message?.content]) {
      expect(capsule).toContain("User: " + text);
      expect(capsule).not.toContain("build@example.org");
    }
  });

  it("keeps a dismissed block issue out of Pi's next continuity capsule", async () => {
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);
    const session = SessionManager.inMemory(cwd);
    const first = session.appendMessage({ role: "user", content: "Check totals", timestamp: 1 });
    const block = { v: 1, gen: 1, seq: 2, goal: "Check totals", cover: { from: first, to: first }, entries: [
      { id: "i1", kind: "issue", origin: "model", text: "Totals mismatch", status: "open", ev: [first], gen: 1, born: 1 },
    ] };
    const head = session.appendCompaction("Smart summary", first, 1_000, { engine: "block/1", block });
    const projectId = deriveProjectIdFromCwd(cwd)!;
    const scope = { schemaVersion: 3 as const, projectId, sessionId: session.getSessionId(), branchHeadId: head };
    expect(saveCompactionState(projectId, paddedOverrideState(scope, [{ id: "i1", summaryKey: "totals mismatch", status: "resolved" }]))).toBe(true);
    const ctx = { cwd, hasUI: false, sessionManager: session, ui: { notify() {}, setWidget() {}, setStatus() {} } };
    const native = session.appendCompaction("Pi summary", first, 1_000);
    await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: false, compactionEntry: session.getEntry(native) }, ctx);
    const result = await dispatch(handlers, "before_agent_start", { type: "before_agent_start" }, ctx);
    expect(result?.message?.content).toContain("Check totals");
    expect(result.message.content).not.toContain("Totals mismatch");
  });

  it.each([
    { active: [], note: false },
    { active: ["smart_recall"], note: false },
    { active: ["memory_search"], note: true },
    { active: ["memory_search", "smart_recall"], note: true },
  ])("keeps the native continuity capsule through a passive append with tools %j", async ({ active, note }) => {
    const { pi, handlers } = fakePi({ active: [...active] });
    smartCompactExtension(pi);
    const session = SessionManager.inMemory(cwd);
    const first = session.appendMessage({ role: "user", content: "Keep the billing retry decision", timestamp: 1 });
    const projectId = deriveProjectIdFromCwd(cwd)!;
    expect(saveCompactionState(projectId, {
      goal: "Keep the billing retry decision", modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [],
      topics: [], nextActions: [], criticalContext: [], sessionType: "implementation", compactionVersion: "test", updatedAt: Date.now(),
      scope: { schemaVersion: 2, projectId, sessionId: session.getSessionId(), branchHeadId: first },
      constraints: [], decisions: [], openLoops: [],
    })).toBe(true);
    const ctx: any = { cwd, hasUI: false, sessionManager: session, ui: { notify() {}, setWidget() {}, setStatus() {} } };
    const compactionId = session.appendCompaction("Pi summary", first, 1_000);
    await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: false, compactionEntry: session.getEntry(compactionId) }, ctx);
    session.appendCustomMessageEntry("note", "passive entry", false);
    const reads = spyOn(session, "getBranch");
    try {
      const result = await dispatch(handlers, "before_agent_start", { type: "before_agent_start" }, ctx);
      expect(result?.message?.customType).toBe("smart-compact-native-continuity");
      expect(result.message.content).toContain("Keep the billing retry decision");
      expect(result.message.content.includes("Do not copy those notes")).toBe(note);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
    const next = await dispatch(handlers, "before_agent_start", { type: "before_agent_start" }, ctx);
    expect(next?.message).toBeUndefined();
  });

  it("marks committed summary fallbacks and warns when they repeat in the session", async () => {
    resetSummaryFallbackNoticesForTests();
    const { pi, handlers, appended } = fakePi();
    smartCompactExtension(pi);
    const ctx = fallbackContext("fallback-session", true);
    // Receipts are transcript entries: the level and the text are what this test reads.
    const receipts = (): Array<[string, string]> => appended
      .filter(entry => entry.customType === "smart-compact-receipt")
      .map(entry => entry.data as { level: string; text: string })
      .map(data => [data.level, data.text]);
    setLlmClient({ complete: async () => { throw new Error("simulated provider outage"); } });
    const compactOnce = async () => {
      const response = await dispatch(handlers, "session_before_compact", { reason: "threshold", signal: new AbortController().signal }, ctx);
      expect(response?.compaction?.details?.summarySource).toBe("fallback");
      await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: true, compactionEntry: { id: "c-" + Math.random(), details: response.compaction.details } }, ctx);
      return response.compaction.details.runId as string;
    };
    const first = await compactOnce();
    expect(readMetricsLog().find(entry => entry.runId === first)).toMatchObject({
      summarySource: "fallback",
    });
    const firstNotice = receipts().find(([, message]) => message.includes("fell back to deterministic text"));
    expect(firstNotice?.[0]).toBe("info");
    expect(firstNotice?.[1]).toContain("summary model openai/lifecycle");
    expect(firstNotice?.[1]).toMatch(/cause: [a-z0-9 ()-]+;/);
    await compactOnce();
    const warnings = receipts().filter(([type, message]) => type === "warning" && message.includes("2 summaries in a row fell back"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toContain("LLM summaries 0/2 (2 deterministic fallback) this session");
    const status = await describeEffectiveState(ctx as any, loadConfig(), { agentToolAccess: "inherit", agentToolEnabled: false, autoTrigger: true, showStatus: false });
    expect(status).toContain("LLM summaries 0/2 (2 deterministic fallback) this session (applied runs)");
    await dispatch(handlers, "session_shutdown", {}, ctx);
  }, 20_000);

  it.each([
    ["native", false], ["staged", false], ["native", true], ["staged", true],
  ] as const)("%s compaction only lists old anchors with Session loaded: %s", async (path, navigation) => {
    const { pi, handlers, tools } = fakePi({ active: ["smart_compact"] });
    smartCompactExtension(pi);
    if (navigation) sessionExtension(pi);
    const ctx = fallbackContext("old-anchor-" + path, false);
    const branch = ctx.sessionManager.getBranch();
    Object.assign(branch[2]!, {
      type: "custom_message", customType: "smart-context-anchor", content: "Milestone",
      details: { anchor: { name: "legacy-marker", summary: "Reviewed.", targetId: "entry-1" } },
    });
    const signal = new AbortController().signal;
    let staged: string | undefined;
    if (path === "staged") {
      const tool = captureContextTool(tools, "smart_compact");
      staged = (await tool.execute("stage", { mode: "fast" }, signal, undefined, ctx)).details.runId;
      expect(staged).toBeString();
    }
    const result = await dispatch(handlers, "session_before_compact", { reason: "threshold", signal }, ctx);
    if (staged) expect(result.compaction.details.runId).toBe(staged);
    expect(result.compaction.summary.includes("Anchor (unverified): legacy-marker")).toBe(navigation);
    expect(branch[2]).toMatchObject({ details: { anchor: { name: "legacy-marker" } } });
  });

  it("applies the carried handoff with no model call when the block engine has no credentials", async () => {
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);
    const ctx = fallbackContext("no-credentials-session", false);
    let providerCalls = 0;
    setLlmClient({ complete: async () => { providerCalls++; throw new Error("Provider must not be reached"); } });
    const response = await dispatch(handlers, "session_before_compact", { reason: "threshold", signal: new AbortController().signal }, ctx);
    expect(response?.compaction?.details).toMatchObject({ summarySource: "fallback", generationFallbacks: ["summary credentials unavailable"], llmCalls: 0 });
    await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: true, compactionEntry: { id: "c-no-credentials", details: response.compaction.details } }, ctx);
    expect(providerCalls).toBe(0);
    // A degraded run is a success that names its cause: listed with the failures, never among the blocked ones.
    const row = readMetricsLog().find(entry => entry.runId === response.compaction.details.runId)!;
    expect(row).toMatchObject({ status: "success", failureKind: "authentication", summarySource: "fallback", totalCalls: 0 });
    expect(buildMetricsReport([row])).toContain("- Blocked: none");
    await dispatch(handlers, "session_shutdown", {}, ctx);
  }, 20_000);

  it("lets Pi's compaction request supersede this session's unfinished background preparation", async () => {
    const settingsFile = path.join(home, ".pi", "agent", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings.smartCompact.autoTriggerStrategy = "background";
    settings.smartCompact.minContextPercent = 80;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    resetConfigCache();
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);
    const branch: any[] = activeBranch();
    const tokens = branch.reduce((sum, entry) => sum + makeTokenEstimator("openai", "lifecycle", new TokenCalibrationStore()).message(entry.message), 0);
    const model = { provider: "openai", id: "lifecycle", api: "openai-responses", input: ["text"], contextWindow: tokens / 0.75, maxTokens: 16_384 };
    let usage = tokens;
    const ctx = {
      hasUI: true, cwd, model,
      modelRegistry: { getAvailable: () => [model], find: () => model, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }) },
      sessionManager: SessionManager.inMemory(cwd, undefined, [{ type: "session", version: CURRENT_SESSION_VERSION, id: "supersede-session", timestamp: "2026-08-09T00:00:00.000Z", cwd }, ...branch] as FileEntry[]),
      getContextUsage: () => ({ tokens: usage, contextWindow: model.contextWindow, percent: usage / model.contextWindow * 100 }),
      getSystemPrompt: () => "Stable lifecycle system prompt", isIdle: () => true, hasPendingMessages: () => false,
      ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => null },
    };
    let calls = 0;
    let firstAborted = false;
    setLlmClient({
      complete: async (_target: unknown, _body: unknown, options?: { signal?: AbortSignal }) => {
        if (++calls === 1) {
          // Only the preparation's first model call is held until it is aborted.
          await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => { firstAborted = true; resolve(); }));
          throw new Error("aborted");
        }
        return {
          role: "assistant", stopReason: "endTurn",
          content: [{ type: "text", text: "## Goal\nKeep going\n\n## Progress\n### Done\n- None\n### In Progress\n- Keep going\n### Blocked\n- None\n\n## Key Decisions\n- Use SQLite\n\n## Critical Context\n- Evidence remains" }],
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } as any;
      },
    });
    await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
    await dispatch(handlers, "turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [] }, ctx);
    for (let waited = 0; calls < 1 && waited < 5_000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(1);
    usage = model.contextWindow * 0.85;
    const response = await dispatch(handlers, "session_before_compact", { type: "session_before_compact", reason: "threshold", signal: new AbortController().signal }, ctx);
    expect(firstAborted).toBe(true);
    expect(response?.compaction?.details?.runId).toBeString();
    // A fresh session (the cooldown blocks a second preparation here) must not start while another session holds a slot.
    ctx.sessionManager = SessionManager.inMemory(cwd, undefined, [{ type: "session", version: CURRENT_SESSION_VERSION, id: "wiring-session", timestamp: "2026-08-09T00:00:00.000Z", cwd }, ...branch] as FileEntry[]);
    await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
    usage = tokens;
    const holder = createSessionRunLock(2, { leaseDir: runLocksDir() });
    expect(holder.acquire("foreground-elsewhere")).toBe(true);
    const before = calls;
    await dispatch(handlers, "turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [] }, ctx);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls).toBe(before);
    holder.release("foreground-elsewhere");
    await dispatch(handlers, "session_shutdown", {}, ctx);
  }, 20_000);

  it.each(["unchanged", "assistant", "user", "rewind", "replacement"])("rechecks only the interrupted research notice at apply: %s", async change => {
    const { pi, handlers, tools } = fakePi({ active: ["smart_context", "smart_compact"] });
    smartCompactExtension(pi);
    const calls = installLifecycleModel();
    const ctx = fallbackContext("pending-research-" + change, true);
    const branch: any[] = ctx.sessionManager.getBranch();
    const signal = new AbortController().signal;
    try {
      await captureContextTool(tools, "smart_context").execute("cp", { action: "checkpoint", label: "Parser scope" }, signal, undefined, ctx);
      const turn = await dispatch(handlers, "turn_end", { type: "turn_end", outcome: "completed", entries: [],
        context: { pendingMessages: [] }, toolResults: [{ toolCallId: "cp", isError: false }] }, ctx);
      const draft = turn.entries[0];
      expect(draft.data.action).toBe("checkpoint");
      branch.push({ ...draft, id: "boundary", parentId: branch.at(-1).id });
      const staged = await captureContextTool(tools, "smart_compact").execute("stage", { mode: "fast" }, signal, undefined, ctx);
      if (change === "user" || change === "assistant") {
        branch.push({ type: "message", id: "later", parentId: "boundary", message: { role: change, content: [{ type: "text", text: "Stop; new scope." }] } });
      } else if (change !== "unchanged") {
        const data = change === "rewind" ? { version: 1, action: "rewind", references: [] } : draft.data;
        branch.push({ ...draft, id: "later", parentId: "boundary", data });
      }
      const { compaction } = await dispatch(handlers, "session_before_compact", { reason: "threshold", signal }, ctx);
      expect(compaction.details.runId).toBe(staged.details.runId);
      expect(calls).toHaveLength(1);
      expect(compaction.summary).toContain("Preserve lifecycle continuity");
      const active = change === "unchanged" || change === "assistant";
      expect(compaction.summary.includes("Interrupted research")).toBe(active);
      expect(compaction.summary.includes("Parser scope")).toBe(active);
      if (change === "user") {
        const tail = branch.slice(branch.findIndex(entry => entry.id === compaction.firstKeptEntryId));
        expect(tail.map(entry => entry.id)).toContain("later");
      }
    } finally {
      await dispatch(handlers, "session_shutdown", {}, ctx);
    }
  });

  it.each(["equal", "native", "fresh", "overflow", "manual"])(
    "repriced stale research notice at the apply gate: %s",
    async mode => {
      const createSlot = pendingSlots.createPendingSlot;
      let ref: ReturnType<typeof createSlot> | undefined;
      const spy = spyOn(pendingSlots, "createPendingSlot").mockImplementation(opts => {
        const slot = createSlot(opts);
        if (opts.onExpire) ref = slot;
        return slot;
      });
      const { pi, handlers, tools, commands } = fakePi({ active: ["smart_context", "smart_compact"] });
      smartCompactExtension(pi);
      const calls = installLifecycleModel();
      const notifications: string[] = [];
      const ctx = {
        ...fallbackContext("pending-budget-" + mode, true),
        getSystemPrompt: () => "stable",
        waitForIdle: async () => {},
        ui: { notify: (message: string) => notifications.push(message), setWidget() {}, setStatus() {}, custom: async () => null },
      };
      ctx.model.contextWindow = ctx.getContextUsage().tokens + 12_000;
      const branch = ctx.sessionManager.getBranch();
      const sessionId = ctx.sessionManager.getSessionId();
      const signal = new AbortController().signal;
      const press = (name: string, args: Record<string, unknown>) =>
        captureContextTool(tools, name).execute("cp", args, signal, undefined, ctx);
      const fire = (reason: string) => dispatch(handlers, "session_before_compact", { type: "session_before_compact", reason, signal }, ctx);
      // Swap in a summary whose notice removal crosses the reader's 5% JSON-density
      // threshold, so the shorter text prices higher; the cap is the only variable.
      const reprice = (cap: "old" | "next") => {
        const item = ref!.peek(sessionId)!;
        const marker = item.summary.split("\n").find(line => line.startsWith("- Interrupted research"))!;
        expect(marker).toContain("OrphanScope");
        const header = "\n## Critical Context\n" + marker + "\n";
        const summary = "[".repeat(104) + "X".repeat(2000 - 104 - withoutResearchNotice(header).length) + header;
        const price = item.usagePricing!.estimate.text;
        const old = price(summary), next = price(withoutResearchNotice(summary));
        expect(next).toBeGreaterThan(old);
        branch.push({ type: "message", id: "later", parentId: branch.at(-1)!.id, timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text: "Stop; new scope." }] } });
        expect(item.researchStillActive!(branch)).toBe(false);
        ref!.set({
          ...item, summary,
          details: {
            ...item.details,
            estimatedAfterTokens: item.details.estimatedAfterTokens! + old - item.details.summaryTokens!,
            summaryTokens: old,
            summaryBudgetTokens: cap === "next" ? next : old,
          },
        });
        return { summary, next };
      };
      try {
        await press("smart_context", { action: "checkpoint", label: "OrphanScope" });
        const turn = await dispatch(handlers, "turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [{ toolCallId: "cp", isError: false }] }, ctx);
        branch.push({ ...turn.entries[0], id: "cp-real", parentId: branch.at(-1)!.id });
        if (mode === "manual") {
          // Dispatch from compact() so the hook sees the command's run ID.
          let response: Promise<unknown> | undefined;
          await captureSmartCompactCommand(commands, "smart-compact").handler("fast", {
            ...ctx,
            compact() {
              reprice("old");
              response = fire("manual");
            },
          });
          expect(await response).toEqual({ cancel: true });
          expect(notifications.join("\n")).toMatch(/no longer fits the conversation.*Run \/smart-compact again/);
          expect(calls).toHaveLength(1);
          expect(ref!.isPresent(sessionId)).toBe(false);
          return;
        }
        const staged = await press("smart_compact", { mode: "fast" });
        const { summary, next } = reprice(mode === "equal" ? "next" : "old");
        expect(ctx.getContextUsage().tokens).toBeGreaterThan(ctx.model.contextWindow - ctx.model.maxTokens);
        // The advisory percent gate blocks a fresh threshold run; overflow ignores it.
        if (mode === "native" || mode === "overflow") configure({ minContextPercent: 99 });
        const result = await fire(mode === "overflow" ? "overflow" : "threshold");
        expect(result?.cancel).not.toBe(true);
        expect(ref!.isPresent(sessionId)).toBe(false);
        if (mode === "equal") {
          expect(result.compaction.details.runId).toBe(staged.details.runId);
          expect(result.compaction.summary).toBe(withoutResearchNotice(summary));
          expect(result.compaction.details.summaryTokens).toBe(next);
          expect(calls).toHaveLength(1);
        } else if (mode === "native") {
          expect(result).toBeUndefined();
          expect(calls).toHaveLength(1);
        } else {
          // fresh or overflow: recovery is a new run, never the stale over-cap candidate.
          expect(result.compaction.details.runId).toBeString();
          expect(result.compaction.details.runId).not.toBe(staged.details.runId);
          expect(result.compaction.summary).not.toContain("OrphanScope");
          expect(calls).toHaveLength(2);
        }
      } finally {
        spy.mockRestore();
        await dispatch(handlers, "session_shutdown", {}, ctx);
      }
    },
  );

  it("leaves foreground work and native delivery ahead of checkpoint admission", async () => {
    const { pi, tools, handlers } = fakePi({ active: ["smart_context", "smart_compact"] });
    smartCompactExtension(pi);
    const calls = installLifecycleModel();
    const ctx = fallbackContext("priority", true);
    const signal = new AbortController().signal;
    const checkpoint = () => captureContextTool(tools, "smart_context").execute("cp", { action: "checkpoint" }, signal, undefined, ctx);
    try {
      const staged = await captureContextTool(tools, "smart_compact").execute("stage", { mode: "fast" }, signal, undefined, ctx);
      await expect(checkpoint()).rejects.toThrow(/compaction.*try again/i);
      const before = await dispatch(handlers, "session_before_compact", { reason: "manual", signal }, ctx);
      expect(before.compaction.details.runId).toBe(staged.details.runId);
      await expect(checkpoint()).rejects.toThrow(/compaction.*try again/i);
      const notification = { version: 1, sessionId: ctx.sessionManager.getSessionId(), deliver() {}, deferred: false };
      pi.events.emit("smart-compact:defer-delivery", notification);
      expect(notification.deferred).toBe(true);
      await dispatch(handlers, "session_compact_failed", { aborted: true, fromExtension: true }, ctx);
      // A paused notification outlives the cancelled compaction, but is not itself work.
      expect((await checkpoint()).content[0].text).toContain("queued");
      expect(calls).toHaveLength(1);
    } finally {
      await dispatch(handlers, "session_shutdown", {}, ctx);
    }
  });

  it.each(["no checkpoint", "idle", "rewind", "invalidated", "replaced", "32 batches"])("defers only new speculative starts during research: %s", async scenario => {
    configure({ autoTriggerStrategy: "background", minContextPercent: 80 });
    const { pi, tools, handlers } = fakePi({ active: ["smart_context"] });
    smartCompactExtension(pi);
    const tool = captureContextTool(tools, "smart_context");
    const manager = SessionManager.inMemory(cwd);
    manager.appendMessage({ role: "user", content: "Investigate.", timestamp: 1 });
    let starts = 0;
    const ctx = {
      ...fallbackContext(manager.getSessionId(), false), sessionManager: manager, hasPendingMessages: () => false,
      modelRegistry: { getAvailable: () => { starts++; return []; } },
      getContextUsage: () => ({ tokens: 225_000, contextWindow: 300_000, percent: 75 }),
    };
    const turn = async (action?: "checkpoint" | "rewind") => {
      if (action) await tool.execute(action, { action, report: "Done." }, undefined, undefined, ctx);
      const event = { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] },
        toolResults: action ? [{ toolCallId: action, isError: false }] : [] };
      const result = await dispatch(handlers, "turn_end", event, ctx);
      if (action && scenario !== "replaced") {
        expect(result.entries.at(-1).data.action).toBe(action);
        for (const draft of result.entries) {
          if (draft.type === "custom") manager.appendCustomEntry(draft.customType, draft.data);
          if (draft.type === "custom_message") manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display);
        }
      }
      await dispatch(handlers, "context", { messages: [] }, ctx);
    };
    try {
      if (scenario !== "no checkpoint") {
        await turn("checkpoint");
        expect(starts).toBe(0);
        if (scenario === "invalidated") manager.appendMessage({ role: "user", content: "New task.", timestamp: 2 });
        if (scenario === "idle" || scenario === "rewind") await turn();
        if (scenario === "rewind") await turn("rewind");
        if (scenario === "32 batches") for (let i = 1; i < 32; i++) await turn();
        expect(starts).toBe(0);
      }
      if (scenario === "idle") await dispatch(handlers, "agent_settled", {}, ctx);
      else await turn();
      expect(starts).toBeGreaterThan(0);
    } finally {
      await dispatch(handlers, "session_shutdown", {}, ctx);
    }
  });

  it("commits local trimming before background preparation can snapshot stale context", async () => {
    const settingsFile = path.join(home, ".pi", "agent", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings.smartCompact.autoTriggerStrategy = "background";
    settings.smartCompact.minContextPercent = 80;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    resetConfigCache();
    const { pi, handlers } = fakePi({ active: ["smart_context"] });
    smartCompactExtension(pi);
    const branch: any[] = [
      { type: "message", id: "goal", message: { role: "user", content: "Implement auth" } },
      { type: "message", id: "call", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read", id: "read-id", arguments: { path: "auth.ts" } }] } },
      { type: "message", id: "result", message: { role: "toolResult", toolName: "read", toolCallId: "read-id", isError: false, content: [{ type: "text", text: "source evidence".repeat(2_000) }] } },
      ...Array.from({ length: 4 }, (_, i) => ({ type: "message", id: "tail-" + i, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recent" }] } })),
    ].map((entry, index, entries) => ({ ...entry, parentId: entries[index - 1]?.id ?? null, timestamp: new Date().toISOString() }));
    let routeLookups = 0;
    const ctx: any = {
      sessionManager: { getBranch: () => branch, getSessionId: () => "trim-before-background", getSessionFile: () => undefined },
      // At early pressure, this small rewrite must have known, favorable cache economics.
      model: { provider: "test", id: "test", contextWindow: 200_000, cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 0 } }, cwd,
      modelRegistry: { getAvailable: () => { routeLookups++; return []; } },
      getContextUsage: () => ({ tokens: 140_000 }),
      ui: { setStatus() {}, notify() {}, setWidget() {} },
    };
    const event: any = { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [] };
    for (const handler of handlers.get("turn_end") ?? []) {
      const result = await handler(event, ctx) as { entries?: unknown } | undefined;
      if (result?.entries) event.entries = result.entries;
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(event.entries.some((entry: any) => entry.type === "context_edit" && entry.targetId === "result")).toBe(true);
    expect(event.entries.find((entry: any) => entry.customType === "smart-compact-context")?.data.cause).toBe("break-even");
    expect(routeLookups).toBe(0);
    expect(branch.some(entry => entry.type === "context_edit")).toBe(false); // host has not committed yet
    await dispatch(handlers, "session_shutdown", {}, ctx);
  });

  it.each([
    ["settled", "unchanged"], ["background", "unchanged"], ["background", "stale-tail"], ["background", "deferred-tool"],
    ["settled", "instructions"], ["settled", "model-event"], ["settled", "model-silent"], ["settled", "grown-tail"],
    ["settled", "pivot-cancelled"], ["settled", "pivot-finished"], ["settled", "native-reserve"], ["settled", "manual-model"],
  ])("requests %s compaction through the correlated host lifecycle (%s)", async (strategy, change) => {
    const settingsFile = path.join(home, ".pi", "agent", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    settings.smartCompact.autoTriggerStrategy = strategy;
    if (strategy === "background") settings.smartCompact.minContextPercent = 80;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    resetConfigCache();

    const { pi, tools, commands, handlers } = fakePi();
    const hostPrompts: Array<Promise<void>> = [];
    const sentMessages: Array<{ message: { customType?: unknown; display?: unknown; content?: unknown }; options: { triggerTurn?: unknown } }> = [];
    const sitePi = new Proxy(pi, {
      get(target, property) {
        if (property === "sendMessage") {
          return (message: { customType?: unknown; display?: unknown; content?: unknown }, options: { triggerTurn?: unknown } = {}) => {
            sentMessages.push({ message, options });
          };
        }
        // Host prompt(): an extension command runs directly, without an input event.
        if (property === "sendUserMessage") {
          return (text: string) => {
            const [name, ...args] = text.slice(1).split(" ");
            const command = text.startsWith("/") ? commands.get(name!) : undefined;
            if (!command) throw new Error("unexpected user message: " + text);
            hostPrompts.push(command.handler(args.join(" "), ctx));
          };
        }
        if (typeof property === "symbol" || property === "then" || property === "toJSON" || property === "asymmetricMatch") return undefined;
        return Reflect.get(target, property);
      },
    });
    sessionExtension(sitePi);
    smartCompactExtension(sitePi);
    pi.setActiveTools([...tools.keys()]); // Pi activates every registered tool until an owner narrows it.
    const smartCompactTool = captureContextTool(tools, "smart_compact");
    const smartNavigationTool = captureContextTool(tools, "smart_navigation");
    const smartToolsTool = captureContextTool(tools, "smart_tools");

    const header = (id: string) => ({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-08-09T00:00:00.000Z", cwd });
    const branch = activeBranch();
    let session = SessionManager.inMemory(cwd, undefined, [header("settled-lifecycle-session"), ...branch] as FileEntry[]);
    const estimator = makeTokenEstimator(
      "openai",
      "lifecycle-settled",
      new TokenCalibrationStore(),
    );
    const totalTokens = branch.reduce(
      (sum, entry) => sum + estimator.message(entry.message as any),
      0,
    );
    const model = {
      provider: "openai",
      id: "lifecycle-settled",
      contextWindow: strategy === "background" ? totalTokens / 0.75 : 300_000,
      maxTokens: 16_384,
      cost: { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    };
    const appliedRuns: Array<{ runId: string; usage?: Usage }> = [];
    let compactRequests = 0;
    const inputs = installLifecycleModel();
    let usageTokens = totalTokens;
    const statusWrites: Array<string | undefined> = [];
    let ctx: any;

    ctx = {
      cwd,
      hasUI: true,
      model,
      modelRegistry: {
        getAvailable: () => [model],
        find: () => model,
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: "test-key",
          headers: {},
        }),
      },
      get sessionManager() {
        return session;
      },
      getContextUsage: () => ({
        tokens: usageTokens,
        contextWindow: model.contextWindow,
        percent: (usageTokens / model.contextWindow) * 100,
      }),
      getSystemPrompt: () => "Stable lifecycle system prompt",
      isIdle: () => true,
      hasPendingMessages: () => false,
      waitForIdle: async () => {},
      // Host navigateTree(): session_before_tree may supply the summary; the
      // summary branches at an assistant target, then session_tree is emitted.
      navigateTree: async (targetId: string, options: { summarize?: boolean }) => {
        const oldLeafId = session.getLeafId();
        const { entries, commonAncestorId } = collectEntriesForBranchSummary(session, oldLeafId, targetId);
        const result = await dispatch(handlers, "session_before_tree", {
          type: "session_before_tree", signal: new AbortController().signal,
          preparation: { targetId, oldLeafId, commonAncestorId, entriesToSummarize: entries, userWantsSummary: options.summarize ?? false },
        }, ctx);
        if (result?.cancel) return { cancelled: true };
        if (!result?.summary) throw new Error("offline host has no default branch summarizer");
        const summaryId = session.branchWithSummary(targetId, result.summary.summary, result.summary.details, true);
        await dispatch(handlers, "session_tree", {
          type: "session_tree", newLeafId: session.getLeafId(), oldLeafId, summaryEntry: session.getEntry(summaryId), fromExtension: true,
        }, ctx);
        return { cancelled: false };
      },
      compact: (options: any) => {
        compactRequests++;
        if (change === "manual-model" && compactRequests > 1) model.id = "changed-reader";
        void (async () => {
          try {
            const response = (await dispatch(handlers, "session_before_compact",
              { reason: "manual", signal: new AbortController().signal },
              ctx,
            ));
            if (!response?.compaction)
              throw new Error("settled host request returned no compaction");
            appliedRuns.push({ runId: response.compaction.details.runId, usage: response.compaction.usage });
            if (strategy === "background" && appliedRuns.length === 1) {
              const projected = buildSessionProjection([...session.getBranch(), {
                type: "compaction", id: "projected-apply", parentId: session.getLeafId(),
                timestamp: new Date().toISOString(), ...response.compaction,
              }]);
              expect(JSON.stringify(projected.messages)).toContain("TAIL_AFTER_BACKGROUND_SNAPSHOT");
              expect(response.compaction.tokensBefore).toBe(usageTokens);
            }
            await dispatch(handlers, "session_compact", {
              type: "session_compact",
              fromExtension: true,
              compactionEntry: {
                id: "settled-compaction-entry",
                details: response.compaction.details,
              },
            }, ctx);
            options?.onComplete?.(response.compaction);
          } catch (error) {
            options?.onError?.(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        })();
      },
      ui: {
        notify: () => {},
        setWidget: () => {},
        setStatus: (_key: string, text?: string) => { statusWrites.push(text); },
        getEditorText: () => "",
        setEditorText: () => {},
        custom: async () => null,
      },
    };

    await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
    const toolSignal = new AbortController().signal;
    // Eager mode hides the loader (groups are already active); only a visible loader can be called.
    const loadTools = (group: string) => pi.getActiveTools().includes("smart_tools")
      ? smartToolsTool.execute("load-" + group, { action: "load", group }, toolSignal, () => {}, ctx)
      : Promise.resolve();

    const deferred = { name: "lookup", exposure: "deferred" };
    if (change === "deferred-tool") {
      pi.setActiveTools([...pi.getActiveTools(), "codemode"]);
      tools.set(deferred.name, deferred);
    }
    if (strategy === "background") {
      const turnEnd = { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [] };
      expect(await dispatch(handlers, "turn_end", turnEnd, ctx)).toBeUndefined();
      const backgroundStatusFrom = statusWrites.length;
      // Background preparation is silent (no footer status): wait for its one
      // model call, then let the pipeline finish staging.
      for (let waited = 0; inputs.length < 1 && waited < 5_000; waited += 10) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(inputs).toHaveLength(1);
      expect(statusWrites.slice(backgroundStatusFrom).filter(Boolean)).toEqual([]);
      if (change === "deferred-tool") tools.delete(deferred.name);
      expect(compactRequests).toBe(0);
      expect(readMetricsLog().filter(entry => entry.status === "success")).toHaveLength(0);
      session.appendMessage({ role: "user", content: [{ type: "text", text: "TAIL_AFTER_BACKGROUND_SNAPSHOT" }], timestamp: Date.now() });
      // Growth that crosses the 80% apply gate but stays inside the mode
      // target's headroom keeps the prepared candidate valid at apply; growth
      // past the headroom requires a fresh run.
      usageTokens = change === "stale-tail" ? model.contextWindow * 0.85 : totalTokens + Math.ceil(model.contextWindow * 0.05) + 1;
    }
    const settled = () => dispatch(handlers, "agent_settled", { type: "agent_settled" }, ctx);
    await settled();

    const discardReason = change === "stale-tail" ? "stale" : change === "deferred-tool" ? "config" : undefined;
    const callsAtApply = discardReason ? 2 : 1;
    expect(compactRequests).toBe(1);
    expect(inputs).toHaveLength(callsAtApply);
    expect(appliedRuns).toHaveLength(1);
    const first = appliedRuns[0]!;
    expectRunUsage(first.usage, inputs[callsAtApply - 1]);
    const successes = readMetricsLog().filter(entry =>
      entry.sessionId === "settled-lifecycle-session" && entry.status === "success" && entry.runId === first.runId,
    );
    expect(successes).toHaveLength(1);
    if (strategy === "background") {
      const applied = successes[0]!;
      // Discard accounting is asynchronous; host apply need not wait for its write.
      if (discardReason) {
        for (let waited = 0; !readMetricsLog().some(entry => entry.status === "discarded") && waited < 1_000; waited += 10) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      const discarded = readMetricsLog().filter(entry => entry.status === "discarded");
      if (discardReason) {
        expect(applied.preparation).toBeUndefined();
        expect(discarded).toEqual([expect.objectContaining({
          preparationDiscardReason: discardReason, totalCalls: 1, totalInput: inputs[0], totalOutput: 100, summarySource: "llm",
        })]);
        expect(applied).toMatchObject({ totalCalls: 1, totalInput: inputs[1], totalOutput: 100, summarySource: "llm" });
      } else {
        expect(applied.preparation).toBe("background");
        expect(discarded).toHaveLength(0);
      }
    }

    await settled();
    expect(compactRequests).toBe(1);
    expect(inputs).toHaveLength(callsAtApply);

    session = SessionManager.inMemory(cwd, undefined, [header("settled-tool-session"), ...session.getBranch()] as FileEntry[]);
    await dispatch(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);
    if (change === "manual-model") {
      // The reader changes after the manual run stages its summary, before the host applies it.
      const applied = appliedRuns.length;
      await commands.get("smart-compact")!.handler("fast", ctx);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(compactRequests).toBe(2);
      expect(appliedRuns).toHaveLength(applied);
      await dispatch(handlers, "session_shutdown", {}, ctx);
      return;
    }
    await loadTools("compaction"); // lazy: the agent loads smart_compact before calling it
    const callsBeforeTool = inputs.length;
    const toolResult = await smartCompactTool.execute(
      "tool-call",
      { mode: "fast" },
      new AbortController().signal,
      () => {},
      ctx,
    );
    const stagedRunId = toolResult.details?.runId;
    expect(stagedRunId).toBeString();
    expect(inputs).toHaveLength(callsBeforeTool + 1);
    const callsAfterTool = inputs.length;

    if (change !== "unchanged" && change !== "stale-tail") {
      // Isolate staged reuse: rejected candidates must fall through to the native
      // host, not silently apply an old plan or make another nested model call.
      settings.smartCompact.autoTrigger = false;
      fs.writeFileSync(settingsFile, JSON.stringify(settings));
      resetConfigCache();
      if (change.startsWith("model")) {
        model.id = "changed-reader";
        model.contextWindow = 16_384;
        model.maxTokens = 2_048;
        if (change === "model-event") await dispatch(handlers, "model_select", {}, ctx);
      }
      if (change === "grown-tail") usageTokens += model.contextWindow;
      if (change === "deferred-tool") tools.set(deferred.name, deferred);
      if (change.startsWith("pivot")) {
        await loadTools("navigation");
        const pivotArgs = { action: "pivot", target: "entry-11", carryover: "PIVOT_CARRYOVER keep the SQLite decision.", message: "PIVOT_NEXT_MESSAGE \u001b[2Jcontinue with the tests." };
        const pivot = await smartNavigationTool.execute("pivot-call", pivotArgs, toolSignal, () => {}, ctx);
        expect(pivot.terminate).toBe(true);
        // The host records the terminating tool batch, then closes the turn.
        session.appendMessage({
          role: "assistant", content: [{ type: "toolCall", id: "pivot-call", name: "smart_navigation", arguments: pivotArgs }],
          api: "openai-responses", provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        });
        const pivotResult = { role: "toolResult" as const, toolCallId: "pivot-call", toolName: "smart_navigation", content: pivot.content, isError: false, timestamp: Date.now() };
        session.appendMessage(pivotResult);
        const originLeaf = session.getLeafId();
        await dispatch(handlers, "turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] }, toolResults: [pivotResult] }, ctx);
        // A stale apply command must not release the queued pivot.
        await commands.get("smart-compact")!.handler("context --apply=stale-nonce", ctx);
        // Pi checks threshold compaction at agent_end, before agent_settled: our own queued pivot pauses it.
        const paused = await dispatch(handlers, "session_before_compact", { type: "session_before_compact", reason: "threshold", signal: new AbortController().signal }, ctx);
        expect(paused?.cancel).toBe(true);
        expect(paused?.compaction).toBeUndefined();
        if (change === "pivot-cancelled") {
          await dispatch(handlers, "input", { type: "input", text: "Take a different direction", source: "interactive" }, ctx);
        }
        await settled();
        // The navigation apply is a zero-delay host prompt; FIFO timers run it before this one.
        await new Promise(resolve => setTimeout(resolve, 0));
        await Promise.all(hostPrompts);
        const leaf = session.getLeafEntry();
        if (change === "pivot-cancelled") {
          expect(hostPrompts).toHaveLength(0);
          expect(session.getLeafId()).toBe(originLeaf);
        } else {
          expect(leaf?.type === "branch_summary" && leaf.parentId === "entry-11" && leaf.summary.includes("PIVOT_CARRYOVER")).toBe(true);
          // Model-written text must not arrive as a user turn.
          const sent = sentMessages.find(item => String(item.message.content).includes("PIVOT_NEXT_MESSAGE"));
          expect(sent?.message.customType).toBe("smart-compact-pivot-message");
          expect(sent?.message.display).toBe(true);
          expect(String(sent?.message.content)).not.toContain("\u001b");
          expect(sent?.options.triggerTurn).toBe(true);
        }
      }
      // Rejected candidates fall through to Pi's native compaction: no staged
      // apply, no nested model call, and a finished or cancelled pivot no longer pauses it.
      const response = await dispatch(handlers, "session_before_compact", {
        type: "session_before_compact",
        reason: "manual", signal: new AbortController().signal,
        customInstructions: change === "instructions" ? "Preserve rollback steps in exact order" : undefined,
        preparation: change === "native-reserve" ? { settings: { reserveTokens: model.contextWindow - 1 } } : undefined,
      }, ctx);
      expect(response).toBeUndefined();
      expect(inputs).toHaveLength(callsAfterTool);
      expect(readMetricsLog().some(entry => entry.runId === stagedRunId && entry.status === "success")).toBe(false);
      await dispatch(handlers, "session_shutdown", {}, ctx);
      return;
    }

    await settled();
    expect(compactRequests).toBe(2);
    expect(inputs).toHaveLength(callsAfterTool);
    expect(appliedRuns).toHaveLength(2);
    expect(appliedRuns[1]!.runId).toBe(stagedRunId);
    expectRunUsage(appliedRuns[1]!.usage, inputs[callsBeforeTool]);
    expect(
      readMetricsLog().filter(
        (entry) =>
          entry.sessionId === "settled-tool-session" &&
          entry.status === "success" &&
          entry.runId === stagedRunId,
      ),
    ).toHaveLength(1);

    await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  }, 15_000);

  function configure(patch: Record<string, unknown>) {
    const file = path.join(home, ".pi", "agent", "settings.json");
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    Object.assign(settings.smartCompact, patch);
    fs.writeFileSync(file, JSON.stringify(settings));
    resetConfigCache();
  }

  it("leaves overflow to Pi before resolving a route when the usage estimate cannot authorize apply", async () => {
    configure({ autoTrigger: true });
    const { pi, handlers } = fakePi();
    smartCompactExtension(pi);
    const calls = installLifecycleModel();
    const ctx = fallbackContext("uncertain-overflow", true);
    const usage = ctx.getContextUsage();
    ctx.getContextUsage = () => ({ ...usage, basis: "uncertain" });
    const routes = spyOn(ctx.modelRegistry, "getAvailable");
    try {
      const event = { type: "session_before_compact", reason: "overflow", signal: new AbortController().signal };
      expect(await dispatch(handlers, "session_before_compact", event, ctx)).toBeUndefined();
      expect(calls).toHaveLength(0);
      expect(routes).not.toHaveBeenCalled();
    } finally {
      routes.mockRestore();
      await dispatch(handlers, "session_shutdown", {}, ctx);
    }
  });

  it.each(["threshold", "overflow", "manual"])(
    "automatic off: staged candidate yields to native on %s, manual still consumes it",
    async reason => {
      configure({ autoTrigger: false, agentToolAccess: "enabled" });
      const { pi, handlers, tools } = fakePi({ active: ["smart_compact"] });
      smartCompactExtension(pi);
      const calls = installLifecycleModel();
      const ctx = { ...fallbackContext("auto-off-" + reason, true), getSystemPrompt: () => "stable" };
      const signal = new AbortController().signal;
      const tool = captureContextTool(tools, "smart_compact");
      const staged = await tool.execute("stage", { mode: "fast" }, signal, undefined, ctx);
      expect(staged.details.runId).toBeString();
      const fire = (r: string) => dispatch(handlers, "session_before_compact", { type: "session_before_compact", reason: r, signal }, ctx);
      const res = await fire(reason);
      const manual = reason === "manual" ? res : await fire("manual");
      if (reason !== "manual") {
        expect(res).toBeUndefined();
        expect(calls).toHaveLength(1);
      }
      expect(manual?.compaction?.details?.runId).toBe(staged.details.runId);
      await dispatch(handlers, "session_shutdown", {}, ctx);
    },
  );

  it.each(["applied", "cancelled", "expired"])("staged tool summary after native compaction: %s", async outcome => {
    configure({ autoTrigger: false, agentToolAccess: "enabled" });
    const now = Date.now;
    let elapsed = 0;
    const clock = outcome === "expired" ? spyOn(Date, "now").mockImplementation(() => now() + elapsed) : undefined;
    const { pi, handlers, tools } = fakePi({ active: ["smart_compact"] });
    smartCompactExtension(pi);
    const calls = installLifecycleModel();
    const ctx = { ...fallbackContext("native-" + outcome, true), getSystemPrompt: () => "stable" };
    const signal = new AbortController().signal;
    const tool = captureContextTool(tools, "smart_compact");
    const stage = () => tool.execute("stage", { mode: "fast" }, signal, undefined, ctx);
    try {
      const first = await stage();
      expect(first.details.runId).toBeString();
      const before = (reason: string) => dispatch(handlers, "session_before_compact", { reason, signal }, ctx);
      expect(await before("threshold")).toBeUndefined();
      if (outcome === "expired") {
        elapsed = 3_600_001;
        expect(await before("manual")).toBeUndefined();
        expect(recentIssues().some(issue => issue.key === "pending.expired")).toBe(true);
      } else if (outcome === "cancelled") {
        await dispatch(handlers, "session_compact_failed", { aborted: true }, ctx);
        expect((await before("manual"))?.compaction.details.runId).toBe(first.details.runId);
      } else {
        await dispatch(handlers, "session_compact", { fromExtension: false, compactionEntry: { id: "native" } }, ctx);
        const fresh = await stage();
        expect(calls).toHaveLength(2);
        expect(fresh.details.runId).not.toBe(first.details.runId);
      }
    } finally {
      clock?.mockRestore();
      await dispatch(handlers, "session_shutdown", {}, ctx);
    }
  });

  it.each(["review", "handoff", "tree", "stable"])(
    "manual branch switch to sibling (%s) never applies an unreviewed summary",
    async where => {
      configure({ autoTrigger: false, requireApproval: true });
      const { pi, commands, handlers } = fakePi({ active: ["smart_compact"] });
      smartCompactExtension(pi);
      installLifecycleModel();
      const base = fallbackContext("branch-switch-" + where, true);
      const original = base.sessionManager.getBranch();
      let branch = original;
      const switchToSibling = () => { branch = original.map((t, i) => i === original.length - 1 ? { ...t, id: "sibling" } : t); };
      let approvals = 0;
      const responses: Array<Promise<any>> = [];
      const ctx: any = {
        ...base, mode: "tui", waitForIdle: async () => {}, getSystemPrompt: () => "stable",
        ui: { ...base.ui, custom: async () => { approvals++; if (where === "review") switchToSibling(); return "apply"; } },
        sessionManager: { ...base.sessionManager, getBranch: () => branch, buildContextEntries: () => branch },
        compact: () => {
          const apply = async () => {
            if (where === "tree") await dispatch(handlers, "session_before_tree", { type: "session_before_tree" }, ctx);
            if (where === "handoff" || where === "tree") switchToSibling();
            if (where === "tree") await dispatch(handlers, "session_tree", { type: "session_tree" }, ctx);
            return dispatch(handlers, "session_before_compact", { type: "session_before_compact", reason: "manual", signal: new AbortController().signal }, ctx);
          };
          responses.push(apply());
        },
      };
      await commands.get("smart-compact")!.handler("fast", ctx);
      const [response] = await Promise.all(responses);
      expect(approvals).toBe(1);
      if (where === "stable") expect(response?.compaction?.details?.runId).toBeString();
      else expect(!responses.length || response?.cancel === true).toBe(true);
      await dispatch(handlers, "session_shutdown", {}, ctx);
    },
  );

  it.each(["superseded", "expired"])("%s apply cannot consume a different run or fall through to Pi", async change => {
    configure({ autoTrigger: false });
    const { pi, commands, handlers } = fakePi({ active: ["smart_compact"] });
    const realNow = Date.now;
    let elapsed = 0;
    const clock = change === "expired" ? spyOn(Date, "now").mockImplementation(() => realNow() + elapsed) : undefined;
    smartCompactExtension(pi);
    installLifecycleModel();
    const requests: Array<{ resume: () => void; result: Promise<any> }> = [];
    const ctx: any = {
      ...fallbackContext("manual-" + change, true), waitForIdle: async () => {}, getSystemPrompt: () => "stable",
      compact() {
        const wait = Promise.withResolvers<void>();
        requests.push({ resume: wait.resolve, result: wait.promise.then(before) });
      },
    };
    const before = () => dispatch(handlers, "session_before_compact", {
      type: "session_before_compact", reason: "manual", signal: new AbortController().signal,
    }, ctx);
    const run = () => commands.get("smart-compact")!.handler("fast", ctx);
    try {
      await run();
      if (change === "superseded") await run();
      else elapsed = 3_600_001;
      requests[0].resume();
      expect(await requests[0].result).toEqual({ cancel: true });
    } finally {
      clock?.mockRestore();
    }
    if (change === "superseded") {
      const unrelated = await dispatch(handlers, "session_before_compact", {
        type: "session_before_compact", reason: "manual", customInstructions: "Keep the changelog",
        signal: new AbortController().signal,
      }, ctx);
      expect(unrelated).toEqual({ cancel: true });
      requests[1].resume();
      expect((await requests[1].result)?.compaction?.details?.runId).toBeString();
    }
    expect(await before()).toBeUndefined();
    await dispatch(handlers, "session_shutdown", {}, ctx);
  });

  it.each(["already-on", "on-after-stage", "off"])(
    "native continuity capsule respects current scrubPii (%s)",
    async mode => {
      const setScrub = (scrubPii: boolean) => configure({ scrubPii });
      setScrub(mode === "already-on");
      const { pi, handlers } = fakePi();
      smartCompactExtension(pi);
      const session = SessionManager.inMemory(cwd);
      const first = session.appendMessage({ role: "user", content: "Check totals", timestamp: 1 });
      const addr = "audit@example.org";
      const block = { v: 1, gen: 1, seq: 1, goal: "Check totals with " + addr, cover: { from: first, to: first }, entries: [] };
      session.appendCompaction("Smart summary", first, 1_000, { engine: "block/1", block });
      const ctx = { cwd, hasUI: false, sessionManager: session, ui: { notify() {}, setWidget() {}, setStatus() {} } };
      const native = session.appendCompaction("Pi summary", first, 1_000);
      await dispatch(handlers, "session_compact", { type: "session_compact", fromExtension: false, compactionEntry: session.getEntry(native) }, ctx);
      const dir = nativeContinuityDir();
      const stored = fs.readdirSync(dir).filter(f => f.endsWith(".json"))
        .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).text).join("\n");
      if (mode === "already-on") expect(stored).not.toContain(addr);
      if (mode === "on-after-stage") setScrub(true);
      const res = await dispatch(handlers, "before_agent_start", { type: "before_agent_start" }, ctx);
      expect(res?.message?.content).toContain("Check totals");
      expect(res.message.content.includes(addr)).toBe(mode === "off");
    },
  );
});
