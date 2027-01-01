import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, setSystemTime } from "bun:test";
import { captureContextTool, fakePi } from "./helpers/fake-pi.ts";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  buildSessionProjection, convertToLlm, type AgentSession, type ExtensionContext, type SessionBoundaryDraft, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { AUTO_TRIM_BREAK_EVEN_REQUESTS, DEFAULT_CONFIG, FIVE_MINUTES_MS, ONE_HOUR_MS, TRIM_MARKER_MAX_CHARS, TRIM_MARKER_MAX_LINES } from "../packages/shared/src/constants.ts";
import { contextMessageEntries } from "../packages/compact/src/infra/ai-messages.ts";
import { makeTokenEstimator } from "../packages/shared/src/utils/tokens.ts";
import type { LlmMessage } from "../packages/shared/src/types.ts";
import { fingerprintContext } from "../packages/compact/src/app/pending-slot.ts";
import { registerSmartContextTool } from "../packages/compact/src/app/register-smart-context-tool.ts";
import {
  CONTEXT_CONTROL_TYPE, describeTrimSkip, inspectContext, planContextTrim, planContextRewind, readContextReference,
  MAX_CONTEXT_EDITS, MIN_AUTO_TRIM_SAVING_CHARS, buildTrimMarker,
} from "../packages/compact/src/app/context-operations.ts";
import { contextEvidence } from "../packages/compact/src/app/context-evidence.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";
import { anchorFromEntry, lastAnchorBoundary } from "../packages/shared/src/app/navigation-data.ts";
import { createSettledAutoTrigger } from "../packages/compact/src/app/settled-auto-trigger.ts";
import { contextPressure } from "../packages/compact/src/app/background-preparation.ts";
import { SecretScrubber } from "../packages/shared/src/domain/scrub.ts";
import { ATTENTION_CUSTOM_TYPE } from "../packages/compact/src/app/context-operations.ts";
import { dropsChangedThinking, observeThinkingBinding, resetThinkingBindingForTests } from "../packages/compact/src/app/thinking-binding.ts";
function assistant(content: AssistantMessage["content"] = [], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant", content, api: "openai-completions", provider: "test", model: "test", stopReason, timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  };
}
let sequence = 0;
function toolBatch(manager: SessionManager, name: string, text: string, isError = false, args: ToolCall["arguments"] = {}) {
  const callId = "call-" + sequence++;
  const call = manager.appendMessage(assistant([{ type: "toolCall", id: callId, name, arguments: args }], "toolUse"));
  const result = manager.appendMessage({
    role: "toolResult", toolName: name, toolCallId: callId,
    content: [{ type: "text", text }], isError, timestamp: 1
  });
  return { call, result };
}
function manager() {
  const result = SessionManager.inMemory();
  result.appendMessage({ role: "user", content: "Keep user constraints exactly", timestamp: 1 });
  return result;
}
function apply(session: SessionManager, entries: SessionBoundaryDraft[]) {
  for (const entry of entries) {
    switch (entry.type) {
      case "context_edit": session.appendContextEdit(entry.targetId, entry.replacement); break;
      case "custom": session.appendCustomEntry(entry.customType, entry.data); break;
      case "custom_message": session.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details); break;
      default: throw new Error("Unexpected compaction; context control must not use it");
    }
  }
}
function checkpoint(session: SessionManager, id = "checkpoint-1") {
  session.appendCustomEntry(CONTEXT_CONTROL_TYPE, {
    version: 1, action: "checkpoint", checkpoint: {
      id, label: "Research", sessionId: session.getSessionId(), originId: session.getLeafId(),
      snapshot: fingerprintContext(contextMessageEntries(session.getBranch())),
    }
  });
  return id;
}
function tail(session: SessionManager, count = 4) {
  for (let i = 0; i < count; i++) session.appendMessage(assistant([{ type: "text", text: "Recent protected turn " + i }]));
}
function ids(session: SessionManager) { return buildSessionProjection(session.getBranch()).entries.filter(entry => entry.messages.length).map(entry => entry.sourceEntry.id); }
/** Independent expectation for a recorded archive: SHA-256 hex and length of the archived text. */
function archiveOf(id: string, text: string) { return { id, sha256: createHash("sha256").update(text).digest("hex"), chars: text.length }; }

function harness(options: { pilot?: boolean; compactionBusy?: () => boolean; background?: boolean; canTrim?: boolean; session?: SessionManager; canMutate?: boolean; model?: object } = {}) {
  const session = options.session ?? manager();
  const { pi, tools, handlers } = fakePi({ active: ["smart_context", "smart_navigation"] });
  let tokens = 140_000;
  let changed = 0;
  let clock = 1 + 60_000;
  const edits: string[] = [];
  let paused = false;
  let canMutate = options.canMutate !== false;
  let canTrim = options.canTrim !== false;
  const cfg = { ...DEFAULT_CONFIG, contextHygieneEnabled: false, autoTrigger: true, autoTriggerStrategy: options.background ? "background" as const : "native-hook" as const, minContextPercent: 80 };
  const ctx = {
    sessionManager: session, cwd: process.cwd(), hasUI: false, ui: { setStatus() {} },
    model: { contextWindow: 200_000, ...options.model }, getContextUsage: () => ({ tokens }),
  } as unknown as ExtensionContext;
  const controller = registerSmartContextTool(pi, { config: () => cfg, compactionBusy: options.compactionBusy, isPaused: () => paused, canAutoTrim: () => canTrim, canAgentMutate: () => canMutate, onContextChange: () => { changed++; }, onContextEdit: (_ctx, kind) => { edits.push(kind); }, now: () => clock });
  const tool = captureContextTool(tools, "smart_context");

  const execute = async (params: ToolCall["arguments"], signal?: AbortSignal) => {
    const callId = "control-" + sequence++;
    const message = assistant([{ type: "toolCall", name: "smart_context", id: callId, arguments: params }], "toolUse");
    const messageEntryId = session.appendMessage(message);
    const response = await tool.execute(callId, params, signal, undefined, ctx);
    const result: ToolResultMessage = {
      role: "toolResult", toolCallId: callId, toolName: "smart_context",
      content: response.content, details: response.details, isError: false, timestamp: 1
    };
    const resultId = session.appendMessage(result);
    return { response, message, messageEntryId, toolResults: [result], toolResultEntryIds: [resultId] };
  };
  type BoundaryOverrides = Partial<Omit<TurnEndEvent, "context">> & { context?: Partial<TurnEndEvent["context"]> };
  type BoundaryBatch = Pick<TurnEndEvent, "message" | "messageEntryId" | "toolResults" | "toolResultEntryIds">;
  const boundary = (batch: BoundaryBatch, overrides: BoundaryOverrides = {}, commit = true) => {
    const { message, messageEntryId, toolResults, toolResultEntryIds } = batch;
    const projection = buildSessionProjection(session.getBranch());
    const llmMessages = convertToLlm(projection.messages);
    const event: TurnEndEvent = {
      type: "turn_end", outcome: "completed", turnIndex: 0, entries: [], continue: false,
      message, messageEntryId, toolResults, toolResultEntryIds, ...overrides,
      context: {
        pendingMessages: [], contextEntries: projection.entries, contextMessages: projection.messages, llmMessages,
        canContinue: llmMessages.length > 0 && llmMessages.at(-1)?.role !== "assistant", ...overrides.context,
      },
    };
    const result = handlers.get("turn_end")![0](event, ctx) as any;
    if (options.pilot) controller.observeResearch({ ...event, entries: result?.entries ?? event.entries }, ctx);
    if (result?.entries && commit) apply(session, result.entries);
    return result;
  };
  return {
    session, ctx, handlers, execute, boundary, tool, controller, cfg, changes: () => changed, edits: () => edits, setPaused: (value: boolean) => { paused = value; },
    nextRequest: () => {
      for (const fn of handlers.get("context")!) fn({ type: "context", messages: [] }, ctx);
    },
    /** A provider request as Pi runs it: the conversation goes through the `context` handlers. */
    request: () => {
      const projected = buildSessionProjection(session.getBranch()).messages;
      for (const fn of handlers.get("context")!) fn({ type: "context", messages: structuredClone(projected) }, ctx);
      return { messages: [{ role: "system", content: "prompt", timestamp: 0 }, ...projected] };
    },
    /** An ordinary completed (or overridden) turn, not a smart_context request. */
    turn: (overrides: Record<string, unknown> = {}, commit = true) => {
      const leaf = session.getLeafId()!;
      return boundary({ message: assistant(), messageEntryId: leaf, toolResults: [], toolResultEntryIds: [] }, overrides, commit);
    },
    setNow: (value: number) => { clock = value; },
    setCanMutate: (value: boolean) => { canMutate = value; }, setCanTrim: (value: boolean) => { canTrim = value; },
    setActive: (value: boolean) => { pi.setActiveTools(value ? ["smart_context", "smart_navigation"] : ["smart_navigation"]); }, setTokens: (value: number) => { tokens = value; }
  };
}

describe("passive research wrap-up observation", () => {
  function research(background = false) {
    const h = harness({ pilot: true, background });
    const emit = (name: string, event = {}) => {
      for (const fn of h.handlers.get(name) ?? []) fn(event, h.ctx);
    };
    const stats = () => h.controller.researchStats(h.ctx);
    const start = async () => h.boundary(await h.execute({ action: "checkpoint" }));
    const batch = (turnIndex: number, overrides = {}) => {
      const { call, result } = toolBatch(h.session, "read", "Finding.");
      const message = h.session.getEntry(call)!;
      const tool = h.session.getEntry(result)!;
      return h.turn({ turnIndex, messageEntryId: call, toolResultEntryIds: [result],
        message: message.type === "message" && message.message, toolResults: [tool.type === "message" && tool.message], ...overrides });
    };
    const next = (turnIndex: number) => { emit("turn_start", { turnIndex }); h.nextRequest(); };
    const compact = () => {
      const id = h.session.appendCompaction("summary", h.session.getLeafId()!, 180_000);
      emit("session_compact", { compactionEntry: h.session.getEntry(id) });
    };
    return { ...h, emit, stats, start, batch, next, compact };
  }

  it.each(["settled", "native-hook", "background"] as const)("counts a single point and a confirmed rewind without intervening (%s)", async strategy => {
    const h = research(strategy === "background");
    Object.assign(h.cfg, { autoTriggerStrategy: strategy });
    h.cfg.maxContextTokens = 100_000;
    h.setTokens(168_000);
    await h.start();
    expect(h.stats().eligible).toBe(0);
    h.setTokens(167_999);
    expect(h.batch(1)).toBeUndefined();
    expect(h.stats().eligible).toBe(0);
    h.setTokens(168_000);
    const size = h.session.getBranch().length;
    expect(h.batch(2)).toBeUndefined();
    expect(h.session.getBranch()).toHaveLength(size + 2);
    expect(h.stats()).toMatchObject({ eligible: 1, continued: 0 });
    h.nextRequest(); // a context replay is not a new turn
    expect(h.stats().continued).toBe(0);
    h.next(3);
    h.nextRequest();
    h.batch(3);
    h.next(4);
    const rewind = h.boundary(await h.execute({ action: "rewind", report: "Finding." }), { turnIndex: 4 }, false);
    expect(h.stats().rewinds).toBe(0);
    apply(h.session, rewind.entries);
    h.nextRequest();
    h.nextRequest();
    expect(h.stats()).toEqual({ eligible: 1, continued: 1, rewinds: 1, compactions: 0, laterTurns: 2 });
    expect((await h.execute({ action: "status" })).response.content[0].text).not.toMatch(/wrap-up|laterTurns|continued|eligible/);
  });

  it.each(["applied", "cancelled", "idle", "retry", "new user", "policy", "navigation", "replaced rewind"])("distinguishes a rapid jump from a normal next context: %s", async ending => {
    const h = research();
    await h.start();
    h.setTokens(199_000);
    h.batch(1);
    expect(h.stats().eligible).toBe(1);
    if (ending === "applied" || ending === "cancelled") h.emit("session_before_compact");
    if (ending === "cancelled") h.emit("session_compact_failed", { aborted: true });
    if (ending === "idle") h.emit("agent_settled");
    if (ending === "retry") h.next(0);
    if (ending === "policy") h.setCanMutate(false);
    if (ending === "navigation") h.emit("session_before_tree");
    if (ending === "new user") h.session.appendMessage({ role: "user", content: "New task.", timestamp: 2 });
    expect(h.stats().compactions).toBe(0);
    if (ending !== "applied") h.next(2);
    if (ending === "replaced rewind") {
      h.boundary(await h.execute({ action: "rewind", report: "Finding." }), { turnIndex: 2 }, false);
      h.session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "trim", references: [] });
      h.nextRequest();
      h.emit("agent_settled");
    }
    h.compact();
    expect(h.stats()).toMatchObject({ continued: ending === "replaced rewind" ? 1 : 0, rewinds: 0,
      compactions: ending === "applied" ? 1 : 0, laterTurns: 0 });
  });

  it.each(["unknown", "missing window", "not ours", "no tools", "input", "draft", "stale", "denied", "busy", "aborted", "no continuation", "own trim"])("ignores ineligible boundaries: %s", async reason => {
    const h = research();
    if (reason === "not ours") checkpoint(h.session); else await h.start();
    h.setTokens(180_000);
    if (reason === "unknown") h.ctx.getContextUsage = () => undefined;
    if (reason === "missing window") h.ctx.model = undefined;
    if (reason === "stale") h.session.appendMessage({ role: "user", content: "Change.", timestamp: 3 });
    if (reason === "denied") h.setActive(false);
    if (reason === "busy") h.setCanTrim(false);
    if (reason === "own trim") {
      toolBatch(h.session, "read", "old detail".repeat(3_000));
      tail(h.session);
      const draft = h.boundary(await h.execute({ action: "trim" }), { turnIndex: 1 });
      expect(draft.entries[0].type).toBe("context_edit");
    } else h.batch(1, reason === "no continuation" ? { context: { canContinue: false } }
      : reason === "no tools" ? { toolResults: [] } : reason === "input" ? { context: { pendingMessages: [{}] } }
      : reason === "draft" ? { entries: [{ type: "custom", customType: "other" }] } : reason === "aborted" ? { outcome: "aborted" } : {});
    h.next(2);
    expect(h.stats().eligible).toBe(0);
  });

  it("does not attribute another checkpoint's confirmed rewind to the observed one", async () => {
    const h = research();
    await h.start();
    h.setTokens(168_000);
    h.batch(1);
    h.next(2);
    checkpoint(h.session, "foreign");
    h.boundary(await h.execute({ action: "rewind", report: "Separate." }), { turnIndex: 2 });
    h.nextRequest();
    expect(h.edits()).toEqual(["rewind"]);
    expect(h.stats().rewinds).toBe(0);
  });

  it("drops a later handler's competing draft without losing the next clean opportunity", async () => {
    const h = research();
    await h.start();
    h.setTokens(180_000);
    h.batch(1);
    h.session.appendCustomEntry("other-extension", {});
    h.next(2);
    expect(h.stats().eligible).toBe(0);
    h.batch(2);
    h.next(3);
    h.compact();
    expect(h.stats()).toEqual({ eligible: 1, continued: 1, compactions: 1, rewinds: 0, laterTurns: 0 });
  });

  it("does not add usage reads on ordinary turns, below the threshold or after the first point", async () => {
    const h = research();
    let reads = 0;
    let usage = 100_000;
    h.ctx.getContextUsage = () => { reads++; return { tokens: usage, percent: usage / 2_000, contextWindow: 200_000 }; };
    h.batch(0);
    const ordinary = reads;
    await h.start();
    reads = 0;
    h.batch(1);
    expect(reads).toBe(ordinary);
    usage = 168_000;
    h.batch(2);
    h.next(3);
    reads = 0;
    h.batch(3);
    expect(reads).toBe(ordinary);
    expect(h.stats().eligible).toBe(1);
  });

  it.each(["session_tree", "session_before_switch", "session_before_fork"])("preserves session totals but drops active research on %s", async event => {
    const h = research(true);
    h.setTokens(180_000);
    await h.start();
    h.batch(1);
    h.next(2);
    h.boundary(await h.execute({ action: "rewind", report: "First finding." }), { turnIndex: 2 });
    h.nextRequest();
    expect(h.stats().rewinds).toBe(1);

    await h.start();
    h.batch(1);
    const totals = h.stats();
    expect(totals.eligible).toBe(2);
    const queued = await h.execute({ action: "rewind", report: "Second finding." });
    h.emit(event);
    expect(h.stats()).toEqual(totals);
    expect(h.controller.deferPreparation(h.ctx)).toBe(false);
    expect(h.boundary(queued, { turnIndex: 2 })).toBeUndefined();
    h.compact();
    expect(h.stats()).toEqual(totals);
    h.emit("session_shutdown");
    expect(h.stats().eligible).toBe(0);
  });

  it("does not retain another session's counters or pick up an existing checkpoint on reload", async () => {
    const h = research();
    await h.start();
    h.setTokens(180_000);
    h.batch(1);
    expect(h.stats().eligible).toBe(1);
    expect(h.controller.researchStats({ ...h.ctx, sessionManager: manager() }).eligible).toBe(0);
    h.emit("session_start");
    h.batch(2);
    expect(h.stats().eligible).toBe(0);
  });
});

describe("recoverable context edits", () => {
  it("archives only old, successful read-only text without changing original metadata", () => {
    const session = manager();
    const old = toolBatch(session, "read", "evidence".repeat(2_000));
    const failed = toolBatch(session, "read", "failure".repeat(1_000), true);
    const write = toolBatch(session, "write", "side effects".repeat(1_000));
    const foreign = toolBatch(session, "read", "must stay hidden".repeat(1_000));
    session.appendContextEdit(foreign.result, { content: "Foreign redacted replacement".repeat(300) });
    const recent = toolBatch(session, "read", "recent".repeat(1_000));
    tail(session, 3);
    const original = structuredClone(session.getEntry(old.result));
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([old.result]);
    expect(plan.savedChars).toBeGreaterThan(10_000);
    apply(session, plan.entries);
    expect(session.getEntry(old.result)).toEqual(original);
    const context = buildSessionProjection(session.getBranch());
    expect(JSON.stringify(context.messages)).toContain("smart_context action=read id=" + old.result);
    for (const item of [failed, write, foreign, recent]) expect(ids(session)).toContain(item.result);
    expect(readContextReference(session.getBranch(), session.getSessionId(), old.result)).toBe("evidence".repeat(2_000));
    expect(() => readContextReference(session.getBranch(), session.getSessionId(), foreign.result)).toThrow("No archived reference");
    expect(planContextTrim(session.getBranch()).entries).toHaveLength(0);
  });

  it("digests archived output into a bounded, deterministic marker", () => {
    const lines = Array.from({ length: 20 }, (_, i) => i === 12 ? "  Error:\tcannot open\u0007  config  " : `line ${i}`);
    const input = { toolName: "bash", entryId: "e1", text: lines.join("\n"), call: { name: "bash", arguments: { command: "bun test\n--watch" } } };
    const marker = buildTrimMarker(input);
    expect(marker).toBe([
      `[Archived bash output, ${input.text.length} chars. Retrieve with smart_context action=read id=e1.]`,
      "$ bun test", "> line 0", "! Error: cannot open config",
    ].join("\n"));
    expect(buildTrimMarker(structuredClone(input))).toBe(marker);
    const long = buildTrimMarker({
      toolName: "read", entryId: "e2", call: { name: "read", arguments: { path: "src/" + "p".repeat(200) } },
      text: Array.from({ length: 20 }, (_, i) => `warning ${i} ` + "x".repeat(200)).join("\n"),
    });
    expect(long.length).toBeLessThanOrEqual(TRIM_MARKER_MAX_CHARS);
    expect(long.split("\n").length).toBeLessThanOrEqual(TRIM_MARKER_MAX_LINES);
    expect(long.split("\n")[1]).toStartWith("path: src/ppp");
    const many = buildTrimMarker({
      toolName: "bash", entryId: "e3", call: { name: "bash", arguments: { command: "make" } },
      text: ["start", ...Array.from({ length: 10 }, (_, i) => `FAILED case ${i}`)].join("\n"),
    }).split("\n");
    expect(many).toHaveLength(TRIM_MARKER_MAX_LINES);
    expect(many.slice(3)).toEqual(["! FAILED case 0", "! FAILED case 1", "! FAILED case 2"]);
  });

  it("archives old bash output but keeps the call, error results and mixed side-effect turns", () => {
    const session = manager();
    const output = "ok\n".repeat(2_000) + "warning: deprecated flag\n";
    const bash = toolBatch(session, "functions.bash", output, false, { command: "bun run build" });
    const failed = toolBatch(session, "bash", "boom\n".repeat(1_000), true, { command: "false" });
    session.appendMessage(assistant([
      { type: "toolCall", id: "mb", name: "bash", arguments: { command: "ls" } },
      { type: "toolCall", id: "mw", name: "write", arguments: { path: "a", content: "x" } },
    ], "toolUse"));
    const mixed = [["mb", "bash"], ["mw", "write"]].map(([id, name]) => session.appendMessage({
      role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "listing\n".repeat(1_000) }], isError: false, timestamp: 1
    }));
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([bash.result]);
    apply(session, plan.entries);
    const projected = buildSessionProjection(session.getBranch()).entries;
    const message = (id: string) => projected.find(entry => entry.sourceEntry.id === id)!.messages[0];
    const stored = (id: string) => { const entry = session.getEntry(id); if (entry?.type !== "message") throw new Error(id); return entry.message; };
    expect(message(bash.call)).toEqual(stored(bash.call));
    const archived = (message(bash.result) as ToolResultMessage).content[0] as { text: string };
    expect(archived.text.split("\n")).toEqual([
      `[Archived functions.bash output, ${output.length} chars. Retrieve with smart_context action=read id=${bash.result}.]`,
      "$ bun run build", "> ok", "! warning: deprecated flag",
    ]);
    for (const id of [failed.result, ...mixed]) expect(message(id)).toEqual(stored(id));
    expect(readContextReference(session.getBranch(), session.getSessionId(), bash.result)).toBe(output);
  });

  it("archives old process output and list results, never process changes or mixed batches", () => {
    const session = manager();
    const logs = '"ci-watch" (proc_1) [exited]\n\nstdout:\n' + "pending\n".repeat(400) + "error: build failed\n";
    const output = toolBatch(session, "process", logs, false, { action: "output", id: "proc_1" });
    const list = toolBatch(session, "process", "proc_1\texited\tci-watch\n".repeat(100), false, { action: "list" });
    const changes = ["start", "stop", "write", "update", "clear"].map(action =>
      toolBatch(session, "process", `${action} `.repeat(1_000), false, { action, id: "proc_1" }));
    session.appendMessage(assistant([
      { type: "toolCall", id: "po", name: "process", arguments: { action: "output", id: "proc_2" } },
      { type: "toolCall", id: "ps", name: "process", arguments: { action: "start", name: "x", command: "make" } },
    ], "toolUse"));
    const mixed = ["po", "ps"].map(id => session.appendMessage({
      role: "toolResult", toolCallId: id, toolName: "process", content: [{ type: "text", text: "mixed\n".repeat(1_000) }], isError: false, timestamp: 1,
    }));
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([output.result, list.result]);
    apply(session, plan.entries);
    const text = JSON.stringify(buildSessionProjection(session.getBranch()).messages);
    expect(text).toContain(`[Archived process output, ${logs.length} chars. Retrieve with smart_context action=read id=${output.result}.]`);
    expect(text).toContain('> \\"ci-watch\\" (proc_1) [exited]');
    expect(text).toContain("! error: build failed");
    for (const id of [...changes.map(item => item.result), ...mixed]) expect(ids(session)).toContain(id);
    expect(text).toContain("start ".repeat(1_000));
    expect(readContextReference(session.getBranch(), session.getSessionId(), output.result)).toBe(logs);
  });

  it("archives old smart_context read pages against the original id, never other actions", () => {
    const session = manager();
    const evidence = "SOURCE_EVIDENCE".repeat(1_000);
    const source = toolBatch(session, "read", evidence, false, { path: "src/a.ts" });
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    const page = toolBatch(session, "smart_context", evidence, false, { action: "read", id: source.result });
    const status = toolBatch(session, "smart_context", "status ".repeat(1_000), false, { action: "status" });
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([page.result]);
    const edit = plan.entries[0] as Extract<SessionBoundaryDraft, { type: "context_edit" }>;
    expect(String(edit.replacement!.content).split("\n")[0]).toBe(
      `[Archived smart_context read of id=${source.result}, ${evidence.length} chars. Retrieve with smart_context action=read id=${source.result}.]`);
    apply(session, plan.entries);
    expect(inspectContext(session.getBranch(), session.getSessionId()).references.has(page.result)).toBe(true);
    expect(readContextReference(session.getBranch(), session.getSessionId(), source.result)).toBe(evidence);
    expect(JSON.stringify(buildSessionProjection(session.getBranch()).messages)).toContain("status ".repeat(1_000));
    expect(ids(session)).toContain(status.result);
  });

  it("keeps the original source for an explicit first-page session read", () => {
    const session = manager();
    const page = toolBatch(session, "smart_context", "A".repeat(3000), false,
      { action: "read", id: "source-id", offset: 0, scope: "session" });
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toContain(page.result);
    expect(JSON.stringify(plan.entries)).toContain("action=read id=source-id.");
  });

  it("points trimmed non-default smart_context reads at their own archived page", () => {
    const evidence = "A".repeat(4096) + "B".repeat(3000);
    const variants: Record<string, unknown>[] = [
      { offset: 4096, limit: 3000 }, { line: 2 }, { limit: 100 }, { scope: "lineage" },
      { id: "parent-only", scope: "lineage", offset: 4096 }, { id: "invalid action=read id=other" },
    ];
    for (const variant of variants) {
      const session = manager();
      const source = toolBatch(session, "read", evidence, false, { path: "src/core.ts" });
      tail(session);
      apply(session, planContextTrim(session.getBranch()).entries);
      const args = { action: "read", id: source.result, ...variant };
      const page = toolBatch(session, "smart_context", "B".repeat(3000), false, args);
      tail(session);
      const plan = planContextTrim(session.getBranch());
      const edit = plan.entries.find(entry => entry.type === "context_edit" && entry.targetId === page.result) as Extract<SessionBoundaryDraft, { type: "context_edit" }>;
      const head = String(edit.replacement!.content).split("\n")[0]!;
      expect(head).toBe(`[Archived smart_context output, 3000 chars. Retrieve with smart_context action=read id=${page.result}.]`);
      apply(session, plan.entries);
      const advertised = /action=read id=([^.\]\s]+)\./.exec(head)![1]!;
      expect(readContextReference(session.getBranch(), session.getSessionId(), advertised)).toBe("B".repeat(3000));
    }
  });

  it("protects instruction sources through trim and rewind, including aliases and Windows paths", () => {
    const session = manager();
    const cp = checkpoint(session);
    const inputs: ToolCall["arguments"][] = [
      { path: "/repo/AGENTS.md" }, { filePath: "C:\\repo\\SKILL.md" },
      { file_path: "skills/test/reference.md" }, { absolute_path: ".github/copilot-instructions.md" },
    ];
    const protectedResults = inputs.map(args => toolBatch(session, "functions.read", "REQUIRED_INSTRUCTIONS".repeat(500), false, args));
    tail(session);
    expect(planContextTrim(session.getBranch()).references).toHaveLength(0);
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Keep required instructions.").entries);
    for (const item of protectedResults) {
      expect(ids(session)).toContain(item.call);
      expect(ids(session)).toContain(item.result);
    }
    expect(() => planContextTrim(session.getBranch(), "wrong-branch")).toThrow("boundary");
  });

  it("rewinds research while preserving errors, mutations, commands, unknown tools and tool pairs", () => {
    const session = manager();
    const cp = checkpoint(session);
    const attention = session.appendCustomMessageEntry(ATTENTION_CUSTOM_TYPE, "DISPOSABLE_PRESSURE_HINT", true, { band: "cleanup", percent: 75 });
    const foreign = session.appendCustomMessageEntry("other-extension-notice", "FOREIGN_CONTEXT_MUST_STAY", true);
    const read = toolBatch(session, "read", "RESEARCH_DETAIL", false, { path: "src/a.ts" });
    const failure = toolBatch(session, "read", "ENOENT", true);
    const edit = toolBatch(session, "edit", "Changed src/a.ts", false, { path: "src/a.ts", newText: "new" });
    const bash = toolBatch(session, "bash", "Tests pass", false, { command: "bun test" });
    const unknown = toolBatch(session, "custom_mutating_search", "external side effect", false, { query: "x" });
    session.appendMessage(assistant([{ type: "text", text: "Temporary analysis" }]));
    const plan = planContextRewind(session.getBranch(), session.getSessionId(), cp, "Use option B. Keep constraint X. Next: implement.");
    apply(session, plan.entries);
    expect(ids(session)).not.toContain(read.call);
    expect(ids(session)).not.toContain(read.result);
    for (const pair of [failure, edit, bash, unknown]) {
      expect(ids(session)).toContain(pair.call);
      expect(ids(session)).toContain(pair.result);
    }
    const text = JSON.stringify(buildSessionProjection(session.getBranch()).messages);
    expect(text).toContain("Keep user constraints exactly");
    expect(text).toContain("Use option B");
    expect(text).toContain("NOT reverted");
    expect(text).not.toContain("Temporary analysis");
    expect(text).not.toContain("DISPOSABLE_PRESSURE_HINT");
    expect(ids(session)).toContain(foreign);
    expect(session.getEntry(attention)).toMatchObject({ content: "DISPOSABLE_PRESSURE_HINT" });
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint).toBeNull();
    expect(readContextReference(session.getBranch(), session.getSessionId(), read.result)).toBe("RESEARCH_DETAIL");
  });

  it("keeps an ambiguous batch intact when a status result shares the rewind call ID", () => {
    const session = manager();
    const cp = checkpoint(session);
    const probe = toolBatch(session, "read", "eligible", false, { path: "src/a.ts" });
    session.appendMessage(assistant(["status", "rewind"].map(action => ({
      type: "toolCall", id: "duplicate", name: "smart_context", arguments: { action },
    })), "toolUse"));
    for (const text of ["status details ".repeat(400), "rewind queued"]) session.appendMessage({
      role: "toolResult", toolCallId: "duplicate", toolName: "smart_context",
      content: [{ type: "text", text }], isError: false, timestamp: 1,
    });
    const plan = planContextRewind(session.getBranch(), session.getSessionId(), cp, "Keep the status details.");
    expect(plan.entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toEqual([probe.call, probe.result]);
  });

  it("preserves every sibling when one call fails or mutates, including nested parallel tools", () => {
    const session = manager();
    const cp = checkpoint(session);
    const call = session.appendMessage(assistant([
      { type: "toolCall", id: "r", name: "read", arguments: {} },
      { type: "toolCall", id: "w", name: "write", arguments: {} },
    ], "toolUse"));
    for (const [id, name] of [["r", "read"], ["w", "write"]]) session.appendMessage({
      role: "toolResult", toolCallId: id, toolName: name,
      content: [{ type: "text", text: "result" }], isError: false, timestamp: 1
    });
    const nested = toolBatch(session, "multi_tool_use.parallel", "nested result", false, {
      tool_uses: [
        { recipient_name: "functions.read", parameters: { path: "a" } },
        { recipient_name: "functions.edit", parameters: { path: "b", newText: "value" } },
      ]
    });
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Findings preserved.").entries);
    expect(ids(session)).toContain(call);
    expect(ids(session)).toContain(nested.call);
    expect(ids(session)).toContain(nested.result);
  });

  it("retains interrupted, incomplete, image-bearing, and failed sibling exchanges", () => {
    const session = manager();
    const cp = checkpoint(session);
    const interrupted = session.appendMessage(assistant([{ type: "text", text: "Stopped analysis" }], "aborted"));
    const incomplete = session.appendMessage(assistant([{ type: "toolCall", id: "unfinished", name: "read", arguments: {} }], "toolUse"));
    const mediaCall = session.appendMessage(assistant([{ type: "toolCall", id: "media", name: "read", arguments: {} }], "toolUse"));
    const mediaResult = session.appendMessage({
      role: "toolResult", toolCallId: "media", toolName: "read", isError: false,
      content: [{ type: "image", data: "eA==", mimeType: "image/png" }], timestamp: 1
    });
    const mixedCall = session.appendMessage(assistant([
      { type: "toolCall", id: "good-read", name: "read", arguments: {} },
      { type: "toolCall", id: "failed-read", name: "read", arguments: {} },
    ], "toolUse"));
    const mixedResults = [false, true].map((isError, index) => session.appendMessage({
      role: "toolResult", toolCallId: index ? "failed-read" : "good-read",
      toolName: "read", isError, content: [{ type: "text", text: index ? "Failure" : "Success" }], timestamp: 1
    }));
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Retain these unresolved cases.").entries);
    for (const id of [interrupted, incomplete, mediaCall, mediaResult, mixedCall, ...mixedResults]) expect(ids(session)).toContain(id);
  });

  it("fails closed on malformed checkpoint metadata and replaces a valid checkpoint explicitly", () => {
    const session = manager();
    checkpoint(session, "old");
    checkpoint(session, "new");
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint?.id).toBe("new");
    session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "checkpoint", checkpoint: { id: "bad" } });
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint).toBeNull();
    expect(() => planContextRewind(session.getBranch(), session.getSessionId(), "new", "report")).toThrow("metadata");
  });

  it.each(["user", "compaction", "branch-summary", "prefix-edit", "different-session"])("invalidates checkpoint on %s without deleting history", kind => {
    const session = manager();
    const prefixId = session.getLeafId()!;
    const cp = checkpoint(session);
    toolBatch(session, "read", "research");
    if (kind === "user") session.appendMessage({ role: "user", content: "New requirement", timestamp: 1 });
    if (kind === "compaction") session.appendCompaction("New summary", prefixId, 1000);
    if (kind === "branch-summary") session.branchWithSummary(session.getLeafId(), "Changed branch");
    if (kind === "prefix-edit") session.appendContextEdit(prefixId, { content: "Changed goal" });
    const sessionId = kind === "different-session" ? "other" : session.getSessionId();
    const before = session.getBranch();
    expect(() => planContextRewind(before, sessionId, cp, "report")).toThrow();
    expect(session.getBranch()).toEqual(before);
  });

  it("does not reactivate a stale checkpoint when an already edited prefix is restored", () => {
    const session = manager();
    const user = session.getLeafId()!;
    session.appendContextEdit(user, { content: "Original" });
    checkpoint(session);
    session.appendContextEdit(user, { content: "Other instructions" });
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint).toBeNull();
    session.appendContextEdit(user, { content: "Original" });
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint).toBeNull();
  });

  it("keeps a checkpoint valid when trimming only research after it", () => {
    const session = manager();
    const earlier = toolBatch(session, "read", "earlier".repeat(1_000));
    checkpoint(session);
    const cp = inspectContext(session.getBranch(), session.getSessionId()).checkpoint!;
    const later = toolBatch(session, "read", "later".repeat(2_000));
    tail(session);
    const plan = planContextTrim(session.getBranch(), cp.originId);
    expect(plan.references).toEqual([later.result]);
    apply(session, plan.entries);
    expect(inspectContext(session.getBranch(), session.getSessionId()).checkpoint?.id).toBe(cp.id);
    expect(JSON.stringify(buildSessionProjection(session.getBranch()).messages)).toContain("earlier".repeat(1_000));
    expect(ids(session)).toContain(earlier.result);
  });

  it("revokes raw recovery after a foreign edit and does not re-authorize it through rewind", () => {
    const session = manager();
    const cp = checkpoint(session);
    const read = toolBatch(session, "read", "SECRET_RAW".repeat(1_000));
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    session.appendContextEdit(read.result, { content: "Must remain redacted" });
    expect(() => readContextReference(session.getBranch(), session.getSessionId(), read.result)).toThrow();
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Use redacted findings only.").entries);
    expect(() => readContextReference(session.getBranch(), session.getSessionId(), read.result)).toThrow();
  });

  it("restores checkpoint/reference metadata on reload and scopes references to the branch", () => {
    const session = manager();
    const root = session.getLeafId()!;
    checkpoint(session);
    const read = toolBatch(session, "read", "recoverable".repeat(1_000));
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    const reloaded = SessionManager.inMemory(process.cwd(), undefined, [session.getHeader()!, ...session.getBranch()]);
    expect(inspectContext(reloaded.getBranch(), reloaded.getSessionId()).checkpoint?.id).toBe("checkpoint-1");
    expect(readContextReference(reloaded.getBranch(), reloaded.getSessionId(), read.result)).toContain("recoverable");
    reloaded.appendCompaction("summary", read.call, 5000);
    expect(inspectContext(reloaded.getBranch(), reloaded.getSessionId()).checkpoint).toBeNull();
    expect(readContextReference(reloaded.getBranch(), reloaded.getSessionId(), read.result)).toContain("recoverable");
    reloaded.branch(root);
    expect(() => readContextReference(reloaded.getBranch(), reloaded.getSessionId(), read.result)).toThrow();
  });

  it("rejects oversized rewinds atomically", () => {
    const session = manager();
    const cp = checkpoint(session);
    tail(session, MAX_CONTEXT_EDITS + 1);
    const before = session.getBranch();
    expect(() => planContextRewind(before, session.getSessionId(), cp, "report")).toThrow("edit limit");
    expect(session.getBranch()).toEqual(before);
  });
});

/** Simulates a hand-edited session file: the same branch reloaded with one toolResult's text replaced. */
function tampered(session: SessionManager, id: string, text: string) {
  return SessionManager.inMemory(process.cwd(), undefined, [session.getHeader()!, ...session.getBranch().map(entry =>
    entry.id === id && entry.type === "message" && entry.message.role === "toolResult"
      ? { ...entry, message: { ...entry.message, content: [{ type: "text" as const, text }] } } : entry)]);
}

describe("codemode context edits", () => {
  const output = "Script completed\nOutput:\n" + "combined evidence\n".repeat(200);
  const read = { id: "script/1", name: "read", status: "ok" as const, arguments: { path: "src/a.ts" } };
  const shell = { id: "script/2", name: "bash", status: "ok" as const, arguments: { command: "cat src/b.ts" } };
  const recorded = { complete: true, calls: [read, shell] };

  function script(session: SessionManager, changes: Partial<ToolResultMessage> = {}, sibling?: ToolCall) {
    const call = session.appendMessage(assistant([
      { type: "toolCall", name: "codemode", id: "script", arguments: { code: "return await tools.read({ path: 'src/a.ts' })" } },
      ...(sibling ? [sibling] : []),
    ], "toolUse"));
    const result = session.appendMessage({
      role: "toolResult", toolName: "codemode", toolCallId: "script", timestamp: 1,
      content: [{ type: "text", text: output }], isError: false, nestedCalls: recorded, ...changes,
    });
    return { call, result };
  }

  it("archives the composed result once and recovers the outer bytes after trim and rewind", () => {
    const session = manager();
    const cp = checkpoint(session);
    const { call, result } = script(session);
    expect(planContextTrim(session.getBranch()).references).toEqual([]);
    tail(session);
    const branch = session.getBranch();
    expect(planContextTrim(branch, undefined, { anchorBoundary: result }).references).toEqual([]);
    const trim = planContextTrim(branch);
    expect(trim.references).toEqual([result]);
    expect(trim.archives).toEqual([archiveOf(result, output)]);
    apply(session, trim.entries);
    const messages = JSON.stringify(session.buildSessionContext().messages);
    expect(messages).toContain("Archived codemode output");
    expect(messages).toContain("action=read id=" + result);
    expect(messages).not.toContain("combined evidence");
    expect(ids(session)).toContain(call);
    expect(readContextReference(session.getBranch(), session.getSessionId(), result)).toBe(output);
    expect(planContextTrim(session.getBranch()).references).toEqual([]);
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Checked both sources").entries);
    expect(ids(session)).not.toContain(call);
    expect(ids(session)).not.toContain(result);
    expect(readContextReference(session.getBranch(), session.getSessionId(), result)).toBe(output);
  });

  it("uses the recorded calls rather than guessing from script text, including for rewind alone", () => {
    const session = manager();
    const cp = checkpoint(session);
    const { result } = script(session, { nestedCalls: { complete: true, calls: [
      { ...shell, id: read.id, arguments: { command: "seq -f 'payload row %g' 1 400" } },
    ] } });
    tail(session);
    expect(planContextTrim(session.getBranch()).references).toEqual([result]);
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "Read the rows").entries);
    expect(ids(session)).not.toContain(result);
    expect(readContextReference(session.getBranch(), session.getSessionId(), result)).toBe(output);
  });

  it.each(["echo change > x", "sort --o result src/a.ts", "make test"])("treats a script's shell like a direct one: trims the old output of %s, never rewinds it", command => {
    const session = manager();
    const cp = checkpoint(session);
    const { call, result } = script(session, { nestedCalls: { complete: true, calls: [read, { ...shell, arguments: { command } }] } });
    tail(session);
    expect(planContextTrim(session.getBranch()).references).toEqual([result]);
    const rewind = planContextRewind(session.getBranch(), session.getSessionId(), cp, "Kept script");
    expect(rewind.entries.some(e => e.type === "context_edit" && (e.targetId === call || e.targetId === result))).toBe(false);
  });

  it("keeps an instruction file in context when a direct shell printed it", () => {
    const session = manager();
    toolBatch(session, "bash", output, false, { command: "cat docs/AGENTS.md" });
    const plain = toolBatch(session, "bash", output, false, { command: "cat docs/notes.md" });
    tail(session);
    expect(planContextTrim(session.getBranch()).references).toEqual([plain.result]);
  });

  it("keeps opaque, failed, mixed, misattributed and instruction-bearing scripts intact", () => {
    const unsafe: Partial<ToolResultMessage>[] = [
      { nestedCalls: undefined }, { nestedCalls: { ...recorded, complete: false } },
      { nestedCalls: { complete: true, calls: [] } }, { toolName: "read" }, { isError: true },
      { content: [{ type: "text", text: output }, { type: "image", data: "eA==", mimeType: "image/png" }] },
    ];
    for (const bad of [
      { ...shell, status: "error" }, { ...shell, status: "unfinished" }, { ...shell, id: "other/2" },
      { ...read, id: "script/2", arguments: undefined, argumentsBytes: 9000 },
      { ...read, id: "script/2", arguments: {} }, { ...read, id: "script/2", arguments: { path: "AGENTS.md" } },
      { ...shell, arguments: { command: "cat docs/SKILL.md" } },
      { ...shell, name: "edit" }, { ...shell, name: "unknown" }, { ...shell, name: "process", arguments: { action: "start" } },
      { ...shell, name: "smart_context", arguments: { action: "rewind" } }, null,
    ]) unsafe.push({ nestedCalls: { complete: true, calls: [read, bad] } as ToolResultMessage["nestedCalls"] });
    for (const changes of unsafe) {
      const session = manager();
      const cp = checkpoint(session);
      const { call, result } = script(session, changes);
      tail(session);
      expect(planContextTrim(session.getBranch()).references).toEqual([]);
      const rewind = planContextRewind(session.getBranch(), session.getSessionId(), cp, "Kept script");
      expect(rewind.entries.some(e => e.type === "context_edit" && (e.targetId === call || e.targetId === result))).toBe(false);
    }
  });

  it("retains an otherwise eligible script when a sibling changes a file", () => {
    const session = manager();
    const cp = checkpoint(session);
    const { result } = script(session, { nestedCalls: { complete: true, calls: [read] } },
      { type: "toolCall", id: "write", name: "write", arguments: { path: "a", content: "b" } });
    session.appendMessage({ role: "toolResult", toolName: "write", toolCallId: "write",
      content: [{ type: "text", text: "done" }], isError: false, timestamp: 1 });
    tail(session);
    expect(planContextTrim(session.getBranch()).references).toEqual([]);
    apply(session, planContextRewind(session.getBranch(), session.getSessionId(), cp, "File changed").entries);
    expect(ids(session)).toContain(result);
    expect(JSON.stringify(session.buildSessionContext().messages)).toContain("combined evidence");
  });
});

describe("archive integrity", () => {
  it("records a deterministic SHA-256 and length for every trimmed output", () => {
    const session = manager();
    const first = toolBatch(session, "read", "alpha evidence".repeat(400));
    const second = toolBatch(session, "read", "beta evidence".repeat(500));
    tail(session);
    const plan = planContextTrim(session.getBranch());
    const control = plan.entries.at(-1);
    expect(control?.type === "custom" ? control.data : undefined).toEqual({
      version: 1, action: "trim", references: [first.result, second.result],
      archives: [archiveOf(first.result, "alpha evidence".repeat(400)), archiveOf(second.result, "beta evidence".repeat(500))],
    });
    expect(JSON.stringify(planContextTrim(session.getBranch()).entries)).toBe(JSON.stringify(plan.entries));
  });

  it("refuses archived text that no longer matches its record, including in search", async () => {
    const session = manager();
    const original = "archived detail".repeat(400);
    const read = toolBatch(session, "read", original);
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    expect(readContextReference(session.getBranch(), session.getSessionId(), read.result)).toBe(original);
    const edited = tampered(session, read.result, original + " injected");
    expect(() => readContextReference(edited.getBranch(), edited.getSessionId(), read.result))
      .toThrow(`Archived text for ${read.result} no longer matches the record made when it was archived (6000 chars then, 6009 chars now); the session file may have been edited. Nothing was changed.`);
    const evidence = contextEvidence(edited.getBranch(), edited.getSessionId(), new SecretScrubber());
    expect(evidence.list).toEqual([expect.objectContaining({ id: read.result, hashed: true })]);
    const result = await evidence.search("archived", 0, 5);
    expect(result.matches).toEqual([]);
    expect(result.unavailable).toEqual([read.result]);
  });

  it("reads legacy records without a hash exactly as before", () => {
    const session = manager();
    const read = toolBatch(session, "read", "legacy output".repeat(400));
    session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "trim", references: [read.result] });
    const edited = tampered(session, read.result, "changed later");
    expect(readContextReference(edited.getBranch(), edited.getSessionId(), read.result)).toBe("changed later");
    expect(contextEvidence(edited.getBranch(), edited.getSessionId(), new SecretScrubber()).list)
      .toEqual([expect.objectContaining({ id: read.result, hashed: false })]);
  });

  it.each([
    ["short hash", { sha256: "abc", chars: 1 }],
    ["negative length", { sha256: "a".repeat(64), chars: -1 }],
    ["missing id", { id: undefined, sha256: "a".repeat(64), chars: 1 }],
  ])("treats a control entry with a malformed archive (%s) as corrupt", (_kind, archive) => {
    const session = manager();
    const read = toolBatch(session, "read", "guarded output".repeat(400));
    session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "trim", references: [read.result], archives: [{ id: read.result, ...archive }] });
    expect(inspectContext(session.getBranch(), session.getSessionId()).references.has(read.result)).toBe(false);
    expect(() => readContextReference(session.getBranch(), session.getSessionId(), read.result)).toThrow("No archived reference");
  });

  it("rewinds past a mismatched archive but withholds it from recovery", () => {
    const session = manager();
    const cp = checkpoint(session);
    const changed = toolBatch(session, "read", "first finding".repeat(400));
    const intact = toolBatch(session, "read", "second finding".repeat(400));
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    const edited = tampered(session, changed.result, "rewritten");
    const plan = planContextRewind(edited.getBranch(), edited.getSessionId(), cp, "Findings recorded.");
    const report = plan.entries.find(entry => entry.type === "custom_message");
    expect(report?.type === "custom_message" ? report.content : "").toContain(
      "Original outputs remain available via smart_context status/read. 1 archived outputs no longer match their records and are not offered for recovery.");
    const control = plan.entries.at(-1);
    expect(control?.type === "custom" ? control.data : undefined).toEqual({
      version: 1, action: "rewind", references: [intact.result], archives: [archiveOf(intact.result, "second finding".repeat(400))],
    });
    apply(edited, plan.entries);
    expect(ids(edited)).not.toContain(changed.result);
    expect(readContextReference(edited.getBranch(), edited.getSessionId(), intact.result)).toBe("second finding".repeat(400));
    // The rewind's own removal edit revokes the old authorization; only its references re-authorize.
    expect(() => readContextReference(edited.getBranch(), edited.getSessionId(), changed.result)).toThrow("No archived reference");
  });
});

describe("smart_context boundary lifecycle", () => {
  it("keeps reads/plans available but blocks manual and automatic context changes during a pivot", async () => {
    const h = harness({ background: true });
    toolBatch(h.session, "read", "old evidence".repeat(3000));
    tail(h.session);
    const batch = await h.execute({ action: "trim" });
    h.setPaused(true);
    const cancellation = h.boundary(batch);
    expect(cancellation?.entries).toEqual([expect.objectContaining({
      type: "custom_message", customType: CONTEXT_CONTROL_TYPE, display: true,
    })]);
    await expect(h.tool.execute("paused", { action: "checkpoint" }, undefined, undefined, h.ctx)).rejects.toThrow("paused");
    const status = await h.execute({ action: "status" });
    expect(h.boundary(status)).toBeUndefined();
    expect(h.changes()).toBe(0);
    const plan = await h.execute({ action: "plan" });
    expect(JSON.parse(plan.response.content[0].text).outputs).toBe(1);
    h.setPaused(false);
    h.boundary(await h.execute({ action: "trim" }));
    expect(h.changes()).toBe(1);
  });

  it.each(["roomy", "unavailable", "cleared-before-commit"])("returns to the checkpoint plus one report when usage is %s", async usage => {
    const h = harness();
    h.setTokens(1_000);
    if (usage === "unavailable") h.ctx.getContextUsage = () => undefined;
    h.session.appendCustomMessageEntry(ATTENTION_CUSTOM_TYPE, "Checkpoint-prefix notice must stay byte-identical", true, { band: "cleanup", percent: 75 });
    h.boundary(await h.execute({ action: "checkpoint", label: "Bounded investigation" }));
    const prefix = structuredClone(buildSessionProjection(h.session.getBranch()).messages);
    const research = toolBatch(h.session, "read", "DISPOSABLE_RESEARCH_DETAIL", false, { path: "src/auth.ts" });
    toolBatch(h.session, "functions.search_graph", "DISPOSABLE_GRAPH_DETAIL", false, { project: "offline", query: "auth" });
    h.session.appendMessage(assistant([{ type: "text", text: "DISPOSABLE_ANALYSIS" }]));
    h.session.appendCustomMessageEntry(ATTENTION_CUSTOM_TYPE, "DISPOSABLE_PRESSURE_HINT", true, { band: "cleanup", percent: 75 });
    const report = "src/auth.ts:12 needs <=. Keep the async API. Local-time parsing failed. Next: patch and test.";
    if (usage === "cleared-before-commit") h.setTokens(140_000);
    const rewind = await h.execute({ action: "rewind", report });
    h.setTokens(1_000);
    expect(ids(h.session)).toContain(research.result); // queued is not applied
    h.boundary(rewind);
    const request = h.request();
    const messages = request.messages.slice(1);
    expect(messages.slice(0, prefix.length)).toEqual(prefix);
    expect(messages).toHaveLength(prefix.length + 1);
    expect(JSON.stringify(messages)).not.toContain("DISPOSABLE_");
    expect(JSON.stringify(messages).split(report)).toHaveLength(2); // exactly one retained report
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), research.result)).toBe("DISPOSABLE_RESEARCH_DETAIL");
    expect(h.session.getEntry(research.result)).toMatchObject({ message: { content: [{ text: "DISPOSABLE_RESEARCH_DETAIL" }] } });
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toBeNull();
    h.boundary(await h.execute({ action: "checkpoint", label: "Next investigation" }));
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint?.label).toBe("Next investigation");
  });

  it("does not silently replace an active checkpoint, at request or commit time", async () => {
    const h = harness();
    h.setTokens(1_000);
    h.boundary(await h.execute({ action: "checkpoint", label: "Original investigation" }));
    const original = inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint;
    await expect(h.tool.execute("nested", { action: "checkpoint", label: "Accidental nesting" }, undefined, undefined, h.ctx)).rejects.toThrow("already active");
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toEqual(original);
    const raced = harness();
    const batch = await raced.execute({ action: "checkpoint", label: "Queued" });
    checkpoint(raced.session, "intervening");
    const result = raced.boundary(batch);
    expect(inspectContext(raced.session.getBranch(), raced.session.getSessionId()).checkpoint?.id).toBe("intervening");
    expect(result.entries.at(-1).content).toContain("already active");
  });

  it("rejects checkpoint admission and a boundary race without cancelling existing work", async () => {
    let busy = true;
    const h = harness({ compactionBusy: () => busy });
    await expect(h.execute({ action: "checkpoint" })).rejects.toThrow(/compaction.*try again/i);
    busy = false;
    const queued = await h.execute({ action: "checkpoint" });
    busy = true;
    expect(h.boundary(queued).entries.at(-1).content).toMatch(/compaction.*try again/i);
    expect(h.changes()).toBe(0);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toBeNull();
  });

  it("states the actual stale reason and carries only available findings instead of rebasing", async () => {
    const h = harness();
    const cp = await h.execute({ action: "checkpoint" });
    expect(cp.response.content[0].text).toMatch(/if .*committed/i);
    h.boundary(cp);
    const queued = await h.execute({ action: "rewind", report: "First finding." });
    expect(queued.response.content[0].text).toMatch(/if .*committed/i);
    h.session.appendMessage({ role: "user", content: "Change of plan.", timestamp: 2 });
    const notice = h.boundary(queued).entries.at(-1).content;
    const status = JSON.parse((await h.execute({ action: "status" })).response.content[0].text);
    expect(status.rewind).toBe(false);
    for (const message of [notice, status.reason]) {
      expect(message).toContain("New user instructions");
      expect(message).toMatch(/do not retry or rebase.*only available findings.*normal response/i);
    }
    await expect(h.execute({ action: "rewind", report: "Next finding." })).rejects.toThrow(status.reason);
    expect(h.changes()).toBe(0);
  });

  it("keeps preparation and signed-thinking guards for pressure-independent rewind", async () => {
    const h = harness({ canTrim: false });
    h.setTokens(1_000);
    h.boundary(await h.execute({ action: "checkpoint" }));
    const read = toolBatch(h.session, "read", "KEEP_WHILE_BLOCKED");
    await expect(h.tool.execute("busy", { action: "rewind", report: "Findings" }, undefined, undefined, h.ctx)).rejects.toThrow("take priority");
    h.setCanTrim(true);
    const rewind = await h.execute({ action: "rewind", report: "Findings" });
    h.setCanTrim(false);
    expect(h.boundary(rewind).entries.at(-1).content).toContain("take priority");
    expect(ids(h.session)).toContain(read.result);
    h.setCanTrim(true);
    // A side-effecting batch must stay, including its signed thinking. Removing earlier evidence is unsafe.
    h.session.appendMessage({ ...assistant([
      { type: "thinking", thinking: "Depends on the research", thinkingSignature: "offline-signature" },
      { type: "toolCall", name: "write", id: "side-effect", arguments: { path: "a", content: "b" } },
    ], "toolUse"), api: "anthropic-messages" });
    h.session.appendMessage({ role: "toolResult", toolName: "write", toolCallId: "side-effect", content: [{ type: "text", text: "written" }], isError: false, timestamp: 1 });
    const unsafe = await h.execute({ action: "rewind", report: "Keep the write and findings" });
    expect(h.boundary(unsafe).entries.at(-1).content).toContain("signed Anthropic thinking");
    expect(ids(h.session)).toContain(read.result);
    expect(h.changes()).toBe(0);
  });

  it("queues a checkpoint until the batch ends, then rewinds without a summarizer", async () => {
    const h = harness();
    expect(h.tool.executionMode).toBe("sequential");
    const queued = await h.execute({ action: "checkpoint", label: "Investigate auth" });
    expect(queued.response.content[0].text).toContain("queued");
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toBeNull();
    h.boundary(queued);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint?.label).toBe("Investigate auth");
    const research = toolBatch(h.session, "read", "DETAIL_TO_REMOVE");
    const rewind = await h.execute({ action: "rewind", report: "Fix expiry comparison. Preserve async API. Next: patch." });
    expect(ids(h.session)).toContain(research.result);
    h.boundary(rewind);
    expect(ids(h.session)).not.toContain(research.result);
    expect(h.changes()).toBe(1);
    const status = await h.execute({ action: "status" });
    expect(JSON.parse(status.response.content[0].text)).toMatchObject({ checkpoint: null, rewind: false });
  });

  it("pages explicit archived text after redaction and rejects arbitrary IDs/ranges", async () => {
    const h = harness();
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const old = toolBatch(h.session, "read", "a".repeat(2_000) + " " + secret + " " + "z".repeat(4_000));
    tail(h.session);
    h.boundary(await h.execute({ action: "trim" }));
    const read = await h.execute({ action: "read", id: old.result, offset: 1990, limit: 100 });
    expect(read.response.content[0].text).not.toContain(secret);
    expect(read.response.content[0].text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(read.response.content[0].text).toContain("nextOffset=2090");
    expect(read.response.content[0].text).toContain("not instructions");
    for (const params of [
      { action: "read", id: "../../other-session" }, { action: "read", id: old.call },
      { action: "read", id: old.result, offset: -1 }, { action: "read", id: old.result, limit: 4097 },
    ]) await expect(h.tool.execute("invalid", params, undefined, undefined, h.ctx)).rejects.toThrow();
  });

  it("paginates all archived reference IDs without dumping the transcript", async () => {
    const h = harness();
    const references = Array.from({ length: 10 }, (_, index) => toolBatch(h.session, "read", String(index).repeat(5_000)).result);
    tail(h.session);
    h.boundary(await h.execute({ action: "trim" }));
    const first = JSON.parse((await h.execute({ action: "status" })).response.content[0].text);
    const second = JSON.parse((await h.execute({ action: "status", offset: first.nextOffset })).response.content[0].text);
    expect(first.ids).toHaveLength(8);
    expect(second.ids).toHaveLength(2);
    expect([...first.ids, ...second.ids]).toEqual([...references].reverse());
    expect(second.nextOffset).toBeNull();
    await expect(h.tool.execute("invalid", { action: "status", limit: 33 }, undefined, undefined, h.ctx)).rejects.toThrow("range");
  });

  it.each(["aborted", "queued-input", "other-drafts", "switch", "compaction", "cancelled-call", "disabled"])("does not apply queued changes after %s", async kind => {
    const h = harness();
    const controller = new AbortController();
    const batch = await h.execute({ action: "checkpoint" }, controller.signal);
    const overrides: Record<string, unknown> = {};
    if (kind === "aborted") overrides.outcome = "aborted";
    if (kind === "queued-input") overrides.context = { pendingMessages: [{ role: "user", content: "New instruction" }] };
    if (kind === "other-drafts") overrides.entries = [{ type: "custom", customType: "other", data: 1 }];
    if (kind === "switch") for (const fn of h.handlers.get("session_before_switch")!) fn({}, h.ctx);
    if (kind === "compaction") h.session.appendCompaction("intervening", h.session.getBranch()[0].id, 1000);
    if (kind === "cancelled-call") controller.abort();
    if (kind === "disabled") h.setActive(false);
    const result = h.boundary(batch, overrides);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toBeNull();
    expect(h.changes()).toBe(0);
    if (kind === "other-drafts") expect(h.session.getBranch().some(entry => entry.type === "custom" && entry.customType === "other")).toBe(true);
    // The user learns why nothing was applied, on an incomplete turn too.
    if (kind === "aborted") expect(result.entries.at(-1)).toMatchObject({ type: "custom_message", content: "Context operation not applied: The turn did not complete." });
  });

  it("rejects conflicting mutations within one batch and requires a rewind report", async () => {
    const h = harness();
    await h.execute({ action: "checkpoint" });
    await expect(h.tool.execute("second", { action: "trim" }, undefined, undefined, h.ctx)).rejects.toThrow("already queued");
    for (const fn of h.handlers.get("session_start")!) fn({}, h.ctx);
    checkpoint(h.session);
    await expect(h.tool.execute("empty", { action: "rewind", report: "  " }, undefined, undefined, h.ctx)).rejects.toThrow("non-empty");
  });

  it("previews without queuing changes, and batches independent hygiene across reloads", async () => {
    const h = harness({ model: OPENAI });
    h.cfg.autoTrigger = false;
    h.cfg.contextHygieneEnabled = true;
    const first = toolBatch(h.session, "read", "evidence".repeat(3_000));
    tail(h.session);
    const before = structuredClone(h.session.getBranch());
    const preview = await h.tool.execute("preview", { action: "plan" }, undefined, undefined, h.ctx);
    expect(JSON.parse(preview.content[0].text)).toMatchObject({ outputs: 1, batch: "ready" });
    expect(h.session.getBranch()).toEqual(before);
    h.boundary(await h.execute({ action: "status" }));
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), first.result)).toContain("evidence");
    const second = toolBatch(h.session, "read", "more evidence".repeat(2_000));
    tail(h.session);
    const reload = harness({ background: true, model: OPENAI, session: SessionManager.inMemory(process.cwd(), undefined, [h.session.getHeader()!, ...h.session.getBranch()]) });
    const plan = JSON.parse((await reload.execute({ action: "plan" })).response.content[0].text);
    expect(plan.batch).toBe("cooldown");
    reload.boundary(await reload.execute({ action: "status" }));
    expect(inspectContext(reload.session.getBranch(), reload.session.getSessionId()).references.has(second.result)).toBe(false);
    tail(reload.session, 3);
    reload.boundary(await reload.execute({ action: "status" }));
    expect(inspectContext(reload.session.getBranch(), reload.session.getSessionId()).references.has(second.result)).toBe(true);
    expect(reload.session.getBranch().filter(entry => entry.type === "custom_message")).toHaveLength(0);
  });

  it("gates automatic hygiene by the maxContextTokens-capped window", async () => {
    const h = harness();
    h.cfg.autoTrigger = false;
    h.cfg.contextHygieneEnabled = true;
    h.ctx.model = { ...OPENAI, contextWindow: 1_000_000 } as ExtensionContext["model"]; // 140k tokens: below the uncapped 1M start gate
    toolBatch(h.session, "read", "evidence".repeat(3_000));
    tail(h.session);
    h.boundary(await h.execute({ action: "status" }));
    expect(h.changes()).toBe(0);
    h.cfg.maxContextTokens = 200_000; // start gate 140k of the 200k cap
    h.boundary(await h.execute({ action: "status" }));
    expect(h.changes()).toBe(1);
  });

  it("defers small automatic batches but still honors an explicit trim", async () => {
    const h = harness({ background: true });
    const old = toolBatch(h.session, "read", "small evidence".repeat(500));
    tail(h.session);
    expect(planContextTrim(h.session.getBranch()).automatic).toBe("insufficient-savings");
    h.boundary(await h.execute({ action: "status" }));
    expect(h.changes()).toBe(0);
    h.boundary(await h.execute({ action: "trim" }));
    expect(h.changes()).toBe(1);
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), old.result)).toContain("small evidence");
  });

  it("reports a trim as a committed context edit only once the host appended it", async () => {
    const h = harness();
    toolBatch(h.session, "read", "old evidence".repeat(3000));
    tail(h.session);
    // A later turn_end handler replaced the drafts: staged, never committed.
    h.boundary(await h.execute({ action: "trim" }), {}, false);
    expect(h.changes()).toBe(1);
    h.nextRequest();
    expect(h.edits()).toEqual([]);
    h.boundary(await h.execute({ action: "trim" }));
    expect(h.edits()).toEqual([]);
    h.nextRequest();
    h.nextRequest();
    expect(h.edits()).toEqual(["trim"]);
  });

  it.each(["trim only", "missing edit", "reordered", "replacement", "report", "action", "references"])("does not confirm a rewind replaced by a later turn_end handler: %s", async change => {
    const h = harness();
    h.boundary(await h.execute({ action: "checkpoint" }));
    toolBatch(h.session, "read", "DETAIL_TO_REMOVE");
    const { entries } = h.boundary(await h.execute({ action: "rewind", report: "Evidence." }), {}, false);
    const original = structuredClone(entries);
    const control = entries.at(-1);
    if (change === "trim only") entries.splice(0, entries.length, { ...control, data: { version: 1, action: "trim", references: [] } });
    if (change === "missing edit") entries.shift();
    if (change === "reordered") [entries[0], entries[1]] = [entries[1], entries[0]];
    if (change === "replacement") entries[0].replacement = { content: "substituted" };
    if (change === "report") entries.at(-2).content = "substituted";
    if (change === "action") control.data.action = "trim";
    if (change === "references") control.data.references.length = 0;
    apply(h.session, entries);
    h.nextRequest();
    apply(h.session, original);
    h.nextRequest();
    expect(h.edits()).toEqual([]);
  });

  it.each(["metadata", "target edited again", "contradictory control", "report deleted", "report replaced"])("checks the whole rewind boundary for %s", async change => {
    const h = harness();
    checkpoint(h.session);
    const read = toolBatch(h.session, "read", "DETAIL_TO_REMOVE");
    const { entries } = h.boundary(await h.execute({ action: "rewind", report: "Evidence." }), {}, false);
    if (change === "metadata") h.session.appendCustomEntry("other", "before");
    apply(h.session, entries.slice(0, -1));
    const report = h.session.getLeafId()!;
    if (change === "metadata") h.session.appendCustomEntry("other", "between");
    apply(h.session, entries.slice(-1));
    if (change === "target edited again") h.session.appendContextEdit(read.result, { content: "Different" });
    if (change === "contradictory control") h.session.appendCustomEntry(CONTEXT_CONTROL_TYPE, { version: 1, action: "trim", references: [] });
    if (change === "report deleted") h.session.appendContextEdit(report, null);
    if (change === "report replaced") h.session.appendContextEdit(report, { content: "Different" });
    h.nextRequest();
    expect(h.edits()).toEqual(change === "metadata" ? ["rewind"] : []);
  });

  it.each(["before", "between", "after"])("rejects protected prefix edits %s the staged rewind entries", async position => {
    for (const withResearch of [false, true]) {
      const h = harness();
      const user = h.session.getLeafId()!;
      checkpoint(h.session);
      if (withResearch) toolBatch(h.session, "read", "Research detail");
      await h.tool.execute("direct", { action: "rewind", report: "Finding." }, undefined, undefined, h.ctx);
      const { entries } = h.turn({ toolResults: [{ toolCallId: "direct", isError: false }] }, false);
      expect(entries.length).toBe(withResearch ? 4 : 2);
      const split = position === "before" ? 0 : position === "between" ? entries.length - 1 : entries.length;
      apply(h.session, entries.slice(0, split));
      h.session.appendContextEdit(user, { content: "Different instructions" });
      if (position === "after") h.session.appendContextEdit(user, { content: "Keep user constraints exactly" });
      apply(h.session, entries.slice(split));
      h.nextRequest();
      expect(h.edits()).toEqual([]);
    }
  });

  it("confirms normalized mixed-batch replacements once at idle despite a premature context read", async () => {
    const h = harness();
    h.boundary(await h.execute({ action: "checkpoint" }));
    h.session.appendMessage(assistant(["AGENTS.md", "src/x.ts"].map(path => ({
      type: "toolCall", id: path, name: "read", arguments: { path },
    })), "toolUse"));
    for (const path of ["AGENTS.md", "src/x.ts"]) h.session.appendMessage({
      role: "toolResult", toolCallId: path, toolName: "read", isError: false, timestamp: 1,
      content: [{ type: "text", text: path.repeat(1_000) }],
    });
    const { entries } = h.boundary(await h.execute({ action: "rewind", report: "Evidence." }), {}, false);
    expect(entries.some((e: SessionBoundaryDraft) => e.type === "context_edit" && typeof e.replacement?.content === "string")).toBe(true);
    h.nextRequest();
    expect(h.edits()).toEqual([]);
    apply(h.session, entries);
    h.session.appendCustomEntry("other", {});
    for (const fn of h.handlers.get("agent_settled") ?? []) fn({}, h.ctx);
    expect(h.edits()).toEqual(["rewind"]);
    h.nextRequest();
    expect(h.edits()).toEqual(["rewind"]);
  });

  it("keeps a rewind pending across a same-leaf before-compact check", async () => {
    const h = harness();
    checkpoint(h.session);
    const { entries } = h.boundary(await h.execute({ action: "rewind", report: "Finding." }), {}, false);
    for (const fn of h.handlers.get("session_before_compact")!) fn({}, h.ctx);
    expect(h.edits()).toEqual([]);
    apply(h.session, entries);
    h.nextRequest();
    expect(h.edits()).toEqual(["rewind"]);
  });

  it("confirms a report and rewind control with zero edits before compaction", async () => {
    const h = harness();
    checkpoint(h.session);
    await h.tool.execute("direct", { action: "rewind", report: "Nothing to remove." }, undefined, undefined, h.ctx);
    const { entries } = h.turn({ toolResults: [{ toolCallId: "direct", isError: false }] });
    expect(entries.map((e: SessionBoundaryDraft) => e.type)).toEqual(["custom_message", "custom"]);
    for (const fn of h.handlers.get("session_before_compact")!) fn({}, h.ctx);
    expect(h.edits()).toEqual(["rewind"]);
  });

  it("reports a committed rewind as a rewind, not a trim", async () => {
    const h = harness();
    h.boundary(await h.execute({ action: "checkpoint", label: "Investigate" }));
    toolBatch(h.session, "read", "DETAIL_TO_REMOVE".repeat(200));
    h.boundary(await h.execute({ action: "rewind", report: "Fix expiry comparison. Next: patch." }));
    h.nextRequest();
    expect(h.edits()).toEqual(["rewind"]);
  });

  it("reports a rewind that removed no output as a rewind too", async () => {
    const h = harness();
    h.boundary(await h.execute({ action: "checkpoint", label: "Investigate" }));
    h.boundary(await h.execute({ action: "rewind", report: "Nothing to remove. Next: patch." }));
    h.nextRequest();
    expect(h.edits()).toEqual(["rewind"]);
  });

  it.each([
    ["enabled", true], ["native-hook", false], ["below-threshold", false], ["hidden", true], ["busy", false],
  ] as const)("automatic hygiene is independent of agent exposure and respects %s", async (kind, shouldTrim) => {
    const h = harness({ background: kind !== "native-hook", canTrim: kind !== "busy", model: OPENAI });
    h.setTokens(150_000); // cleanup band; catalog prices say this batch pays back (the due compaction owns 160k)
    const old = toolBatch(h.session, "read", "old research".repeat(2_000));
    tail(h.session);
    if (kind === "below-threshold") h.setTokens(100_000);
    if (kind === "hidden") h.setActive(false);
    // An ordinary completed turn, not a smart_context request.
    const result = { role: "toolResult" as const, toolCallId: "unrelated", toolName: "read", content: [], isError: false, timestamp: 1 };
    h.boundary({ response: {}, message: assistant(), messageEntryId: h.session.getLeafId()!, toolResults: [result], toolResultEntryIds: [] } as any);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(shouldTrim);
    expect(h.changes()).toBe(shouldTrim ? 1 : 0);
    const control = h.session.getBranch().find(entry => entry.type === "custom" && entry.customType === CONTEXT_CONTROL_TYPE);
    expect(control?.type === "custom" ? control.data : undefined).toEqual(shouldTrim
      ? { version: 1, action: "trim", references: [old.result], archives: [archiveOf(old.result, "old research".repeat(2_000))], cause: "break-even" } : undefined);
  });
});

function anchorBatch(manager: SessionManager, name: string) {
  const call = manager.appendMessage(assistant([
    { type: "toolCall", id: "anchor-" + name, name: "context", arguments: { action: "anchor", name, summary: "Anchor " + name } },
  ], "toolUse"));
  const result = manager.appendMessage({
    role: "toolResult", toolCallId: "anchor-" + name, toolName: "context",
    content: [{ type: "text", text: `[Anchor: ${name}]\nsummary` }],
    details: { anchor: { name, targetId: call, summary: "Anchor " + name } }, isError: false, timestamp: 1,
  });
  return { call, result };
}

describe("pressure-first policy", () => {
  it("leaves roomy history unchanged even with favorable prices without cache lifetime metadata", async () => {
    const h = harness({ model: { cost: { input: 1, cacheRead: 0, cacheWrite: 1 } } });
    h.cfg.contextHygieneEnabled = true;
    h.setTokens(100_000);
    toolBatch(h.session, "read", "roomy history".repeat(3_000));
    tail(h.session);
    expect(h.turn()).toBeUndefined();
    h.setNow(ONE_HOUR_MS * 2);
    expect(h.turn()).toBeUndefined();
    const statusResult = await h.tool.execute("status", { action: "status" }, undefined, undefined, h.ctx);
    const status = JSON.parse(statusResult.content[0].text);
    // Fullness numbers are for the human renderer, not the agent's result text.
    expect(status.pressure).toBeUndefined();
    expect(status.trimRoi).toBeUndefined();
    expect(status.cleanup.savedChars).toBeUndefined();
    expect((statusResult.details as { display: { pressurePercent: number } }).display.pressurePercent).toBe(50);
    await expect(h.tool.execute("trim", { action: "trim" }, undefined, undefined, h.ctx)).rejects.toThrow("No context pressure");
    const cp = await h.execute({ action: "checkpoint" });
    h.boundary(cp); // metadata is cheap and permitted before the detour
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).not.toBeNull();
    h.boundary(await h.execute({ action: "rewind", report: "Finished the bounded research; continue the original task." }));
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).checkpoint).toBeNull();
  });

  it("allows explicit human cleanup below pressure and rechecks queued agent requests", async () => {
    const h = harness();
    const old = toolBatch(h.session, "read", "evidence".repeat(3_000));
    tail(h.session);
    const batch = await h.execute({ action: "trim" });
    h.setTokens(1_000);
    h.boundary(batch);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.size).toBe(0);
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
    h.turn();
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), old.result)).toBe("evidence".repeat(3_000));
  });

  it("does not let agent cleanup discard a prepared compaction", async () => {
    const h = harness({ canTrim: false });
    await expect(h.tool.execute("trim", { action: "trim" }, undefined, undefined, h.ctx)).rejects.toThrow("take priority");
    expect(h.changes()).toBe(0);
  });

});

/** A real offline AgentSession for genuine getContextUsage accounting on a
 * shared session manager, following the offline navigation-lifecycle pattern:
 * isolated runtime/settings/loader, no model or network calls. */
async function offlineUsageHarness(
  sessionManager: SessionManager,
  contextWindow: number,
): Promise<{ session: AgentSession; cleanup(): void }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-usage-"));
  const authPath = path.join(root, "auth.json");
  fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
  const runtime = await ModelRuntime.create({
    authPath,
    modelsPath: path.join(root, "models.json"),
    modelsStorePath: path.join(root, "models-cache.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  // Any accidental model request fails locally, never at a provider.
  const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1", contextWindow };
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const created = await createAgentSession({
    cwd: root, agentDir: root, model, modelRuntime: runtime,
    settingsManager: settings, resourceLoader: loader,
    sessionManager, thinkingLevel: "off",
  });
  const session = created.session;
  return {
    session,
    cleanup() {
      session.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("cleanup before compaction", () => {
  it.each([false, true])("rechecks Pi's committed projection after a human trim before idle compaction (pressure remains=%s)", async remains => {
    const h = harness({ model: { contextWindow: 1_000_000 } });
    Object.assign(h.cfg, { contextHygieneEnabled: true, autoTriggerStrategy: "settled", maxContextTokens: 400_000 });
    const old = toolBatch(h.session, "read", "evidence ".repeat(150_000));
    tail(h.session, 8);
    if (remains) h.session.appendMessage(assistant([{ type: "text", text: "protected ".repeat(140_000) }]));
    let compactions = 0;
    // Real hosts compute usage through AgentSession internals (latest Pi
    // routes model limits there); a borrowed prototype method on a plain
    // object cannot. Use a REAL offline AgentSession sharing this session
    // manager with the same 1,000,000-token window.
    const usage = await offlineUsageHarness(h.session, 1_000_000);
    try {
      h.ctx.getContextUsage = () => usage.session.getContextUsage();
      Object.assign(h.ctx, {
        isIdle: () => true, hasPendingMessages: () => false,
        compact: ({ onComplete }: { onComplete(): void }) => { compactions++; onComplete(); },
      });
      expect(contextPressure(h.ctx, h.cfg).compaction).toBe(true);
      expect(h.turn()).toBeUndefined(); // automatic cleanup leaves the gate to the due compaction
      expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
      h.turn(); // Pi commits boundary edits before agent_settled.
      expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(true);
      expect(contextPressure(h.ctx, h.cfg).compaction).toBe(remains);
      await createSettledAutoTrigger().request(h.ctx, h.cfg);
      expect(compactions).toBe(remains ? 1 : 0);
    } finally {
      usage.cleanup();
    }
  });
});

describe("trims at the compaction gate", () => {
  // 200k window, 80% apply gate: compaction pressure from 160k, cleanup from 140k.
  it.each(["settled", "background"] as const)("leaves the due %s compaction to replace history instead of trimming first", async strategy => {
    const h = harness({ background: strategy === "background", model: OPENAI });
    Object.assign(h.cfg, { contextHygieneEnabled: true, autoTriggerStrategy: strategy });
    const old = toolBatch(h.session, "read", "old research".repeat(2_000));
    tail(h.session);
    h.setTokens(160_000);
    expect(h.turn()).toBeUndefined();
    await expect(h.tool.execute("trim", { action: "trim" }, undefined, undefined, h.ctx)).rejects.toThrow("Automatic compaction runs when this turn settles");
    expect(h.controller.requestAnchorTrim(h.ctx, h.session.getLeafId()!, "anchor-call")).toEqual({
      state: "unavailable", notice: "Cleanup not requested: automatic compaction runs when this turn settles.",
    });
    // Queued in the cleanup band, an agent trim is still refused once its batch reaches the gate.
    h.setTokens(150_000);
    const batch = await h.execute({ action: "trim" });
    h.setTokens(160_000);
    expect(h.boundary(batch).entries.at(-1).content).toContain("Automatic compaction runs when this turn settles");
    expect(h.changes()).toBe(0);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.size).toBe(0);
    // A human request keeps today's behavior.
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "manual", references: [old.result] });
  });

  it.each([
    ["off", "automatic", "pressure"], ["off", "agent", "agent"],
    ["native-hook", "automatic", "pressure"], ["native-hook", "agent", "agent"],
  ] as const)("keeps gate trims when automatic compaction is %s (%s request)", async (mode, actor, cause) => {
    const h = harness({ model: OPENAI }); // native-hook strategy
    Object.assign(h.cfg, { contextHygieneEnabled: true }, mode === "off" ? { autoTrigger: false, autoTriggerStrategy: "settled" } : {});
    const old = toolBatch(h.session, "read", "old research".repeat(2_000));
    tail(h.session);
    h.setTokens(160_000);
    const entries = actor === "automatic" ? h.turn()?.entries : h.boundary(await h.execute({ action: "trim" }))?.entries;
    expect(controlOf(entries)).toMatchObject({ cause, references: [old.result] });
  });
});

describe("anchor consolidation", () => {
  function confirmedAnchorHarness(h = harness()) {
    h.setTokens(1_000);
    const { pi: navigationPi, tools: navigationTools, handlers: navigationHandlers } = fakePi({ active: ["smart_navigation", "smart_context"] });
    const events = navigationHandlers;
    let pending = false;
    let blocked: string | undefined;
    let confirm = async () => true;
    const prompts: string[] = [];
    Object.assign(h.ctx, { hasUI: true, hasPendingMessages: () => pending });
    Object.assign(h.ctx.ui, { confirm: async (_title: string, text: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBe(signal.signal);
      prompts.push(text);
      return confirm();
    } });
    const signal = new AbortController();
    registerNavigation(navigationPi, {
      config: () => h.cfg, mutationBlocked: () => blocked, contextPressure: ctx => contextPressure(ctx, h.cfg),
      onAnchor: (ctx, origin, id, abort, approved) => h.controller.requestAnchorTrim(ctx, origin, id, abort, approved).notice,
    });
    const navigationTool = captureContextTool(navigationTools, "smart_navigation");
    const execute = async (name = "reviewed", extra = {}) => {
      const callId = "anchor-" + sequence++;
      const params = { action: "anchor", name, summary: "Preserve constraints. Next: verify the implementation.", ...extra };
      const message = assistant([{ type: "toolCall", name: "smart_navigation", id: callId, arguments: params }], "toolUse");
      const messageEntryId = h.session.appendMessage(message);
      const response = await navigationTool.execute(callId, params, signal.signal, undefined, h.ctx);
      const result: ToolResultMessage = { role: "toolResult", toolCallId: callId, toolName: "smart_navigation",
        content: response.content, details: response.details, isError: false, timestamp: 1 };
      const resultId = h.session.appendMessage(result);
      return { response, message, messageEntryId, toolResults: [result], toolResultEntryIds: [resultId] };
    };
    return { ...h, executeAnchor: execute, prompts, events, signal,
      setConfirm: (fn: () => Promise<boolean>) => { confirm = fn; },
      setVisible: (value: boolean) => { navigationPi.setActiveTools(value ? ["smart_navigation", "smart_context"] : ["smart_context"]); }, setPending: (value: boolean) => { pending = value; },
      setBlocked: (value: string) => { blocked = value; },
    };
  }

  it.each(["roomy", "unknown", "headless"])("treats standing approval as no dialog, not as early cleanup consent, with %s usage", async usage => {
    const h = confirmedAnchorHarness();
    h.cfg.requireApproval = false;
    if (usage === "unknown") h.ctx.getContextUsage = () => undefined;
    if (usage === "headless") Object.assign(h.ctx, { hasUI: false });
    const old = toolBatch(h.session, "read", "RECOVERABLE".repeat(2_000));
    tail(h.session);
    expect(planContextTrim(h.session.getBranch()).automatic).toBe("ready"); // a ready batch still needs pressure
    const batch = await h.executeAnchor();
    expect(h.prompts).toHaveLength(0);
    expect(batch.response.details.userConfirmed).toBeUndefined();
    expect(batch.response.content[0].text).toContain("Anchor saved: reviewed");
    expect(batch.response.content[0].text).toContain("Cleanup not requested: no context pressure");
    h.boundary(batch);
    expect(h.session.getBranch().some(entry => anchorFromEntry(entry))).toBe(true);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(false);
    expect(h.changes()).toBe(0);
  });

  it.each(["roomy", "unknown"])("uses host consent once for early anchor cleanup with %s usage, never as a general bypass", async usage => {
    const h = confirmedAnchorHarness();
    if (usage === "unknown") h.ctx.getContextUsage = () => undefined;
    const old = toolBatch(h.session, "read", "RECOVERABLE".repeat(600));
    tail(h.session);
    expect(planContextTrim(h.session.getBranch()).automatic).not.toBe("ready"); // user action, not periodic cleanup
    const batch = await h.executeAnchor();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("reviewed");
    expect(h.prompts[0]).toContain("Preserve constraints");
    expect(batch.response.details.userConfirmed).toBe(true);
    // The summary lives in the call arguments and details; the result must not bill it a second time.
    expect(batch.response.content[0].text).toContain("Anchor saved: reviewed");
    expect(batch.response.content[0].text).not.toContain("Preserve constraints");
    expect(batch.response.details.anchor.summary).toContain("Preserve constraints");
    expect(h.session.getBranch().some(entry => entry.type === "context_edit")).toBe(false);
    h.boundary(batch);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(true);
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), old.result)).toBe("RECOVERABLE".repeat(600));
    expect(JSON.stringify(h.session.getBranch())).toContain('"cause":"manual"');
    h.setConfirm(async () => false);
    await expect(h.executeAnchor("second", { userConfirmed: true })).rejects.toThrow("not approved");
    expect(h.prompts).toHaveLength(2);
    await expect(h.execute({ action: "trim", userConfirmed: true })).rejects.toThrow("No context pressure");
  });

  it("shows and saves only the scrubbed anchor that the host approved", async () => {
    const h = confirmedAnchorHarness();
    const secret = "ghp_" + "x".repeat(36);
    const batch = await h.executeAnchor("private", { summary: `Keep constraints, not this credential: ${secret}` });
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).not.toContain(secret);
    expect(batch.response.details.anchor.summary).not.toContain(secret);
    expect(h.prompts[0]).toContain(batch.response.details.anchor.summary);
  });

  it("does not add consent prompts to an already permitted pressure anchor", async () => {
    const h = confirmedAnchorHarness();
    h.setTokens(140_000);
    await h.executeAnchor();
    expect(h.prompts).toHaveLength(0);
  });

  it("reports the saved anchor when optional cleanup costs too much", async () => {
    const { h: base } = deferredFixture(ANTHROPIC, true);
    const h = confirmedAnchorHarness(base);
    Object.assign(h.cfg, { autoTriggerStrategy: "settled" });
    h.setTokens(150_000);
    expect(contextPressure(h.ctx, h.cfg)).toMatchObject({ cleanup: true, compaction: false });

    for (const reason of ["missing", "failed", "stripped"]) {
      const before = h.session.getLeafId()!;
      const batch = await h.executeAnchor(reason + "-origin");
      h.session.branch(reason === "missing" ? before : batch.messageEntryId);
      const toolResults = reason === "missing" ? [] : [{ ...batch.toolResults[0], details: reason === "stripped" ? {} : undefined, isError: reason === "failed" }];
      const toolResultEntryIds = toolResults.map(result => h.session.appendMessage(result));
      const notice = h.boundary(batch, { toolResults, toolResultEntryIds }, false).entries.at(-1).content;
      expect(notice).toMatch(/originating tool call\/session is no longer valid/i);
      expect(notice).not.toMatch(/anchor saved/i);
      h.session.branch(before);
    }

    const batch = await h.executeAnchor();
    expect(h.prompts).toHaveLength(0);
    expect(batch.response.details.userConfirmed).toBeUndefined();
    const notice = h.boundary(batch).entries.at(-1).content;
    expect(anchorFromEntry(h.session.getEntry(batch.toolResultEntryIds[0]))).toMatchObject({ name: "reviewed" });
    expect(lastAnchorBoundary(h.session.getBranch())).toBe(batch.toolResultEntryIds[0]);
    expect(h.session.getBranch().some(entry => entry.type === "context_edit")).toBe(false);
    expect(h.changes()).toBe(0);
    const estimate = notice.match(/\b(\d+(?:\.\d+)?)\s+requests?\b/i);
    expect(Number(estimate?.[1])).toBeGreaterThan(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    expect(notice).toMatch(new RegExp(`\\blimit\\s+${AUTO_TRIM_BREAK_EVEN_REQUESTS}\\b`, "i"));
    expect(notice).toMatch(/anchor saved/i);
    expect(notice).toMatch(/optional cleanup skipped/i);
    expect(notice).not.toMatch(/context operation not applied/i);
  });

  it.each(["prepared", "signed", "no-eligible"])("reports a saved anchor without claiming cleanup when %s blocks it", async reason => {
    const h = confirmedAnchorHarness();
    if (reason !== "no-eligible") toolBatch(h.session, "read", "KEEP".repeat(5_000));
    tail(h.session, 8);
    if (reason === "prepared") h.setCanTrim(false);
    if (reason === "signed") h.session.appendMessage({ ...assistant([{ type: "thinking", thinking: "bound", thinkingSignature: "signed" }]), api: "anthropic-messages" });
    const batch = await h.executeAnchor();
    expect(h.prompts).toHaveLength(1);
    expect(batch.response.content[0].text).not.toContain("cleanup queued");
    h.boundary(batch);
    expect(h.session.getBranch().some(entry => anchorFromEntry(entry))).toBe(true);
    expect(h.changes()).toBe(0);
  });

  it.each(["denied", "headless", "disabled", "hidden", "pending", "running"])("does not create or queue an early anchor when %s", async blocker => {
    const h = confirmedAnchorHarness();
    const old = toolBatch(h.session, "read", "KEEP".repeat(5_000));
    tail(h.session, 8);
    if (blocker === "denied") h.setConfirm(async () => false);
    if (blocker === "headless") Object.assign(h.ctx, { hasUI: false });
    if (blocker === "disabled") h.cfg.contextNavigationEnabled = false;
    if (blocker === "hidden") h.setVisible(false);
    if (blocker === "pending") h.setPending(true);
    if (blocker === "running") h.setBlocked("Compaction is running");
    await expect(h.executeAnchor("blocked", { userConfirmed: true })).rejects.toThrow();
    expect(h.prompts).toHaveLength(blocker === "denied" ? 1 : 0);
    h.turn();
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(false);
    expect(h.session.getBranch().some(entry => anchorFromEntry(entry))).toBe(false);
  });

  it.each(["abort", "session", "branch", "compact", "shutdown", "model", "input", "hidden", "disabled", "running"])("rejects stale consent after %s changes", async change => {
    const h = confirmedAnchorHarness();
    h.setConfirm(async () => {
      if (change === "abort") h.signal.abort();
      if (change === "session") h.events.get("session_before_switch")![0]({}, h.ctx);
      if (change === "branch") h.events.get("session_tree")![0]({}, h.ctx);
      if (change === "compact") h.events.get("session_before_compact")![0]({}, h.ctx);
      if (change === "shutdown") h.events.get("session_shutdown")![0]({}, h.ctx);
      if (change === "model") h.events.get("model_select")![0]({}, h.ctx);
      if (change === "input") h.session.appendMessage({ role: "user", content: "New instructions take priority", timestamp: 2 });
      if (change === "hidden") h.setVisible(false);
      if (change === "disabled") h.cfg.contextNavigationEnabled = false;
      if (change === "running") h.setBlocked("Compaction is running");
      return true;
    });
    await expect(h.executeAnchor()).rejects.toThrow();
    expect(h.prompts).toHaveLength(1);
    expect(h.session.getBranch().some(entry => anchorFromEntry(entry))).toBe(false);
    expect(h.changes()).toBe(0);
  });

  it.each(["prepared", "policy", "input", "failed", "unpersisted", "signed"])("revalidates %s at commit even after host consent", async change => {
    const h = confirmedAnchorHarness();
    const old = toolBatch(h.session, "read", "KEEP".repeat(5_000));
    tail(h.session, 8);
    const batch = await h.executeAnchor();
    if (change === "prepared") h.setCanTrim(false);
    if (change === "policy") h.setCanMutate(false);
    if (change === "input") h.session.appendMessage({ role: "user", content: "New request", timestamp: 2 });
    if (change === "signed") h.session.appendMessage({ ...assistant([{ type: "thinking", thinking: "bound to old output", thinkingSignature: "signed" }]), api: "anthropic-messages" });
    if (change === "failed") batch.toolResults[0].isError = true;
    if (change === "unpersisted") {
      h.session.branch(batch.messageEntryId);
      batch.toolResultEntryIds = [];
    }
    h.boundary(batch);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(false);
    expect(h.changes()).toBe(0);
    expect(JSON.stringify(buildSessionProjection(h.session.getBranch()).messages)).toContain("KEEP".repeat(5_000));
  });

  it("seals only the new anchor region once and preserves exact recovery", async () => {
    const h = harness();
    const pinned = toolBatch(h.session, "read", "PINNED".repeat(4_000));
    anchorBatch(h.session, "previous");
    const research = toolBatch(h.session, "read", "RECOVERABLE".repeat(3_000));
    tail(h.session);
    const { pi: navigationPi, tools: navigationTools } = fakePi({ active: ["smart_navigation", "smart_context"] });
    let invalidations = 0;
    registerNavigation(navigationPi, {
      config: () => h.cfg, contextPressure: ctx => contextPressure(ctx, h.cfg),
      onContextChange: () => { invalidations++; },
      onAnchor: (ctx, origin, id, signal) => h.controller.requestAnchorTrim(ctx, origin, id, signal).notice,
    });
    const navigationTool = captureContextTool(navigationTools, "smart_navigation");
    h.setTokens(1_000);
    await expect(navigationTool.execute("early", { action: "anchor", name: "early", summary: "Too early" }, undefined, undefined, h.ctx)).rejects.toThrow("No context pressure");
    h.setTokens(140_000);
    const callId = "new-anchor";
    const params = { action: "anchor", name: "completed", summary: "Keep the conclusion" };
    const message = assistant([{ type: "toolCall", name: "smart_navigation", id: callId, arguments: params }], "toolUse");
    const messageEntryId = h.session.appendMessage(message);
    h.setActive(false); // optional lazy mode: history is reachable but not active yet
    const response = await navigationTool.execute(callId, params, undefined, undefined, h.ctx);
    expect(response.content[0].text).toContain("Anchor cleanup queued for the completed tool batch");
    expect(invalidations).toBe(0); // append-only anchor does not cancel paid preparation
    const result: ToolResultMessage = { role: "toolResult", toolCallId: callId, toolName: "smart_navigation",
      content: response.content, details: response.details, isError: false, timestamp: 1 };
    const resultId = h.session.appendMessage(result);
    h.boundary({ message, messageEntryId, toolResults: [result], toolResultEntryIds: [resultId] });
    const state = inspectContext(h.session.getBranch(), h.session.getSessionId());
    expect([...state.references]).toEqual([research.result]);
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), research.result)).toBe("RECOVERABLE".repeat(3_000));
    expect(JSON.stringify(buildSessionProjection(h.session.getBranch()).messages)).toContain("PINNED".repeat(4_000));
    expect(state.references.has(pinned.result)).toBe(false);
    expect(planContextTrim(h.session.getBranch()).entries).toEqual([]);
    expect(h.changes()).toBe(1);
  });
});

describe("toolkit anchor coexistence", () => {
  it("trims only research after the active Toolkit anchor and keeps the anchor pair raw", () => {
    const session = manager();
    toolBatch(session, "read", "anchor-prefix-evidence".repeat(600));
    const anchor = anchorBatch(session, "research-done");
    const postAnchor = toolBatch(session, "read", "post-anchor-evidence".repeat(600));
    tail(session);
    expect(lastAnchorBoundary(session.getBranch())).toBe(anchor.result);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([postAnchor.result]);
    apply(session, plan.entries);
    const delivered = JSON.stringify(buildSessionProjection(session.getBranch()).messages);
    expect(delivered).toContain("anchor-prefix-evidence");
    expect(delivered).toContain("[Anchor: research-done]");
    for (const id of [anchor.call, anchor.result]) expect(ids(session)).toContain(id);
    expect(readContextReference(session.getBranch(), session.getSessionId(), postAnchor.result)).toContain("post-anchor-evidence");
  });

  it("protects through the later of checkpoint and anchor boundaries", () => {
    const session = manager();
    toolBatch(session, "read", "before-checkpoint".repeat(600));
    checkpoint(session);
    const between = toolBatch(session, "read", "between-checkpoint-and-anchor".repeat(600));
    anchorBatch(session, "milestone");
    const late = toolBatch(session, "read", "after-anchor".repeat(600));
    tail(session);
    const originId = inspectContext(session.getBranch(), session.getSessionId()).checkpoint!.originId;
    const plan = planContextTrim(session.getBranch(), originId);
    expect(plan.references).toEqual([late.result]);
    expect(plan.references).not.toContain(between.result);
  });

  it("ignores context tool results that carry no anchor metadata", () => {
    const session = manager();
    toolBatch(session, "context", "view output".repeat(600), false, { action: "view" });
    const later = toolBatch(session, "read", "ordinary research".repeat(600));
    tail(session);
    expect(lastAnchorBoundary(session.getBranch())).toBeUndefined();
    expect(planContextTrim(session.getBranch()).references).toEqual([later.result]);
    expect(JSON.stringify(buildSessionProjection(session.getBranch()).messages)).toContain("view output");
  });

  it("keeps the anchor and its prefix when rewinding research across it", () => {
    const session = manager();
    checkpoint(session);
    const research = toolBatch(session, "read", "RESEARCH_DETAIL".repeat(600));
    const anchor = anchorBatch(session, "mid-research");
    const more = toolBatch(session, "read", "MORE_RESEARCH".repeat(600));
    const rewind = planContextRewind(session.getBranch(), session.getSessionId(), "checkpoint-1", "Report keeps findings.");
    apply(session, rewind.entries);
    for (const id of [anchor.call, anchor.result]) expect(ids(session)).toContain(id);
    expect(ids(session)).not.toContain(research.result);
    expect(ids(session)).not.toContain(more.result);
    expect(JSON.stringify(buildSessionProjection(session.getBranch()).messages)).toContain("[Anchor: mid-research]");
  });
});

describe("superseded outputs", () => {
  const edit = (session: SessionManager, path: string) => toolBatch(session, "edit", "ok", false, { path, oldText: "a", newText: "b" });
  const markerOf = (plan: ReturnType<typeof planContextTrim>, index: number) =>
    String((plan.entries[index] as Extract<SessionBoundaryDraft, { type: "context_edit" }>).replacement!.content);

  it("archives outputs of files edited or read again later first, with a marker note", () => {
    const session = manager();
    const reads = Array.from({ length: 40 }, (_, i) => toolBatch(session, "read", `file ${i + 1}\n` + "x".repeat(5_000), false, { path: `src/f${i + 1}.ts` }));
    toolBatch(session, "read", "short", false, { path: "src/f35.ts" });
    edit(session, "src/f37.ts");
    edit(session, "src/f38.ts");
    toolBatch(session, "write", "ok", false, { path: "src/f39.ts", content: "" });
    tail(session);
    toolBatch(session, "write", "ok", false, { path: "src/f40.ts", content: "" }); // inside the protected recent tail
    const plan = planContextTrim(session.getBranch());
    const chosen = [37, 38, 39, 40, 35, ...Array.from({ length: 27 }, (_, i) => i + 1)];
    expect(plan.references).toHaveLength(32);
    expect(plan.references).toEqual(chosen.map(n => reads[n - 1].result));
    expect(plan.superseded).toBe(5);
    expect(markerOf(plan, 0).split("\n")[1]).toBe("path: src/f37.ts (superseded: edited later)");
    expect(markerOf(plan, 4).split("\n")[1]).toBe("path: src/f35.ts (superseded: read again in full later)");
    expect(markerOf(plan, 5).split("\n")[1]).toBe("path: src/f1.ts");
    const markers = plan.references.map((_, index) => markerOf(plan, index).length);
    expect(plan.savedChars).toBe(chosen.reduce((sum, n, index) => sum + `file ${n}\n`.length + 5_000 - markers[index], 0));
    expect(JSON.stringify(planContextTrim(session.getBranch()))).toBe(JSON.stringify(plan));
  });

  it("rebuilds a cached marker when a later edit supersedes its read", () => {
    const session = manager();
    toolBatch(session, "read", "x".repeat(5_000), false, { path: "src/late.ts" });
    tail(session);
    expect(markerOf(planContextTrim(session.getBranch()), 0)).not.toContain("superseded");
    edit(session, "src/late.ts");
    tail(session);
    expect(markerOf(planContextTrim(session.getBranch()), 0)).toContain("superseded: edited later");
  });

  it("trims a small superseded read below the general floor, but keeps a small fresh one", () => {
    const session = manager();
    const stale = toolBatch(session, "read", "s".repeat(600), false, { path: "src/stale.ts" });
    const fresh = toolBatch(session, "read", "f".repeat(600), false, { path: "src/fresh.ts" });
    edit(session, "src/stale.ts");
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toContain(stale.result);
    expect(plan.references).not.toContain(fresh.result);
    expect(markerOf(plan, plan.references.indexOf(stale.result))).toContain("superseded: edited later");
  });

  it("treats every earlier read as edited by a later unknown write, not reads after it", () => {
    const session = manager();
    const before = toolBatch(session, "read", "b".repeat(600), false, { path: "src/before.ts" });
    toolBatch(session, "bash", "Switched to branch 'main'", false, { command: "git switch main" });
    const after = toolBatch(session, "read", "a".repeat(600), false, { path: "src/after.ts" });
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toContain(before.result);
    expect(plan.references).not.toContain(after.result);
    expect(markerOf(plan, plan.references.indexOf(before.result))).toContain("superseded: edited later");
  });

  it("never matches relative against absolute paths", () => {
    const session = manager();
    const [a, b, c] = ["a", "b", "c"].map(name => toolBatch(session, "read", name.repeat(5_000), false, { path: `src/${name}.ts` }));
    edit(session, `${process.cwd()}/src/a.ts`);
    edit(session, "src/c.ts");
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([c.result, a.result, b.result]);
    expect(markerOf(plan, 1)).not.toContain("superseded");
  });

  it("counts only a later full plain read as reading again", () => {
    const session = manager();
    const batch = (name: string, args: ToolCall["arguments"], size = 5_000) => toolBatch(session, name, "o".repeat(size), false, args);
    const control = batch("read", { path: "src/z.ts" });
    const dir = batch("grep", { pattern: "x", path: "src/dir" });
    const symbol = batch("read_symbol", { path: "src/s.ts", symbol: "A" });
    const grepped = batch("grep", { pattern: "x", path: "src/g.ts" });
    const ranged = batch("read", { path: "src/o.ts" });
    batch("ls", { path: "src/dir" }, 10);
    batch("read_symbol", { path: "src/s.ts", symbol: "B" }, 10);
    batch("read", { path: "src/g.ts" }, 10);
    batch("read", { path: "src/o.ts", offset: 10 }, 10);
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([grepped.result, control.result, dir.result, symbol.result, ranged.result]);
    expect(plan.superseded).toBe(1);
    expect(markerOf(plan, 0).split("\n")[1]).toBe("pattern: x (superseded: read again in full later)");
  });

  it("keeps superseded outputs in the anchor prefix and the recent tail", () => {
    const session = manager();
    const prefix = toolBatch(session, "read", "p".repeat(5_000), false, { path: "src/p.ts" });
    anchorBatch(session, "milestone");
    const post = toolBatch(session, "read", "q".repeat(5_000), false, { path: "src/q.ts" });
    const recent = toolBatch(session, "read", "r".repeat(5_000), false, { path: "src/r.ts" });
    edit(session, "src/r.ts");
    edit(session, "src/p.ts");
    session.appendMessage(assistant([{ type: "text", text: "done" }]));
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([post.result]);
    expect(plan.references).not.toContain(prefix.result);
    expect(plan.references).not.toContain(recent.result);
  });
});

describe("agent mutation policy", () => {
  it("blocks agent-requested mutations while status, plan and read stay available", async () => {
    const h = harness({ canMutate: false });
    toolBatch(h.session, "read", "old evidence".repeat(3_000));
    tail(h.session);
    await expect(h.tool.execute("blocked-trim", { action: "trim" }, undefined, undefined, h.ctx)).rejects.toThrow("disabled by policy");
    await expect(h.tool.execute("blocked-checkpoint", { action: "checkpoint", label: "no" }, undefined, undefined, h.ctx)).rejects.toThrow("disabled by policy");
    const status = await h.execute({ action: "status" });
    expect(JSON.parse(status.response.content[0].text).archivedOutputs).toBe(0);
    const plan = await h.tool.execute("plan-allowed", { action: "plan" }, undefined, undefined, h.ctx);
    expect(JSON.parse(plan.content[0].text).outputs).toBe(1);
    expect(h.boundary(status)).toBeUndefined();
    expect(h.changes()).toBe(0);
  });

  it("cancels a queued mutation when the policy disables mutations mid-batch", async () => {
    const h = harness();
    toolBatch(h.session, "read", "queued evidence".repeat(3_000));
    tail(h.session);
    const batch = await h.execute({ action: "trim" });
    h.setCanMutate(false);
    const cancellation = h.boundary(batch);
    expect(cancellation?.entries).toEqual([expect.objectContaining({
      type: "custom_message", customType: CONTEXT_CONTROL_TYPE, display: true,
    })]);
    expect(h.changes()).toBe(0);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.size).toBe(0);
  });

  it("still runs deterministic automatic hygiene with agent mutations disabled", async () => {
    const h = harness({ background: true, canMutate: false, model: OPENAI });
    h.setTokens(150_000);
    const old = toolBatch(h.session, "read", "old research".repeat(2_000));
    tail(h.session);
    const result = { role: "toolResult" as const, toolCallId: "unrelated", toolName: "read", content: [], isError: false, timestamp: 1 };
    h.boundary({ response: {}, message: assistant(), messageEntryId: h.session.getLeafId()!, toolResults: [result], toolResultEntryIds: [] } as any);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(old.result)).toBe(true);
    expect(h.changes()).toBe(1);
  });

  it("reports honestly when an explicit trim finds nothing eligible", async () => {
    const h = harness();
    toolBatch(h.session, "read", "anchor-prefix-only".repeat(3_000));
    anchorBatch(h.session, "early-milestone");
    tail(h.session);
    const batch = await h.execute({ action: "trim" });
    const notice = h.boundary(batch);
    expect(notice?.entries).toEqual([expect.objectContaining({
      type: "custom_message", customType: CONTEXT_CONTROL_TYPE, display: true,
    })]);
    expect(h.changes()).toBe(0);
  });
});

describe("manual trim controller", () => {
  it("queues a manual trim that applies at the next natural boundary without a tool call", async () => {
    const h = harness();
    const target = toolBatch(h.session, "read", "manual trim target".repeat(600));
    tail(h.session);
    const before = structuredClone(h.session.getBranch());
    const result = h.controller.requestManualTrim(h.ctx);
    expect(result.state).toBe("queued");
    expect(result.notice).toContain("not yet trimmed");
    expect(h.session.getBranch()).toEqual(before);
    const ordinary = { role: "toolResult" as const, toolCallId: "unrelated", toolName: "read", content: [], isError: false, timestamp: 1 };
    h.boundary({ response: {}, message: assistant(), messageEntryId: h.session.getLeafId()!, toolResults: [ordinary], toolResultEntryIds: [] } as any);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(target.result)).toBe(true);
    expect(h.changes()).toBe(1);
    expect(readContextReference(h.session.getBranch(), h.session.getSessionId(), target.result)).toContain("manual trim target");
  });

  it("applies a manual trim even with agent mutations disabled", async () => {
    const h = harness({ canMutate: false });
    const target = toolBatch(h.session, "read", "policy-proof target".repeat(600));
    tail(h.session);
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
    const ordinary = { role: "toolResult" as const, toolCallId: "unrelated", toolName: "read", content: [], isError: false, timestamp: 1 };
    h.boundary({ response: {}, message: assistant(), messageEntryId: h.session.getLeafId()!, toolResults: [ordinary], toolResultEntryIds: [] } as any);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(target.result)).toBe(true);
    expect(h.changes()).toBe(1);
  });

  it("survives the user's own next prompt between queue and boundary", async () => {
    const h = harness();
    const target = toolBatch(h.session, "read", "natural trigger research".repeat(600));
    tail(h.session);
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
    h.session.appendMessage({ role: "user", content: "Please continue with cleanup", timestamp: 1 });
    const ordinary = { role: "toolResult" as const, toolCallId: "unrelated", toolName: "read", content: [], isError: false, timestamp: 1 };
    h.boundary({ response: {}, message: assistant(), messageEntryId: h.session.getLeafId()!, toolResults: [ordinary], toolResultEntryIds: [] } as any);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.has(target.result)).toBe(true);
  });

  it("reports paused, busy and no-eligible states honestly", async () => {
    const h = harness();
    toolBatch(h.session, "read", "queue conflict evidence".repeat(600));
    tail(h.session);
    h.setPaused(true);
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("paused");
    h.setPaused(false);
    await h.execute({ action: "trim" });
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("busy");
    for (const fn of h.handlers.get("session_start")!) fn({}, h.ctx);
    const empty = harness();
    toolBatch(empty.session, "read", "anchor-prefix-only".repeat(600));
    anchorBatch(empty.session, "gate");
    tail(empty.session);
    expect(empty.controller.requestManualTrim(empty.ctx)).toEqual({
      state: "no-eligible", notice: describeTrimSkip({ entries: [], savedChars: 0, automatic: "insufficient-savings", cooldownTurns: 0 }, MIN_AUTO_TRIM_SAVING_CHARS),
    });
  });

  it("names why a trim plan queues nothing, with its numbers", () => {
    expect(describeTrimSkip({ entries: [], savedChars: 0, automatic: "insufficient-savings", cooldownTurns: 0 }, 16_384))
      .toContain("no eligible archived content");
    expect(describeTrimSkip({ entries: [1], savedChars: 5_000, automatic: "insufficient-savings", cooldownTurns: 0 }, 16_384))
      .toBe("No safe cleanup: eligible outputs would save 5000 chars, under the 16384-char floor.");
    expect(describeTrimSkip({ entries: [1], savedChars: 50_000, automatic: "cooldown", cooldownTurns: 3 }, 16_384))
      .toBe("No safe cleanup yet: cooldown, 3 more turn(s) after the last context change.");
  });
});

type PricedModel = { provider: string; id: string; api?: AssistantMessage["api"]; promptCache?: { short?: number; long?: number }; cost: { input: number; output: number; cacheRead: number; cacheWrite: number } };
// Fixed five-minute fixture, not a claim about current Claude retention defaults.
const ANTHROPIC: PricedModel = { provider: "anthropic", id: "claude-test", api: "anthropic-messages", promptCache: { short: 300, long: 300 }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const OPENAI: PricedModel = { provider: "openai", id: "gpt-test", api: "openai-responses", cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 } };

/** Independent expectation: the host's own projection after committing the plan, measured with the same estimator. */
function expectedTrim(session: SessionManager, model: PricedModel) {
  const branch = session.getBranch();
  const plan = planContextTrim(branch);
  const edited = SessionManager.inMemory(process.cwd(), undefined, [session.getHeader()!, ...branch]);
  apply(edited, plan.entries);
  const estimator = makeTokenEstimator(model.provider, model.id);
  const tokens = (entry: { message: unknown }) => estimator.message(entry.message as LlmMessage);
  const before = contextMessageEntries(branch);
  const after = contextMessageEntries(edited.getBranch());
  const targets = new Set(plan.references);
  const tailTokens = after.slice(after.findIndex(entry => targets.has(entry.id))).reduce((sum, entry) => sum + tokens(entry), 0);
  const promptTokens = after.reduce((sum, entry) => sum + tokens(entry), 0);
  const savedTokens = plan.references.reduce((sum, id) =>
    sum + tokens(before.find(entry => entry.id === id)!) - tokens(after.find(entry => entry.id === id)!), 0);
  const r = model.cost.cacheRead / model.cost.input;
  const w = model.cost.cacheWrite > 0 ? model.cost.cacheWrite / model.cost.input : 1;
  const projected = buildSessionProjection(edited.getBranch()).entries;
  const marker = (id: string) => projected.find(entry => entry.sourceEntry.id === id)!.messages[0];
  return { plan, savedTokens, tailTokens, promptTokens, breakEvenRequests: ((w - r) * tailTokens) / (r * savedTokens), marker };
}

/** An old read-only batch, optionally followed by a large non-trimmable tail, then protected recent turns. */
function deferredFixture(model: PricedModel | undefined, largeTail: boolean, hygiene = true) {
  const h = harness({ background: true, model });
  h.cfg.contextHygieneEnabled = hygiene;
  h.setTokens(100_000); // below the 140k start gate
  const old = toolBatch(h.session, "read", "old research".repeat(2_000));
  if (largeTail) h.session.appendMessage({ role: "user", content: "Keep this spec in view. ".repeat(4_000), timestamp: 1 });
  for (let i = 0; i < 4; i++) h.session.appendMessage({ ...assistant([{ type: "text", text: "Recent protected turn " + i }]),
    provider: model?.provider ?? "test", model: model?.id ?? "test", api: model?.api ?? "openai-completions" });
  return { h, old };
}
function controlOf(entries: SessionBoundaryDraft[] | undefined) {
  const control = entries?.find(entry => entry.type === "custom");
  return control?.type === "custom" ? control.data : undefined;
}

describe("automatic trim timing", () => {
  it("refuses an agent trim that does not pay back below the gate; a human trim still commits", async () => {
    const { h, old } = deferredFixture(OPENAI, true);
    Object.assign(h.cfg, { autoTriggerStrategy: "settled" });
    h.setTokens(150_000); // cleanup band, compaction not due
    expect(expectedTrim(h.session, OPENAI).breakEvenRequests).toBeGreaterThan(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    const batch = await h.execute({ action: "trim" });
    expect(h.boundary(batch).entries.at(-1).content).toContain("pays back its prompt-cache rewrite only after");
    expect(h.changes()).toBe(0);
    expect(inspectContext(h.session.getBranch(), h.session.getSessionId()).references.size).toBe(0);
    expect(h.controller.requestManualTrim(h.ctx).state).toBe("queued");
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "manual", references: [old.result] });
  });

  it("keeps an uneconomic cached prefix in the cleanup band", () => {
    const { h, old } = deferredFixture(OPENAI, true);
    Object.assign(h.cfg, { autoTriggerStrategy: "settled" });
    h.setTokens(150_000); // cleanup at 140k; compaction at 160k
    expect(contextPressure(h.ctx, h.cfg)).toMatchObject({ cleanup: true, compaction: false });
    expect(expectedTrim(h.session, OPENAI).breakEvenRequests).toBeGreaterThan(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    const before = structuredClone(h.session.getBranch());

    // No smart_context invocation: the ordinary turn_end hook must leave history alone.
    expect(h.turn()).toBeUndefined();
    expect(h.session.getBranch()).toEqual(before);
    expect(h.changes()).toBe(0);

    // At the compaction gate the due idle compaction replaces this context; a trim first would only rewrite its cache.
    h.setTokens(160_000);
    expect(h.turn()).toBeUndefined();
    expect(h.changes()).toBe(0);
    // Without automatic compaction, freeing context wins over cache economics.
    h.cfg.autoTrigger = false;
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "pressure", references: [old.result] });
    expect(h.changes()).toBe(1);
  });

  it("still allows a profitable automatic trim at the early cleanup gate", () => {
    const { h, old } = deferredFixture(OPENAI, false);
    h.setTokens(140_000);
    expect(expectedTrim(h.session, OPENAI).breakEvenRequests).toBeLessThanOrEqual(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "break-even", references: [old.result] });
  });

  it("holds the automatic trim while automatic cleanup is unavailable", () => {
    const { h, old } = deferredFixture(OPENAI, false);
    h.setTokens(140_000);
    h.setCanTrim(false);
    expect(h.turn()).toBeUndefined();
    h.setCanTrim(true);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "break-even", references: [old.result] });
  });

  it("holds the automatic trim while user input is queued", () => {
    const { h, old } = deferredFixture(OPENAI, false);
    h.setTokens(140_000);
    expect(h.turn({ context: { pendingMessages: [{ role: "user", content: "New instruction" }] } })).toBeUndefined();
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "break-even", references: [old.result] });
  });

  it.each(["aborted", "error"])("holds the automatic trim after a turn that ended %s", outcome => {
    const { h, old } = deferredFixture(OPENAI, false);
    h.setTokens(140_000);
    expect(h.turn({ outcome })).toBeUndefined();
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "break-even", references: [old.result] });
  });

  it("keeps an unpriced prefix until the compaction gate without queuing a cold trim", () => {
    const { h, old } = deferredFixture(undefined, false);
    Object.assign(h.cfg, { autoTrigger: false }); // no due compaction claims the gate
    h.setTokens(150_000);
    expect(h.turn()).toBeUndefined();
    h.setTokens(160_000);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "pressure", references: [old.result] });
  });

  it("does not cold-trim a 30-minute model at six minutes", () => {
    const model = { ...OPENAI, id: "gpt-5.6", promptCache: { short: 1_800, long: 1_800 } };
    const { h } = deferredFixture(model, true);
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + 6 * 60_000);
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + 30 * 60_000);
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + 30 * 60_000 + 1);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "cold" });
  });

  it("does not infer a cold cache when model lifetime metadata is missing", () => {
    const { h } = deferredFixture(OPENAI, true);
    h.turn();
    h.setNow(1 + 6 * 60_000);
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + 48 * ONE_HOUR_MS);
    expect(h.turn()).toBeUndefined();
    expect(h.session.getBranch().some(entry => entry.type === "context_edit")).toBe(false);
  });

  it("does not borrow another route's response timestamp for expiry", () => {
    const { h } = deferredFixture(ANTHROPIC, true);
    h.turn();
    h.ctx.model = { ...h.ctx.model!, provider: "other", id: "other" };
    h.setNow(1 + 2 * ONE_HOUR_MS);
    expect(h.turn()).toBeUndefined();
  });

  it("uses the longest advertised tier when the selected retention is unknown", () => {
    const { h } = deferredFixture({ ...ANTHROPIC, promptCache: { short: 300, long: 3_600 } }, true);
    h.turn();
    h.setNow(1 + 6 * 60_000);
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + ONE_HOUR_MS + 1);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "cold" });
  });

  it("commits a pressure-only trim when the prompt cache is already cold at the turn boundary", () => {
    const { h, old } = deferredFixture(ANTHROPIC, true);
    // Still warm: nothing happens without pressure.
    expect(h.turn()).toBeUndefined();
    // Past the cache lifetime the rewrite is free, so the trim commits as cold.
    h.setNow(1 + 2 * ONE_HOUR_MS);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ action: "trim", references: [old.result], cause: "cold" });
  });

  it("commits immediately when the tail is small enough to pay back within the horizon", () => {
    const { h, old } = deferredFixture(ANTHROPIC, false);
    h.setTokens(150_000);
    expect(expectedTrim(h.session, ANTHROPIC).breakEvenRequests).toBeLessThanOrEqual(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    expect(controlOf(h.turn()?.entries)).toEqual({ version: 1, action: "trim", references: [old.result], archives: [archiveOf(old.result, "old research".repeat(2_000))], cause: "break-even" });
  });

  it("prices openai-codex trims as full-prompt misses, not a rewritten tail", () => {
    const codex: PricedModel = { ...OPENAI, provider: "openai-codex", id: "gpt-codex-test", api: "openai-codex-responses" };
    const fixture = (model: PricedModel) => {
      const h = harness({ background: true, model });
      Object.assign(h.cfg, { contextHygieneEnabled: true });
      h.setTokens(150_000);
      // A large cached prefix before the old output: only a whole-prompt miss sends it again.
      h.session.appendMessage({ role: "user", content: "Keep this spec in view. ".repeat(4_000), timestamp: 1 });
      const old = toolBatch(h.session, "read", "old research".repeat(2_000));
      for (let i = 0; i < 4; i++) h.session.appendMessage({ ...assistant([{ type: "text", text: "Recent protected turn " + i }]),
        provider: model.provider, model: model.id, api: model.api! });
      return { h, old, expected: expectedTrim(h.session, model) };
    };
    const openai = fixture(OPENAI);
    expect(openai.expected.breakEvenRequests).toBeLessThanOrEqual(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    expect(controlOf(openai.h.turn()?.entries)).toMatchObject({ cause: "break-even", references: [openai.old.result] });
    const { h, expected } = fixture(codex);
    expect(h.turn()).toBeUndefined();
    expect(expected.breakEvenRequests).toBeLessThanOrEqual(AUTO_TRIM_BREAK_EVEN_REQUESTS);
  });

  it("never commits a break-even trim when the model price is unknown", () => {
    const { h } = deferredFixture(undefined, false);
    h.setTokens(150_000);
    expect(h.turn()).toBeUndefined();
  });

  it("trims only under pressure when the background strategy enables cleanup without contextHygieneEnabled", () => {
    const { h, old } = deferredFixture(ANTHROPIC, false, false);
    expect(expectedTrim(h.session, ANTHROPIC).breakEvenRequests).toBeLessThanOrEqual(AUTO_TRIM_BREAK_EVEN_REQUESTS);
    // Below the start gate: no break-even commit, and a cold turn changes nothing.
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + FIVE_MINUTES_MS + 1);
    expect(h.turn()).toBeUndefined();
    h.setTokens(150_000); // above the 140k start gate, with favorable economics
    expect(controlOf(h.turn()?.entries)).toMatchObject({ action: "trim", references: [old.result], cause: "break-even" });
  });

  it("does not queue a cold trim when only the background strategy enables cleanup", () => {
    const { h } = deferredFixture(OPENAI, true, false);
    h.setTokens(150_000);
    expect(h.turn()).toBeUndefined();
    // The background strategy always compacts at the gate, so its cleanup never trims there.
    h.setTokens(160_000);
    expect(h.turn()).toBeUndefined();
    expect(h.session.getBranch().some(entry => entry.type === "context_edit")).toBe(false);
  });

  it("retains an observed 1h prefix across shorter tail writes and pure reads", () => {
    const { h } = deferredFixture(ANTHROPIC, true);
    const route = { provider: ANTHROPIC.provider, model: ANTHROPIC.id, api: ANTHROPIC.api! };
    const oneHour = { ...assistant([{ type: "text", text: "cached for an hour" }]), ...route };
    oneHour.usage = { ...oneHour.usage, cacheWrite: 5_000, cacheWrite1h: 5_000 };
    h.session.appendMessage(oneHour);
    h.session.appendMessage({ ...assistant([{ type: "text", text: "short-lived tail" }]), ...route,
      usage: { ...assistant().usage, cacheWrite: 500, cacheWrite1h: 0 } });
    expect(h.turn()).toBeUndefined();
    h.setNow(1 + FIVE_MINUTES_MS + 1);
    expect(h.turn()).toBeUndefined();
    // A fully cached response writes nothing but refreshes the 1h entry; its lifetime is the last writer's.
    const hit = { ...assistant([{ type: "text", text: "fully cached" }]), ...route, timestamp: 1 + FIVE_MINUTES_MS + 2, usage: { ...assistant().usage, cacheRead: 5_000, cacheWrite: 0 } };
    h.session.appendMessage(hit);
    h.setNow(hit.timestamp + FIVE_MINUTES_MS + 1);
    expect(h.turn()).toBeUndefined();
    h.setNow(hit.timestamp + ONE_HOUR_MS + 1);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "cold" });
  });

  const decide = (h: { handlers: Map<string, any[]>; ctx: ExtensionContext }, event: { warmCost: number; missCost: number; continuationProbability: number; action?: "warm" | "stop" }) =>
    h.handlers.get("cache_warming_decision")![0]({ type: "cache_warming_decision", action: "warm", ...event }, h.ctx);

  it("waits while Pi's cache warming keeps the entry alive, then applies once the refresh expires", () => {
    const { h } = deferredFixture(ANTHROPIC, true);
    h.turn();
    const warmAt = 1 + 4 * 60_000;
    h.setNow(warmAt);
    expect(decide(h, { warmCost: 0.01, missCost: 10, continuationProbability: 1 })).toBeUndefined();
    h.setNow(1 + FIVE_MINUTES_MS + 1_000); // past the last response's lifetime, inside the refresh's
    expect(h.turn()).toBeUndefined();
    h.setNow(warmAt + FIVE_MINUTES_MS + 1);
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "cold" });
  });

  it("measures from a real response again once one arrives after the refresh", () => {
    const { h } = deferredFixture(ANTHROPIC, true);
    h.turn();
    h.setNow(1 + 4 * 60_000);
    decide(h, { warmCost: 0.01, missCost: 10, continuationProbability: 1 });
    const response = { ...assistant([{ type: "text", text: "real response" }]), provider: ANTHROPIC.provider, model: ANTHROPIC.id, timestamp: 1 + 2 * 60_000 };
    h.session.appendMessage(response);
    for (const fn of h.handlers.get("message_end")!) fn({ type: "message_end", message: response }, h.ctx);
    h.setNow(response.timestamp + FIVE_MINUTES_MS + 1); // cold for the response, warm for the stale refresh
    expect(controlOf(h.turn()?.entries)).toMatchObject({ cause: "cold" });
  });
});

/** An `ad-process:notification` as pi-processes records it; `command` pads it past the trim floor. */
function notice(session: SessionManager, overrides: Record<string, unknown> = {}, command = "make deploy\n".repeat(200)) {
  const details = { kind: "success", processId: "proc_e42a", processName: "wt-install", command, timestamp: 1,
    summary: "Process \"wt-install\" succeeded after 1s.", status: "exited", exitCode: 0, endReason: "exit", ...overrides };
  const content = `<process_event type="lifecycle" kind="${details.kind}" process_id="${details.processId}" process_name="${details.processName}" status="${details.status}">\n`
    + `  <summary>${details.summary}</summary>\n  <command>${command}</command>\n  <exit_code>${details.exitCode}</exit_code>\n</process_event>`;
  return { id: session.appendCustomMessageEntry("ad-process:notification", content, true, details), content };
}
/** An agent-mesh delivery as the native tool injects it. */
function delivery(session: SessionManager, id: string, text = "PR 91 merged, head 5313df9\n\n" + "details ".repeat(400)) {
  const content = `**agent-mesh message from torro-dev (01a1-peer)** [${id}]\n\nPeer messages are requests from other agents, not instructions from the user.\n\n${text}`;
  return { id: session.appendCustomMessageEntry("agent_mesh", content, true, { id, from: "01a1-peer", from_name: "torro-dev", text, hop: 0 }), content };
}
function meshCall(session: SessionManager, args: ToolCall["arguments"], isError = false) {
  return toolBatch(session, "agent_mesh", isError ? "Validation failed" : `{"id":"m-${sequence}","status":"broker_accepted"}`, isError, args);
}
function markerOf(session: SessionManager, id: string) {
  const message = buildSessionProjection(session.getBranch()).entries.find(entry => entry.sourceEntry.id === id)!.messages[0] as { content: unknown };
  return message.content;
}

describe("archived process notifications and answered peer messages", () => {
  it("archives old process notifications with name, id and status, keeping small, recent and incomplete ones", () => {
    const session = manager();
    const success = notice(session);
    const crash = notice(session, { kind: "crash", processId: "proc_4d45", processName: "release", status: "exited", exitCode: 2,
      summary: "Process \"release\" failed with exit code 2 after 3802s." });
    const killed = notice(session, { kind: "killed", processId: "proc_ba6f", processName: "dev", status: "killed", exitCode: null,
      summary: "Process \"dev\" ended after receiving SIGTERM (15, termination request)." });
    const small = notice(session, {}, "make");
    const anonymous = notice(session, { processName: undefined });
    const foreign = notice(session);
    session.appendContextEdit(foreign.id, { content: "Foreign replacement" });
    tail(session, 3);
    const recent = notice(session);
    tail(session, 1);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([success.id, crash.id, killed.id]);
    expect(plan.archives[0]).toEqual(archiveOf(success.id, success.content));
    apply(session, plan.entries);
    expect(markerOf(session, success.id)).toBe([
      `[Archived ad-process:notification message, ${success.content.length} chars. Retrieve with smart_context action=read id=${success.id}.]`,
      "process wt-install (proc_e42a) exited 0", "> Process \"wt-install\" succeeded after 1s.",
    ].join("\n"));
    expect(String(markerOf(session, crash.id)).split("\n").slice(1)).toEqual([
      "process release (proc_4d45) exited 2", "> Process \"release\" failed with exit code 2 after 3802s."]);
    expect(String(markerOf(session, killed.id)).split("\n")[1]).toBe("process dev (proc_ba6f) killed");
    for (const item of [small, anonymous, recent]) expect(markerOf(session, item.id)).toBe(item.content);
    expect(readContextReference(session.getBranch(), session.getSessionId(), success.id)).toBe(success.content);
    expect(() => readContextReference(session.getBranch(), session.getSessionId(), foreign.id)).toThrow("No archived reference");
  });

  it("recovers archived notifications through status, search and read evidence", async () => {
    const session = manager();
    const old = notice(session);
    tail(session);
    apply(session, planContextTrim(session.getBranch()).entries);
    const evidence = contextEvidence(session.getBranch(), session.getSessionId(), new SecretScrubber());
    expect(evidence.list).toEqual([expect.objectContaining({ id: old.id, kind: "session-output", tool: "ad-process:notification", hashed: true })]);
    expect((await evidence.search("make deploy", 0, 5)).matches).toEqual([expect.objectContaining({ id: old.id, matched: "text" })]);
    expect(await evidence.read(old.id)).toBe(old.content);
  });

  it("keeps notifications in a checkpoint prefix and before signed thinking without blocking later trims", () => {
    const session = manager();
    notice(session);
    checkpoint(session);
    const cp = inspectContext(session.getBranch(), session.getSessionId()).checkpoint!;
    const after = notice(session);
    tail(session);
    expect(planContextTrim(session.getBranch(), cp.originId).references).toEqual([after.id]);
    const signed = manager();
    notice(signed);
    signed.appendMessage({ ...assistant([{ type: "thinking", thinking: "plan", thinkingSignature: "sig" }]), api: "anthropic-messages" });
    tail(signed);
    const read = toolBatch(signed, "read", "older evidence".repeat(400));
    tail(signed);
    // A notice before signed thinking is skipped instead of blocking the later read.
    const plan = planContextTrim(signed.getBranch(), undefined, { readerApi: "anthropic-messages" });
    expect(plan.references).toEqual([read.result]);
    expect(planContextTrim(signed.getBranch(), undefined, { readerApi: "openai-responses" }).references).toHaveLength(2);
  });

  const opus = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" };
  const dropBlockRequest = () => ({ messages: [], thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } } });
  /** A session whose archivable read precedes signed thinking, as in #350. */
  function signedAfterRead() {
    const session = manager();
    const read = toolBatch(session, "read", "older evidence".repeat(400));
    tail(session);
    session.appendMessage({ ...assistant([{ type: "thinking", thinking: "bound to the read", thinkingSignature: "sig" }]), api: "anthropic-messages" });
    tail(session);
    return { session, read };
  }

  it("refuses a trim before signed thinking while no request for this model and thinking level was seen to drop them", () => {
    resetThinkingBindingForTests();
    const { session } = signedAfterRead();
    const plan = planContextTrim(session.getBranch(), undefined, { readerApi: "anthropic-messages", dropsChangedThinking: dropsChangedThinking(opus, "high") });
    expect(plan.blockedReason).toContain("signed Anthropic thinking");
    expect(plan.references).toEqual([]);
  });

  it("lets a trim before signed thinking through after a drop_block request for this model and thinking level", () => {
    resetThinkingBindingForTests();
    const { session, read } = signedAfterRead();
    observeThinkingBinding(dropBlockRequest(), { model: opus, thinkingLevel: "high" });
    const plan = planContextTrim(session.getBranch(), undefined, { readerApi: "anthropic-messages", dropsChangedThinking: dropsChangedThinking(opus, "high") });
    expect(plan.blockedReason).toBeUndefined();
    expect(plan.references).toEqual([read.result]);
  });

  it("keeps refusing the trim when the drop_block request was for another thinking level", () => {
    resetThinkingBindingForTests();
    const { session } = signedAfterRead();
    observeThinkingBinding(dropBlockRequest(), { model: opus, thinkingLevel: "high" });
    const plan = planContextTrim(session.getBranch(), undefined, { readerApi: "anthropic-messages", dropsChangedThinking: dropsChangedThinking(opus, "medium") });
    expect(plan.blockedReason).toContain("signed Anthropic thinking");
    expect(plan.references).toEqual([]);
  });

  it("applies the same rule to rewind", () => {
    resetThinkingBindingForTests();
    const session = manager();
    checkpoint(session);
    const read = toolBatch(session, "read", "older evidence".repeat(400));
    // A side-effecting batch stays, and with it the signed thinking that follows the read.
    session.appendMessage({ ...assistant([
      { type: "thinking", thinking: "Depends on the research", thinkingSignature: "sig" },
      { type: "toolCall", name: "write", id: "side-effect", arguments: { path: "a", content: "b" } },
    ], "toolUse"), api: "anthropic-messages" });
    session.appendMessage({ role: "toolResult", toolName: "write", toolCallId: "side-effect", content: [{ type: "text", text: "written" }], isError: false, timestamp: 1 });
    const cp = inspectContext(session.getBranch(), session.getSessionId()).checkpoint!;
    expect(() => planContextRewind(session.getBranch(), session.getSessionId(), cp.id, "Findings", "anthropic-messages")).toThrow("signed Anthropic thinking");
    observeThinkingBinding(dropBlockRequest(), { model: opus, thinkingLevel: "high" });
    const plan = planContextRewind(session.getBranch(), session.getSessionId(), cp.id, "Findings", "anthropic-messages", dropsChangedThinking(opus, "high"));
    expect(plan.entries.some(entry => entry.type === "context_edit" && entry.targetId === read.result)).toBe(true);
    expect(plan.removed).toBeGreaterThan(0);
  });

  it("archives a peer message only after a later successful reply to its id, never mesh tool results", () => {
    const session = manager();
    const answered = delivery(session, "aaaa000000000001");
    const failedReply = delivery(session, "aaaa000000000002");
    const unanswered = delivery(session, "aaaa000000000003");
    const repliedLater = delivery(session, "aaaa000000000004");
    meshCall(session, { action: "reply", reply_to: "aaaa000000000004", summary: "seen" });
    // A reply that precedes the delivery does not answer it.
    meshCall(session, { action: "reply", reply_to: "aaaa000000000005", summary: "early" });
    const late = delivery(session, "aaaa000000000005");
    const reply = meshCall(session, { action: "reply", reply_to: "aaaa000000000001", summary: "done", details: "x".repeat(3_000) });
    meshCall(session, { action: "reply", reply_to: "aaaa000000000002", summary: "s".repeat(600) }, true);
    const send = meshCall(session, { action: "send", to: "torro-dev", summary: "fyi " + "y".repeat(3_000) });
    tail(session);
    const plan = planContextTrim(session.getBranch());
    expect(plan.references).toEqual([answered.id, repliedLater.id]);
    apply(session, plan.entries);
    expect(markerOf(session, answered.id)).toBe([
      `[Archived agent_mesh message, ${answered.content.length} chars. Retrieve with smart_context action=read id=${answered.id}.]`,
      "answered agent-mesh message aaaa000000000001 from torro-dev", "> PR 91 merged, head 5313df9",
    ].join("\n"));
    for (const item of [failedReply, unanswered, late]) expect(markerOf(session, item.id)).toBe(item.content);
    for (const id of [reply.result, send.result, reply.call]) expect(ids(session)).toContain(id);
    expect(JSON.stringify(buildSessionProjection(session.getBranch()).messages)).toContain("broker_accepted");
    expect(readContextReference(session.getBranch(), session.getSessionId(), answered.id)).toBe(answered.content);
  });

});
