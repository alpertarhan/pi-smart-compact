import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactionState, ContinuityBlock, LlmMessage, SmartCompactDetails } from "../../shared/src/types.ts";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { deriveProjectIdFromCwd } from "../../shared/src/utils/fingerprint.ts";
import { normalizeFactKey } from "../../shared/src/utils/text.ts";
import { makeTokenEstimator, TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import { runSmartCompact } from "../src/app/run-smart-compact.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { commitAppliedCompaction } from "../src/app/steps/persist.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { __resetProcessCalibrationForTests } from "../src/infra/services.ts";
import { loadScopedCompactionState, loadScopedLoopOverrides, paddedOverrideState, saveCompactionState } from "../src/utils/state.ts";
import { emptyBlock } from "../src/engine/block.ts";
import { makeState } from "./fixtures.ts";

const model = { id: "pins", provider: "openai", api: "openai-responses", contextWindow: 100_000, maxTokens: 8_192 } as Model<Api>;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (id: string, command: string) =>
  ({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }], api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 1, usage });
const result = (id: string, text: string, isError = false) =>
  ({ role: "toolResult", toolCallId: id, toolName: "bash", isError, content: [{ type: "text", text }], timestamp: 2 });
const turn = (manager: SessionManager, index: number) => {
  manager.appendMessage({ role: "user", content: "Keep the release checklist. " + "Detail about this step. ".repeat(600), timestamp: 10 + index * 2 });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: 11 + index * 2, usage,
  });
};

const originalHome = process.env.HOME;
let home: string;
let cwd: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-pins-home-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "psc-pins-project-"));
  process.env.HOME = home;
  // Earlier tests train the process-wide token estimate; the pre-run feasibility check reads it.
  __resetProcessCalibrationForTests();
  resetConfigCache();
});
afterEach(() => {
  resetLlmClient();
  process.env.HOME = originalHome;
  resetConfigCache();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

/** Two failing commands, then generation one committed with one open issue per command, then both commands pass. */
function committedGenerationOne(retry = true) {
  const manager = SessionManager.inMemory(cwd);
  for (let index = 0; index < 2; index++) turn(manager, index);
  manager.appendMessage(call("c1", "bun test") as never);
  manager.appendMessage(result("c1", "1 fail", true) as never);
  manager.appendMessage(call("c0", "bun run build") as never);
  manager.appendMessage(result("c0", "1 fail", true) as never);
  const headId = manager.getLeafId()!;
  const issue = (id: string, text: string, sig: string) =>
    ({ id, kind: "issue", text, status: "open", origin: "observed", sig, ev: [], gen: 1, born: 1 }) as ContinuityBlock["entries"][number];
  const block: ContinuityBlock = {
    // The engine leaves the counter past the ids it assigned.
    ...emptyBlock(), gen: 1, seq: 3,
    entries: [issue("i1", "bun test fails", "execute\0bash\0bun test"), issue("i2", "bun run build fails", "execute\0bash\0bun run build")],
  };
  manager.appendCompaction("Generation one handoff.", headId, 60_000, { engine: "block/1", method: "eesv", topics: [], block } as never);
  if (retry) {
    manager.appendMessage(call("c2", "bun test") as never);
    manager.appendMessage(result("c2", "ok") as never);
  }
  manager.appendMessage(call("c3", "bun run build") as never);
  manager.appendMessage(result("c3", "ok") as never);
  for (let index = 2; index < 16; index++) turn(manager, index);
  // Usage as the host would report it at generation two: only what is still in context after the
  // first compaction, estimated by the session's own estimator, at eighty percent of the window.
  const estimator = makeTokenEstimator(model.provider, model.id, new TokenCalibrationStore());
  const branch = manager.getBranch();
  const active = branch.slice(branch.findIndex((entry) => (entry as { type?: string }).type === "compaction") + 1);
  const tokens = active.reduce((sum, entry) => {
    const message = (entry as { message?: LlmMessage }).message;
    return sum + (message ? estimator.message(message) : 0);
  }, 0);
  return { manager, headId, projectId: deriveProjectIdFromCwd(cwd)!, sessionId: manager.getSessionId(), usage: { tokens, contextWindow: tokens / 0.8, percent: 80 } };
}

/** Generation two on the block path, through the run entry, with a model that answers every call. */
async function generationTwo(manager: SessionManager, usage: { tokens: number; contextWindow: number; percent: number }, ops: unknown[] = []): Promise<SmartCompactDetails> {
  const reply = JSON.stringify({ ops, done: [{ t: "The checklist is kept", s: "observed" }], inFlight: [], next: [] });
  setLlmClient({ complete: async () => ({ role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" }) as never });
  const ctx = {
    cwd, hasUI: false, model, sessionManager: manager,
    ui: { notify() { }, setWidget() { }, setStatus() { } },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline", headers: {} }) },
    getContextUsage: () => usage,
    compact: () => { },
  } as unknown as ExtensionContext;
  const outcome = await runSmartCompact({
    ctx, summaryModel: model, segModel: model, mode: "fast", autoTriggered: true,
    config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, requireApproval: false, backupEnabled: false },
    pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false }, cancellationOut: { value: null }, abortSignal: new AbortController().signal,
  });
  if (outcome.kind !== "staged") throw new Error("generation two did not stage: " + JSON.stringify(outcome));
  return outcome.pending.details;
}
const statuses = (details: SmartCompactDetails) => Object.fromEntries(details.block!.entries.map((entry) => [entry.id, entry.status]));
const pin = (text: string) => ({ id: "i1", summaryKey: normalizeFactKey(text), pinned: true });

describe("a pinned constraint survives into the next block generation", () => {
  it("when the pin sits in the engine's own sidecar, which the state reader skips (schema 3)", async () => {
    const one = committedGenerationOne();
    const sidecar = paddedOverrideState({ schemaVersion: 2, projectId: one.projectId, sessionId: one.sessionId, branchHeadId: one.headId }, [pin("bun test fails")]);
    expect(saveCompactionState(one.projectId, sidecar)).toBe(true);
    // The state reader keeps the older releases' semantics: it ignores that file.
    expect(loadScopedCompactionState({ projectId: one.projectId, sessionId: one.sessionId }, [one.headId])).toBeNull();
    expect(statuses(await generationTwo(one.manager, one.usage))).toEqual({ i1: "open", i2: "closed" });
  });

  it("when an older state file records the pin, which the state reader loads (schema 2)", async () => {
    const one = committedGenerationOne();
    const state: CompactionState = makeState({
      scope: { schemaVersion: 2, projectId: one.projectId, sessionId: one.sessionId, branchHeadId: one.headId },
      loopOverrides: [pin("bun test fails")],
    });
    expect(saveCompactionState(one.projectId, state)).toBe(true);
    expect(loadScopedCompactionState({ projectId: one.projectId, sessionId: one.sessionId }, [one.headId])).toMatchObject({ scope: { schemaVersion: 2 } });
    expect(statuses(await generationTwo(one.manager, one.usage))).toEqual({ i1: "open", i2: "closed" });
  });
});

it("matches positional pins by summary, not by the new issue id", async () => {
  const one = committedGenerationOne();
  const state = makeState({
    scope: { schemaVersion: 2, projectId: one.projectId, sessionId: one.sessionId, branchHeadId: one.headId },
    loopOverrides: [{ ...pin("bun test fails"), id: "loop-9" }],
  });
  expect(saveCompactionState(one.projectId, state)).toBe(true);
  expect(statuses(await generationTwo(one.manager, one.usage))).toEqual({ i1: "open", i2: "closed" });
});

it("a dismissal closes an unresolved issue even if it was pinned", async () => {
  const one = committedGenerationOne(false);
  const scope = { schemaVersion: 3 as const, projectId: one.projectId, sessionId: one.sessionId, branchHeadId: one.headId };
  expect(saveCompactionState(one.projectId, paddedOverrideState(scope, [{ ...pin("bun test fails"), status: "resolved" }]))).toBe(true);
  const details = await generationTwo(one.manager, one.usage);
  expect(statuses(details)).toEqual({ i1: "closed", i2: "closed" });
  expect(details.block?.notes).toContain("user dismissed i1");
  expect(details.openLoops).toEqual([]);
});

it.each(["close", "supersede"])("the reducer cannot %s a pinned issue or reset its priority", async op => {
  const one = committedGenerationOne();
  const scope = { schemaVersion: 3 as const, projectId: one.projectId, sessionId: one.sessionId, branchHeadId: one.headId };
  expect(saveCompactionState(one.projectId, paddedOverrideState(scope, [{ ...pin("bun test fails"), priority: "high" }]))).toBe(true);
  const details = await generationTwo(one.manager, one.usage, [{ op, id: "i1", ev: ["m1"], text: "skip this" }]);
  expect(statuses(details)).toEqual({ i1: "open", i2: "closed" });
  expect(details.openLoops).toMatchObject([{ id: "i1", priority: "high" }]);
});

it.each(["before", "after"])("keeps the newer pin choices when status saves %s staging", async when => {
  const scope = { schemaVersion: 3 as const, projectId: "pin-commit", sessionId: "s1", branchHeadId: "H" };
  const first = pin("bun test fails");
  const edits = [{ ...first, pinned: false }, { ...pin("bun run build fails"), id: "i2" }];
  const staged = paddedOverrideState(scope, [first]);
  const saved = paddedOverrideState(scope, edits);
  const older = when === "before" ? saved : staged;
  older.updatedAt = Date.now() - 1_000;
  expect(saveCompactionState(scope.projectId, saved)).toBe(true);
  expect(await commitAppliedCompaction({
    runId: "pin-commit", summary: "s", firstKeptEntryId: "H", originBranchHeadId: "H", tokensBefore: 1,
    details: {} as never, sessionId: scope.sessionId, projectId: scope.projectId, compactionState: staged,
  })).toEqual([]);
  expect(loadScopedLoopOverrides(scope)).toEqual(when === "before" ? [first] : edits);
  expect(loadScopedCompactionState(scope)).toBeNull();
});

describe("the pin reader takes the newest snapshot on the ancestry, of either schema", () => {
 it("reads schema 2 and schema 3 and leaves the state reader alone", () => {
  const scope = { projectId: "pin-reader-project", sessionId: "s1" };
  expect(loadScopedLoopOverrides(scope, ["h1"])).toBeNull();
  const engineSidecar = paddedOverrideState({ schemaVersion: 2, ...scope, branchHeadId: "h1" }, [pin("bun test fails")]);
  expect(saveCompactionState(scope.projectId, engineSidecar)).toBe(true);
  expect(loadScopedLoopOverrides(scope, ["h1"])).toEqual([pin("bun test fails")]);
  expect(loadScopedCompactionState(scope, ["h1"])).toBeNull();
  const older: CompactionState = makeState({
   scope: { schemaVersion: 2, ...scope, branchHeadId: "h0" },
   loopOverrides: [{ id: "i9", summaryKey: "release checklist", pinned: false }],
  });
  expect(saveCompactionState(scope.projectId, older)).toBe(true);
  // Newest first: the engine's own sidecar wins over an older state on the same ancestry.
  expect(loadScopedLoopOverrides(scope, ["h0", "h1"])).toEqual([pin("bun test fails")]);
  expect(loadScopedLoopOverrides(scope, ["h0"])).toEqual([{ id: "i9", summaryKey: "release checklist", pinned: false }]);
  expect(loadScopedCompactionState(scope, ["h0", "h1"])).toMatchObject({ scope: { schemaVersion: 2, branchHeadId: "h0" } });
 });
});
