import { describe, expect, it } from "bun:test";
import { estimateFinalSummaryAllowance, planCompactionWindow, planTrimmedWindow, resolveCompactionWindow } from "../src/app/steps/window.ts";
import type { PreparedRc } from "../src/app/run-context.ts";
import type { LlmMessage, SessionMessageEntry } from "../../shared/src/types.ts";
import { getProviderCaps, makeReaderTokenEstimator,
  makeTokenEstimator, TokenCalibrationStore } from "../../shared/src/utils/tokens.ts";
import { DEFAULT_CONFIG, POST_SUMMARY_RESERVE_RATIO, PROFILES } from "../../shared/src/constants.ts";
import { verifyCompactionYield } from "../src/domain/yield-gate.ts";
import { fakeModel, makeAssistantMessage, makeUserMessage } from "./fixtures.ts";
import { buildSessionContext, type ContextUsage, convertToLlm, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { planPreflightWindow, prepareManualPreflightContext, preparePreflightProfile } from "../src/app/preflight.ts";
import { createServices } from "../src/infra/services.ts";
import { trackedComplete } from "../src/utils/llm-call.ts";
import { recoverSessionLog } from "../src/app/steps/recover.ts";

function messageEntry(
  id: string,
  parentId: string | null,
  message: LlmMessage,
): SessionMessageEntry & { parentId: string | null; timestamp: string } {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-06-15T00:00:00.000Z",
    message,
  };
}

function makePreparedRc(branch: SessionMessageEntry[], keepRecentTokens = 30_000): PreparedRc {
  return {
    ctx: {
      cwd: "/tmp/pi-smart-compact-test",
      model: { contextWindow: 150_000 },
      getContextUsage: () => ({ tokens: 135_000, contextWindow: 150_000, percent: 90 }),
      sessionManager: {
        getBranch: () => branch,
        buildContextEntries: () => branch,
        getSessionId: () => "test-session",
      },
    },
    estimator: makeTokenEstimator("openai", "test", new TokenCalibrationStore()),
    readerEstimator: makeReaderTokenEstimator({ provider: "openai", id: "test", api: "openai-responses" }, new TokenCalibrationStore()),
    profileCfg: {
      keepRecentTokens,
      summaryBudgetTokens: 6_000,
      singlePassMaxTokens: 30_000,
      batchMaxTokens: 24_000,
    },
    config: { minContextPercent: 60 },
    flags: { verbose: false, dryRun: false, autoTriggered: false, skipCompact: true, force: true },
    notify: () => { },
    stage: "prepared",
  } as unknown as PreparedRc;
}

describe("resolveCompactionWindow tool-result boundary", () => {
  it("skips a live run before any model work on an uncertain usage basis", () => {
    const branch = Array.from({ length: 12 }, (_, i) =>
      messageEntry("m" + i, i ? "m" + (i - 1) : null, makeUserMessage("Evidence. ".repeat(4_000))));
    const rc = makePreparedRc(branch, 1_000);
    const measured = rc.ctx.getContextUsage();
    expect(resolveCompactionWindow(rc)).not.toBeNull();
    const uncertain = makePreparedRc(branch, 1_000);
    uncertain.ctx.getContextUsage = () => ({ ...measured!, basis: "uncertain" });
    expect(resolveCompactionWindow(uncertain)).toBeNull();
  });

  it("shortens fewer outputs when all of them together would leave nothing to summarize", () => {
    const msgs = Array.from({ length: 24 }, (_, i) => messageEntry("m" + i, i ? "m" + (i - 1) : null,
      i % 2 ? { role: "toolResult", toolCallId: "c" + i, toolName: "bash", content: [{ type: "text", text: "line\n".repeat(4_000) }], timestamp: i } : makeUserMessage("Request " + i)));
    const estimator = makeTokenEstimator("anthropic", "claude-opus-5-5");
    const messageTokens = msgs.map(entry => estimator.message(entry.message));
    const totalTokens = messageTokens.reduce((sum, tokens) => sum + tokens, 0);
    const input = { msgs, branch: msgs, messageTokens, totalTokens, modelContextWindow: totalTokens * 1.1, mode: "balanced" as const,
      profileCfg: { ...PROFILES.balanced, keepRecentTokens: 1_000 }, force: false, finalSummaryAllowanceTokens: 500 };
    const all = msgs.slice(0, 20).filter((_, i) => i % 2).map(entry => ({ id: entry.id, callId: "", text: "", marker: "[Archived]" }));
    const untrimmed = planTrimmedWindow(input, estimator, []);
    const { plan, trims } = planTrimmedWindow(input, estimator, all);
    expect(untrimmed.plan.viable).toBe(true);
    expect(plan.viable).toBe(true);
    expect(trims.length).toBeGreaterThan(0);
    expect(trims.length).toBeLessThan(all.length);
    expect(plan.keepFrom).toBeLessThan(untrimmed.plan.keepFrom);
    expect(plan.projectedAfterTokens).toBeLessThanOrEqual(plan.targetAfterTokens);
  });

  it("preserves every host-visible entry through preview, planning, and recovery", async () => {
    const branch: SessionEntry[] = [
      { type: "custom_message", id: "custom", parentId: null, timestamp: "2026-01-01T00:00:00Z", customType: "smart-compact-restore", content: "RESTORED_SENTINEL: schema 7 is mandatory", display: false },
      { type: "branch_summary", id: "branch", parentId: "custom", timestamp: "2026-01-01T00:00:00Z", fromId: "old", summary: "BRANCH_SENTINEL: port 9123" },
      { type: "custom", id: "private", parentId: "branch", timestamp: "2026-01-01T00:00:00Z", customType: "private-state", data: "NOT_LLM_VISIBLE" },
      ...Array.from({ length: 15 }, (_, i) => messageEntry("msg-" + i, i ? "msg-" + (i - 1) : "private", { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: ("Work item " + i + " ").repeat(1300) }], timestamp: i })) as SessionEntry[],
    ];
    const rc = makePreparedRc(branch as unknown as SessionMessageEntry[], 6_000);
    // Partial usage probe: only tokens drives this path; contextWindow/percent stay absent.
    rc.ctx.getContextUsage = () => ({ tokens: 70_000 }) as unknown as ContextUsage;
    const preview = prepareManualPreflightContext(rc.ctx, fakeModel("test", undefined, "openai"), new TokenCalibrationStore());
    const window = resolveCompactionWindow(rc)!;
    expect(window).not.toBeNull();
    expect(preview.msgs.map(e => e.id)).toEqual(window.msgs.map(e => e.id));
    const recovered = await recoverSessionLog(window);
    const host = convertToLlm(buildSessionContext(branch).messages) as typeof recovered.llmMessages;
    expect(recovered.llmMessages).toEqual(host.slice(0, window.keepFrom));
    expect(JSON.stringify(recovered.llmMessages)).toContain("RESTORED_SENTINEL");
    expect(JSON.stringify(recovered.llmMessages)).toContain("BRANCH_SENTINEL");
    expect(JSON.stringify(recovered.llmMessages)).not.toContain("NOT_LLM_VISIBLE");
  });

  it("does not compact the only user turn just to retain a trailing tool result", () => {
    const toolCallId = "call_test|fc_test";
    const toolCall: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: toolCallId,
          name: "bash",
          arguments: { command: "echo ok" },
        },
      ],
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-5.5",
      stopReason: "toolUse",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 2,
    };
    const branch: SessionMessageEntry[] = [
      messageEntry("m1-user", null, {
        role: "user",
        content: [{ type: "text", text: "please run a tool" }],
        timestamp: 1,
      }),
      messageEntry("m2-assistant-toolcall", "m1-user", toolCall),
      messageEntry("m3-tool-result", "m2-assistant-toolcall", {
        role: "toolResult",
        toolCallId,
        toolName: "bash",
        content: [{ type: "text", text: "ok\n" }],
        isError: false,
        timestamp: 3,
      }),
    ];

    const result = resolveCompactionWindow(makePreparedRc(branch));

    expect(result).toBeNull();
  });

  it("warns instead of silently blocking an immediate repeated manual compaction", () => {
    const notices: string[] = [];
    const branch = [
      messageEntry("u1", null, { role: "user", content: [{ type: "text", text: "recent request" }] }),
      messageEntry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "recent response" }] }),
      messageEntry("u2", "a1", { role: "user", content: [{ type: "text", text: "latest request" }] }),
    ];
    const rc = makePreparedRc(branch);
    rc.notify = message => { notices.push(message); };

    expect(resolveCompactionWindow(rc)).toBeNull();
    expect(notices.join(" ")).toContain("no older prefix is available");
  });

  it("backs up when the token window naturally starts at a toolResult", () => {
    const toolCallId = "call_cut|fc_cut";
    const branch: SessionMessageEntry[] = [
      messageEntry("m1-user", null, {
        role: "user",
        content: [{ type: "text", text: "please run a tool" }],
        timestamp: 1,
      }),
      messageEntry("m2-assistant-toolcall", "m1-user", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: toolCallId,
            name: "bash",
            arguments: { command: "echo ok" },
          },
        ],
        timestamp: 2,
      }),
      messageEntry("m3-tool-result", "m2-assistant-toolcall", {
        role: "toolResult",
        toolCallId,
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 3,
      }),
    ];

    const result = resolveCompactionWindow(makePreparedRc(branch, 1));

    expect(result).toBeNull();
  });

  it("summarizes a complete tool exchange when retaining it would exceed the target", () => {
    const callId = "hard-adjust";
    const branch = [
      messageEntry("old-user", null, { role: "user", content: [{ type: "text", text: "old" }] }),
      messageEntry("old-answer", "old-user", { role: "assistant", content: [{ type: "text", text: "old answer" }] }),
      messageEntry("call", "old-answer", { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "x" } }] }),
      messageEntry("result", "call", { role: "toolResult", toolCallId: callId, toolName: "read", content: [{ type: "text", text: "result" }] }),
      messageEntry("tail", "result", { role: "assistant", content: [{ type: "text", text: "tail" }] }),
    ];
    const rc = makePreparedRc(branch, 350);
    rc.profileCfg.summaryBudgetTokens = 10;

    const plan = planCompactionWindow({
      msgs: branch,
      branch,
      messageTokens: [1_000, 1_000, 100, 100, 300],
      totalTokens: 2_500,
      modelContextWindow: 10_000,
      mode: "thorough",
      profileCfg: rc.profileCfg,
      force: true,
    });

    expect(plan.hardBoundaryAdjusted).toBeTrue();
    expect(plan.keepFrom).toBe(4);
    expect(plan.retentionTargetTokens).toBe(400);
    expect(plan.retainedTokens).toBe(300);
    expect(plan.reason).toBe("viable");
  });

  it("summarizes non-portable tool exchanges out of the live provider tail", () => {
    const wrapperId = "parallel-wrapper";
    const branch = [
      messageEntry("old-user", null, { role: "user", content: [{ type: "text", text: "old context" }] }),
      messageEntry("read-call", "old-user", {
        role: "assistant",
        content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } }],
      }),
      messageEntry("read-result", "read-call", {
        role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "source" }],
      }),
      messageEntry("wrapper-call", "read-result", {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: wrapperId,
          name: "multi_tool_use.parallel",
          arguments: { tool_uses: [{ id: "nested-1", recipient_name: "functions.read", parameters: { path: "src/a.ts" } }] },
        }],
      }),
      messageEntry("wrapper-result", "wrapper-call", {
        role: "toolResult", toolCallId: wrapperId, toolName: "multi_tool_use.parallel", content: [{ type: "text", text: "done" }],
      }),
      messageEntry("safe-user", "wrapper-result", { role: "user", content: [{ type: "text", text: "continue safely" }] }),
      messageEntry("safe-answer", "safe-user", { role: "assistant", content: [{ type: "text", text: "ready" }] }),
    ];
    const rc = makePreparedRc(branch, 800);
    rc.profileCfg.summaryBudgetTokens = 10;

    const plan = planCompactionWindow({
      msgs: branch,
      branch,
      messageTokens: [1_000, 300, 300, 100, 100, 100, 100],
      totalTokens: 2_000,
      modelContextWindow: 10_000,
      mode: "thorough",
      profileCfg: rc.profileCfg,
      force: true,
    });

    expect(plan.keepFrom).toBe(5);
    expect(plan.hardBoundaryAdjusted).toBeTrue();
    expect(plan.reason).toBe("viable");
  });

  it("fails closed when no message remains after a non-portable tool exchange", () => {
    const branch = [
      messageEntry("old-user", null, { role: "user", content: [{ type: "text", text: "old context" }] }),
      messageEntry("wrapper-call", "old-user", {
        role: "assistant",
        content: [{ type: "toolCall", id: "wrapper", name: "multi_tool_use.parallel", arguments: {} }],
      }),
      messageEntry("wrapper-result", "wrapper-call", {
        role: "toolResult", toolCallId: "wrapper", toolName: "multi_tool_use.parallel", content: [{ type: "text", text: "done" }],
      }),
    ];
    const rc = makePreparedRc(branch, 200);
    rc.profileCfg.summaryBudgetTokens = 10;

    const plan = planCompactionWindow({
      msgs: branch,
      branch,
      messageTokens: [1_000, 100, 100],
      totalTokens: 1_200,
      modelContextWindow: 10_000,
      mode: "thorough",
      profileCfg: rc.profileCfg,
      force: true,
    });

    expect(plan.viable).toBeFalse();
    expect(plan.reason).toBe("unsafe-tool-boundary");
  });

  it("counts large tool-call arguments in the recent-tail budget", () => {
    const branch: SessionMessageEntry[] = [];
    for (let i = 0; i < 100; i++) {
      branch.push(messageEntry("a" + i, i ? "r" + (i - 1) : null, {
        role: "assistant",
        content: [{ type: "toolCall", id: "w" + i, name: "write", arguments: { path: "src/f" + i + ".ts", content: "x".repeat(2000) } }],
      }));
      branch.push(messageEntry("r" + i, "a" + i, {
        role: "toolResult", toolCallId: "w" + i, content: [{ type: "text", text: "ok" }],
      }));
    }

    const rc = makePreparedRc(branch, 20_000);
    const estimated = branch.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.ctx.model = fakeModel("tool-test", estimated * 2, "test");
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: estimated * 2, percent: 50 });
    const result = resolveCompactionWindow(rc);

    expect(result).not.toBeNull();
    expect(branch.length - result!.keepFrom).toBeGreaterThan(50);
    expect(result!.accTokens).toBeGreaterThanOrEqual(20_000);
  });

  it("does not emit a compaction if the first kept entry would still be a toolResult", () => {
    const branch: SessionMessageEntry[] = [
      messageEntry("m1-user", null, {
        role: "user",
        content: [{ type: "text", text: "please run a tool" }],
        timestamp: 1,
      }),
      messageEntry("m2-assistant", "m1-user", {
        role: "assistant",
        content: [{ type: "text", text: "running it" }],
        timestamp: 2,
      }),
      messageEntry("m3-orphan-tool-result", "m2-assistant", {
        role: "toolResult",
        toolCallId: "missing-call",
        toolName: "bash",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 3,
      }),
    ];

    const result = resolveCompactionWindow(makePreparedRc(branch));

    expect(result).toBeNull();
  });

  it("uses Pi's compaction-aware active entries instead of append-only history", () => {
    const active = [
      messageEntry("active-1", null, { role: "user", content: [{ type: "text", text: "old " + "x".repeat(140_000) }] }),
      messageEntry("active-2", "active-1", { role: "assistant", content: [{ type: "text", text: "old answer" }] }),
      messageEntry("active-3", "active-2", { role: "user", content: [{ type: "text", text: "recent request" }] }),
      messageEntry("active-4", "active-3", { role: "assistant", content: [{ type: "text", text: "recent answer" }] }),
      messageEntry("active-5", "active-4", { role: "user", content: [{ type: "text", text: "latest request" }] }),
      messageEntry("active-6", "active-5", { role: "assistant", content: [{ type: "text", text: "latest answer" }] }),
    ];
    const rc = makePreparedRc([], 1);
    const estimated = active.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: 150_000, percent: estimated / 1_500 });
    rc.profileCfg.summaryBudgetTokens = 100;
    rc.ctx.sessionManager.getBranch = () => [
      messageEntry("summarized", null, makeUserMessage("ALREADY_SUMMARIZED_RAW")),
      ...active.map((entry, index) => index === 0 ? { ...entry, parentId: "summarized" } : entry),
      { type: "compaction", id: "previous", parentId: "active-6", timestamp: "2026-01-01T00:00:00Z", summary: "Preserved prior facts", firstKeptEntryId: "active-1", tokensBefore: estimated },
    ] as unknown as SessionEntry[];
    rc.ctx.sessionManager.buildContextEntries = () => { throw new Error("use the native projection, not entry-by-entry conversion"); };

    const result = resolveCompactionWindow(rc);

    expect(result?.msgs.map(message => message.id)).toEqual(["previous", ...active.map(message => message.id)]);
    expect(JSON.stringify(result?.msgs)).not.toContain("ALREADY_SUMMARIZED_RAW");
    expect(result?.toCompact.length).toBeGreaterThan(0);
  });

  it("keeps the two most recent user turns when that soft boundary fits", () => {
    const branch = [
      messageEntry("u1", null, { role: "user", content: [{ type: "text", text: "first " + "x".repeat(30_000) }] }),
      messageEntry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "first answer " + "x".repeat(30_000) }] }),
      messageEntry("u2", "a1", { role: "user", content: [{ type: "text", text: "second" }] }),
      messageEntry("a2", "u2", { role: "assistant", content: [{ type: "text", text: "second answer" }] }),
      messageEntry("u3", "a2", { role: "user", content: [{ type: "text", text: "third" }] }),
      messageEntry("a3", "u3", { role: "assistant", content: [{ type: "text", text: "third answer" }] }),
    ];
    const rc = makePreparedRc(branch, 130);
    const estimated = branch.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.profileCfg.summaryBudgetTokens = 10;
    rc.ctx.model = fakeModel("soft", estimated * 4, "test");
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: estimated * 4, percent: 25 });

    const result = resolveCompactionWindow(rc)!;
    expect(result.keepFrom).toBeLessThanOrEqual(branch.findIndex(entry => entry.id === "u2"));
    expect(result.compactionPlan.relaxedSoftBoundaries).not.toContain("recent-user-turn");
  });

  it("protects human turns, not trailing custom messages, without changing the raw tail", () => {
    const branch = [
      messageEntry("u1", null, { role: "user", content: [{ type: "text", text: "first " + "x".repeat(60_000) }] }),
      messageEntry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "first answer " + "x".repeat(60_000) }] }),
      messageEntry("u2", "a1", { role: "user", content: [{ type: "text", text: "second request" }] }),
      messageEntry("a2", "u2", { role: "assistant", content: [{ type: "text", text: "second answer " + "x".repeat(30_000) }] }),
      messageEntry("u3", "a2", { role: "user", content: [{ type: "text", text: "third request" }] }),
      messageEntry("a3", "u3", { role: "assistant", content: [{ type: "text", text: "third answer" }] }),
      { type: "custom_message", id: "c1", parentId: "a3", timestamp: "2026-01-01T00:00:00Z", customType: "agent_mesh", content: "Peer status: review round requested on the open PR.", display: true },
      { type: "custom_message", id: "c2", parentId: "c1", timestamp: "2026-01-01T00:00:00Z", customType: "ad-process:notification", content: "Process build exited with code 0.", display: true },
    ] as unknown as SessionMessageEntry[];
    const rc = makePreparedRc(branch, 100);
    rc.profileCfg.summaryBudgetTokens = 10;
    rc.ctx.getContextUsage = () => ({ tokens: 40_000, contextWindow: 150_000, percent: 27 });

    const result = resolveCompactionWindow(rc)!;

    // The token budget already ends the tail at a2; the second-latest human turn (u2) is older.
    expect(result.firstKeptId).toBe("a2");
    expect(result.compactionPlan.relaxedSoftBoundaries).toContain("recent-user-turn");
  });

  it("summarizes an old prefix of one long user turn when the full turn exceeds the tail budget", () => {
    const branch: SessionMessageEntry[] = [
      messageEntry("long-turn-user", null, {
        role: "user",
        content: [{ type: "text", text: "Implement the requested feature without losing the active constraints." }],
      }),
    ];
    for (let index = 0; index < 45; index++) {
      const parentId = branch.at(-1)!.id;
      branch.push(messageEntry("long-turn-call-" + index, parentId, {
        role: "assistant",
        content: [{ type: "toolCall", id: "long-call-" + index, name: "bash", arguments: { command: "echo " + index } }],
      }));
      branch.push(messageEntry("long-turn-result-" + index, "long-turn-call-" + index, {
        role: "toolResult",
        toolCallId: "long-call-" + index,
        toolName: "bash",
        content: [{ type: "text", text: "result " + index + " " + "x".repeat(8_000) }],
        isError: false,
      }));
    }
    branch.push(messageEntry("long-turn-tail", branch.at(-1)!.id, {
      role: "assistant",
      content: [{ type: "text", text: "Current implementation status and next action." }],
    }));

    const rc = makePreparedRc(branch, 10_000);
    const estimated = branch.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.profileCfg.summaryBudgetTokens = 3_000;
    rc.ctx.model = fakeModel("long-turn", estimated * 2, "test");
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: estimated * 2, percent: 50 });

    const result = resolveCompactionWindow(rc)!;

    expect(result.firstKeptId).not.toBe("long-turn-user");
    expect(result.toCompact.some(entry => entry.id === "long-turn-user")).toBeTrue();
    expect(result.compactionPlan.relaxedSoftBoundaries).toContain("recent-user-turn");
    expect(result.msgs[result.keepFrom].message.role).not.toBe("toolResult");
    expect(result.compactionPlan.projectedYield).toBeGreaterThanOrEqual(0.1);
  });

  it("manually compacts a 219K session on a 1M window without requiring aggressive mode", () => {
    const notices: string[] = [];
    const branch = Array.from({ length: 100 }, (_, index) => messageEntry(
      "large-" + index,
      index ? "large-" + (index - 1) : null,
      {
        role: index % 5 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: "message " + index + " " + "x".repeat(8_000) }],
      },
    ));
    const rc = makePreparedRc(branch, 30_000);
    rc.mode = "thorough";
    rc.profile = "light";
    rc.profileCfg.summaryBudgetTokens = 10_000;
    rc.ctx.model = fakeModel("million", 1_000_000, "test");
    rc.ctx.getContextUsage = () => ({ tokens: 219_000, contextWindow: 1_000_000, percent: 21.9 });
    rc.notify = message => { notices.push(message); };

    const result = resolveCompactionWindow(rc);

    expect(result).not.toBeNull();
    expect(result!.compactTokens).toBeGreaterThan(100_000);
    expect(result!.accTokens).toBeGreaterThanOrEqual(30_000);
    expect(notices.join(" ")).toContain("Manual compaction override at 22%");
    expect(notices.join(" ")).toContain("the minimum saving still applies");
  });

  it("accepts a manual absolute-tail plan even when fixed context exceeds the relative mode target", () => {
    const branch = Array.from({ length: 120 }, (_, index) => messageEntry(
      "fixed-" + index,
      index ? "fixed-" + (index - 1) : null,
      {
        role: index % 40 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: "message " + index + " " + "x".repeat(10_000) }],
      },
    ));
    const rc = makePreparedRc(branch, 30_000);
    rc.mode = "thorough";
    rc.profile = "light";
    rc.profileCfg.summaryBudgetTokens = 10_000;
    rc.ctx.model = fakeModel("million-fixed", 1_000_000, "test");
    rc.ctx.getContextUsage = () => ({ tokens: 900_000, contextWindow: 1_000_000, percent: 90 });

    const result = resolveCompactionWindow(rc)!;
    const plan = result.compactionPlan;

    expect(plan.viable).toBeTrue();
    expect(plan.projectedAfterTokens).toBeGreaterThan(500_000);
    expect(plan.projectedYield).toBeGreaterThanOrEqual(0.1);
    expect(plan.fixedContextTokens).toBeGreaterThan(500_000);
    expect(plan.summaryBudgetTokens).toBe(10_000);
    expect(plan.targetAfterTokens).toBe(
      plan.fixedContextTokens + plan.retentionTargetTokens + plan.finalSummaryAllowanceTokens!,
    );
    expect(plan.projectedAfterTokens).toBeLessThanOrEqual(plan.targetAfterTokens);
    expect(plan.hardBoundaryAdjusted).toBeFalse();
  });

  it("reserves post-synthesis state overhead and admits the reported near-target result", () => {
    const branch = [
      messageEntry("old", null, { role: "user", content: [{ type: "text", text: "old context" }] }),
      messageEntry("recent", "old", { role: "assistant", content: [{ type: "text", text: "recent context" }] }),
      messageEntry("tail", "recent", { role: "assistant", content: [{ type: "text", text: "tail" }] }),
    ];
    const profileCfg = {
      summaryBudgetTokens: 6_000, keepRecentTokens: 20_000,
      singlePassMaxTokens: 30_000, batchMaxTokens: 24_000,
    };
    const plan = planCompactionWindow({
      msgs: branch, branch, messageTokens: [49_492, 20_008, 500], totalTokens: 70_000,
      modelContextWindow: 70_020, mode: "balanced", profileCfg,
      force: false,
    });

    expect(plan.targetAfterTokens).toBe(28_008);
    expect(plan.retainedTokens).toBe(20_508);
    expect(plan.projectedAfterTokens).toBe(28_008);
    expect(verifyCompactionYield(70_000, 7_347, plan).estimatedAfterTokens).toBe(27_855);
  });

  it("charges the full reducer request without pricing its framing into the next reader window", async () => {
    const model = fakeModel("same-route", 1_048_576, "openai");
    const branch = Array.from({ length: 300 }, (_, i) =>
      messageEntry("m" + i, i ? "m" + (i - 1) : null, makeUserMessage("x".repeat(760))));
    const ctx = makePreparedRc(branch).ctx;
    const measured = { tokens: 59_349, contextWindow: model.contextWindow, percent: 5.66 };
    const reader = { ...ctx, model, getContextUsage: () => measured };
    const services = createServices({ llm: { complete: async () => makeAssistantMessage("ok", {
      usage: { input: 12_312, cacheRead: 20_000, cacheWrite: 1_000, output: 5 },
    }) } });
    const { tokenCalibration } = services;
    const preview = () => planPreflightWindow(
      prepareManualPreflightContext(reader, model, tokenCalibration), "balanced",
      preparePreflightProfile({ summaryModel: model, mode: "balanced", tokenCalibration, config: DEFAULT_CONFIG }), true,
    );
    const before = preview();
    expect(before?.viable).toBe(true);
    const body = { messages: [{ role: "user" as const, content: "x".repeat(40_000), timestamp: 1 }] };
    await trackedComplete("assemble", model, body, { maxTokens: 500 }, services);
    expect(services.budget.inputTokenCount()).toBe(33_312);
    expect(preview()).toEqual(before);

    // The larger request estimate must still prevent another dispatch over the input cap.
    const next = createServices({ tokenCalibration, llm: services.llm });
    next.budget.setLimits(0, 12_000);
    await expect(trackedComplete("assemble", model, body, { maxTokens: 500 }, next)).rejects.toThrow("tokens budget exhausted");
  });

  it("plans manual runs against the calibrated final-summary envelope", () => {
    const branch = [
      messageEntry("old", null, makeUserMessage("old")),
      messageEntry("recent", "old", { role: "assistant", content: "recent" }),
      messageEntry("tail", "recent", { role: "assistant", content: "tail" }),
    ];
    const profileCfg = {
      summaryBudgetTokens: 6_000, keepRecentTokens: 20_000,
      singlePassMaxTokens: 30_000, batchMaxTokens: 24_000,
    };
    const allowance = estimateFinalSummaryAllowance(
      profileCfg,
      makeTokenEstimator("openai", "test", new TokenCalibrationStore()),
      getProviderCaps("openai"),
    );
    const plan = planCompactionWindow({
      msgs: branch,
      branch,
      messageTokens: [225_000, 20_343, 196],
      totalTokens: 245_539,
      modelContextWindow: 140_000,
      mode: "balanced",
      profileCfg,
      force: true,
      finalSummaryAllowanceTokens: allowance,
    });
    expect(allowance).toBeGreaterThan(
      profileCfg.summaryBudgetTokens + Math.ceil(profileCfg.summaryBudgetTokens * POST_SUMMARY_RESERVE_RATIO),
    );
    expect(plan.finalSummaryAllowanceTokens).toBe(allowance);
    expect(verifyCompactionYield(245_539, 10_359, plan).estimatedAfterTokens)
      .toBeLessThanOrEqual(plan.targetAfterTokens);
  });

  it("retains context up to the mode target instead of stopping at the minimum tail", () => {
    const branch = Array.from({ length: 100 }, (_, index) => messageEntry(
      "m" + index,
      index ? "m" + (index - 1) : null,
      {
        role: index % 5 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: "message " + index + " " + "x".repeat(4_000) }],
      },
    ));
    const rc = makePreparedRc(branch, 1);
    const estimated = branch.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.flags.force = false;
    rc.ctx.model = fakeModel("target", estimated / 0.9, "test");
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: estimated / 0.9, percent: 90 });
    const result = resolveCompactionWindow(rc)!;
    expect(result.accTokens).toBeGreaterThan(estimated * 0.25);
    expect(result.accTokens).toBeLessThan(estimated * 0.5);
  });

  it("normalizes replaced and retained estimates to Pi's measured context", () => {
    const branch = [
      messageEntry("u1", null, { role: "user", content: [{ type: "text", text: "first" }] }),
      messageEntry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "x".repeat(300_000) }] }),
      messageEntry("u2", "a1", { role: "user", content: [{ type: "text", text: "second" }] }),
      messageEntry("a2", "u2", { role: "assistant", content: [{ type: "text", text: "y".repeat(300_000) }] }),
      messageEntry("u3", "a2", { role: "user", content: [{ type: "text", text: "third" }] }),
      messageEntry("a3", "u3", { role: "assistant", content: [{ type: "text", text: "z".repeat(300_000) }] }),
    ];
    const result = resolveCompactionWindow(makePreparedRc(branch, 1))!;
    expect(result.compactTokens).toBeGreaterThan(20_000);
    expect(result.compactTokens + result.accTokens).toBeLessThanOrEqual(result.totalTokens + 1);
  });

  it("prioritizes the 30K tail over two old user turns in a production-shaped session", () => {
    const branch: SessionMessageEntry[] = [
      messageEntry("old-user", null, { role: "user", content: [{ type: "text", text: "old constraint" }] }),
    ];
    for (let i = 0; i < 52; i++) {
      const callId = "long-call-" + i;
      branch.push(messageEntry("long-call-msg-" + i, branch.at(-1)!.id as string, {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "src/f" + i + ".ts" } }],
      }));
      branch.push(messageEntry("long-result-" + i, "long-call-msg-" + i, {
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(13_000) }],
      }));
    }
    branch.push(messageEntry("second-user", branch.at(-1)!.id as string, {
      role: "user", content: [{ type: "text", text: "older target that must be summarized" }],
    }));
    branch.push(messageEntry("tail", "second-user", {
      role: "assistant", content: [{ type: "text", text: "z".repeat(145_000) }],
    }));

    const rc = makePreparedRc(branch, 30_000);
    rc.mode = "thorough";
    rc.profile = "light";
    rc.profileCfg.summaryBudgetTokens = 10_000;
    rc.ctx.model = fakeModel("gpt-5.6-sol", 272_000, "openai-codex");
    rc.ctx.getContextUsage = () => ({ tokens: 174_797, contextWindow: 272_000, percent: 64.3 });

    const result = resolveCompactionWindow(rc)!;

    expect(result.compactTokens).toBeGreaterThan(130_000);
    expect(result.accTokens).toBeGreaterThan(28_000);
    expect(result.accTokens).toBeLessThan(35_000);
    expect(result.compactionPlan.projectedYield).toBeGreaterThan(0.5);
    expect(result.compactionPlan.fixedContextTokens).toBeGreaterThanOrEqual(0);
    expect(result.compactionPlan.retentionTargetTokens).toBeGreaterThanOrEqual(result.accTokens);
    expect(result.compactionPlan.summaryBudgetTokens).toBe(10_000);
    expect(result.compactionPlan.targetAfterTokens).toBe(
      result.compactionPlan.fixedContextTokens + result.compactionPlan.retentionTargetTokens
      + result.compactionPlan.finalSummaryAllowanceTokens!,
    );
    expect(result.compactionPlan.hardBoundaryAdjusted).toBeFalse();
    expect(result.compactionPlan.relaxedSoftBoundaries).toContain("recent-user-turn");
  });

  it("stops a low-yield manual plan before LLM work", () => {
    const branch = [
      messageEntry("old", null, { role: "user", content: [{ type: "text", text: "x".repeat(20_000) }] }),
      messageEntry("recent", "old", { role: "user", content: [{ type: "text", text: "y".repeat(75_000) }] }),
      messageEntry("tail", "recent", { role: "assistant", content: [{ type: "text", text: "z".repeat(75_000) }] }),
    ];
    const rc = makePreparedRc(branch, 30_000);
    const estimated = branch.reduce((sum, entry) => sum + rc.estimator.message(entry.message), 0);
    rc.profileCfg.summaryBudgetTokens = 6_000;
    rc.ctx.model = fakeModel("manual", 100_000, "test");
    rc.ctx.getContextUsage = () => ({ tokens: estimated, contextWindow: 100_000, percent: estimated / 1_000 });

    expect(resolveCompactionWindow(rc)).toBeNull();
  });

  it("rejects overflow recovery when host usage contains uncompactable fixed overhead", () => {
    const branch = Array.from({ length: 16 }, (_, index) => messageEntry(
      "overflow-" + index,
      index ? "overflow-" + (index - 1) : null,
      {
        role: index === 2 ? "user" : "assistant",
        content: [{ type: "text", text: "message " + index + " " + "x".repeat(10_000) }],
      },
    ));
    const rc = makePreparedRc(branch, 10_000);
    rc.flags.force = false;
    rc.mode = "fast";
    rc.profileCfg.summaryBudgetTokens = 3_000;
    rc.ctx.model = fakeModel("gpt-5.6-sol", 272_000, "openai-codex");
    rc.ctx.getContextUsage = () => ({ tokens: 372_358, contextWindow: 272_000, percent: 137 });

    expect(resolveCompactionWindow(rc)).toBeNull();
  });

  it("never scales estimated messages up over fixed context during overflow", () => {
    const profileCfg = {
      summaryBudgetTokens: 3_000, keepRecentTokens: 10_000,
      singlePassMaxTokens: 20_000, batchMaxTokens: 18_000,
    };
    const msgs = Array.from({ length: 5 }, (_, index) => messageEntry(
      "m-" + index,
      index ? "m-" + (index - 1) : null,
      { role: index === 0 || index === 4 ? "user" : "assistant", content: "message " + index },
    ));
    const plan = planCompactionWindow({
      msgs, branch: msgs, messageTokens: [10_000, 10_000, 10_000, 10_000, 10_000],
      totalTokens: 150_000, modelContextWindow: 128_000, mode: "fast", profileCfg,
      force: false,
    });

    expect(plan.fixedContextTokens).toBe(100_000);
    expect(plan.projectedAfterTokens).toBeGreaterThan(100_000);
    expect(plan.reason).toBe("mode-target-not-met");
    expect(plan.viable).toBeFalse();
  });

  it("treats the preset target as a goal once Pi is compacting, but still requires a real saving", () => {
    const profileCfg = {
      summaryBudgetTokens: 3_000, keepRecentTokens: 10_000,
      singlePassMaxTokens: 20_000, batchMaxTokens: 18_000,
    };
    const msgs = Array.from({ length: 5 }, (_, index) => messageEntry(
      "m-" + index,
      index ? "m-" + (index - 1) : null,
      { role: index === 0 || index === 4 ? "user" : "assistant", content: "message " + index },
    ));
    const plan = (totalTokens: number, hostRequested: boolean) => planCompactionWindow({
      msgs, branch: msgs, messageTokens: [20_000, 20_000, 20_000, 20_000, 10_000],
      totalTokens, modelContextWindow: 200_000, mode: "fast", profileCfg, force: false, hostRequested,
    });

    expect(plan(170_000, false).reason).toBe("mode-target-not-met");
    const accepted = plan(170_000, true);
    expect(accepted.viable).toBeTrue();
    expect(accepted.targetAfterTokens).toBe(accepted.projectedAfterTokens);
    expect(verifyCompactionYield(170_000, 3_000, accepted).estimatedYield).toBeGreaterThan(0.3);
    expect(plan(1_700_000, true).reason).toBe("insufficient-projected-saving");
  });

  it("rejects a plan whose protected tail cannot drop below the target", () => {
    const branch = [
      messageEntry("very-old", null, { role: "user", content: [{ type: "text", text: "very old" }] }),
      messageEntry("very-old-answer", "very-old", { role: "assistant", content: [{ type: "text", text: "old answer" }] }),
      messageEntry("old", "very-old-answer", { role: "user", content: [{ type: "text", text: "old context" }] }),
      messageEntry("kept", "old", { role: "assistant", content: [{ type: "text", text: "protected " + "y".repeat(2_000) }] }),
      messageEntry("latest", "kept", { role: "user", content: [{ type: "text", text: "latest request" }] }),
    ];
    const rc = makePreparedRc(branch, 1);
    rc.flags.force = false;
    rc.ctx.model = fakeModel("primary", 1_000, "openai");
    rc.ctx.getContextUsage = () => ({ tokens: 900, contextWindow: 1_000, percent: 90 });
    rc.profileCfg.summaryBudgetTokens = 100;

    expect(resolveCompactionWindow(rc)).toBeNull();
  });
});
