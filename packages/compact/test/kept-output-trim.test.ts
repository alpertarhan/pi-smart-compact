import { afterEach, beforeEach, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type CompactionEntry, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { offlineModel, offlineTurn } from "./offline-pi.ts";
import { makeAssistantMessage } from "./fixtures.ts";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { registerCompact } from "../src/index.ts";
import { readContextReference } from "../src/app/context-operations.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { __resetProcessCalibrationForTests } from "../src/infra/services.ts";

let root: string, savedAgentDir: string | undefined, session: AgentSession | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-kept-trim-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
});
afterEach(() => {
  session?.dispose();
  session = undefined;
  resetLlmClient();
  __resetProcessCalibrationForTests();
  resetConfigCache();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  fs.rmSync(root, { recursive: true, force: true });
});

const OUTPUT = "compiled module\n".repeat(700);

/** Old requests, then scripts with long output, in real Pi with an offline provider. */
async function run(contextHygieneEnabled: boolean, trigger: "threshold" | "settled" = "threshold",
  { callId = (i: number) => "script-" + i, other }: { callId?: (i: number) => string; other?: (pi: ExtensionAPI) => void } = {}) {
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ smartCompact: {
    autoTrigger: true, autoTriggerStrategy: "settled", minContextPercent: 60, contextHygieneEnabled, toolLoading: "eager",
    agentToolAccess: "enabled", requireApproval: false, backupEnabled: false, showStatus: false,
  } }));
  resetConfigCache();
  __resetProcessCalibrationForTests();
  const { model, runtime } = await offlineModel(root, 128_000);
  const settings = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 8_000 }, retry: { enabled: false }, cacheWarming: "off" });
  const manager = SessionManager.inMemory(root);
  setLlmClient({ complete: async () => makeAssistantMessage(
    JSON.stringify({ goal: { text: "Ship the importer" }, ops: [], done: [], inFlight: [], next: [] }), { stopReason: "stop" }) });
  for (let i = 0; i < 6; i++) manager.appendMessage({ role: "user", content: `History ${i} ` + "Prior observation. ".repeat(400), timestamp: 100 + i });
  for (let i = 0; i < 30; i++) {
    if (i % 5 === 0) manager.appendMessage({ role: "user", content: "Request " + i / 5, timestamp: 200 + i });
    const id = callId(i);
    manager.appendMessage({
      role: "assistant", stopReason: "toolUse", provider: model.provider, api: model.api, model: model.id, timestamp: 200 + i,
      content: [{ type: "toolCall", id, name: "codemode", arguments: { code: "await tools.bash({ command: 'make' })" } }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    manager.appendMessage({
      role: "toolResult", toolCallId: id, toolName: "codemode", isError: false, timestamp: 200 + i,
      content: [{ type: "text", text: "Script " + i + "\n" + OUTPUT }],
      nestedCalls: { complete: true, calls: [{ id: id + "/1", name: "bash", status: "ok", arguments: { command: "make > build.log; cat build.log" } }] },
    } as ToolResultMessage);
  }
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      other?.(pi);
      registerCompact(pi);
      pi.registerTool({ name: "ping", label: "Ping", description: "Offline fixture", parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "pong" }], details: undefined }) });
    }],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
    settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
  await session.bindExtensions({});
  const requests: Message[][] = [];
  const ping = (id: string): ToolCall[] => [{ type: "toolCall", id, name: "ping", arguments: {} }];
  session.agent.streamFunction = (_model, context) => {
    requests.push(structuredClone(context.messages));
    // Pi compacts at 111,616 tokens, also in the middle of a run. Smart Compact asks at 60% once the run has settled.
    if (requests.length === 1) return trigger === "threshold" ? offlineTurn(model, ping("p1"), 113_000) : offlineTurn(model, "Done", 100_000);
    return requests.length === 2 ? offlineTurn(model, ping("p2"), 40_000) : offlineTurn(model, "Finished", 41_000);
  };
  const compactions = () => manager.getBranch().filter((entry): entry is CompactionEntry<SmartCompactDetails> => entry.type === "compaction");
  await session.prompt("Continue");
  if (trigger === "settled") {
    for (let i = 0; i < 100 && (!compactions().length || session.isCompacting); i++) await Bun.sleep(10);
    await session.prompt("Go on");
  }
  const branch = manager.getBranch();
  const [compaction] = compactions();
  return { manager, branch, compaction, after: requests.slice(1) };
}

it.each(["threshold", "settled"] as const)("a %s compaction shortens kept output once, in the first request after it", async trigger => {
  const { manager, branch, compaction, after } = await run(true, trigger);
  const trimmed = compaction.details!.keptTrim!.references;
  expect(trimmed.length).toBeGreaterThan(3);
  const [first, second] = after;
  const sent = JSON.stringify(first);
  expect(sent.match(/Archived codemode output/g)).toHaveLength(trimmed.length);
  // The stored edit repeats the first request byte for byte, so the cached prefix stays valid.
  expect(JSON.stringify(second.slice(0, first.length))).toBe(sent);
  expect(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toEqual(trimmed);
  for (const id of trimmed) expect(readContextReference(manager.getBranch(), manager.getSessionId(), id)).toContain(OUTPUT);
  // Compact 11.2.1 rejects a trim record with a cause it does not know; after a rollback the output must stay readable.
  const stored = branch.findLast(entry => entry.type === "custom" && entry.customType === "smart-compact-context");
  expect(stored).toMatchObject({ data: { action: "trim", references: trimmed } });
  expect(stored).not.toHaveProperty("data.cause");
  // Output is readable as soon as its marker is in a request, before the turn stores the edit.
  const atCompaction = branch.slice(0, branch.indexOf(compaction) + 1);
  expect(readContextReference(atCompaction, manager.getSessionId(), trimmed[0])).toContain(OUTPUT);
  // Recent output stays whole, and the summarized part is never edited.
  const kept = branch.slice(branch.findIndex(entry => entry.id === compaction.firstKeptEntryId), branch.indexOf(compaction));
  expect(kept.map(entry => entry.id)).toEqual(expect.arrayContaining(trimmed));
  expect(sent).toContain("Script 29\\ncompiled module");
});

it("stores what the first request carried when a model repeats tool call ids", async () => {
  const { branch, compaction, after: [first, second] } = await run(true, "threshold", { callId: i => "call_" + i % 5 });
  const trimmed = compaction.details!.keptTrim!.references;
  expect(trimmed.length).toBeGreaterThan(5);
  expect(JSON.stringify(first).match(/Archived codemode output/g)).toHaveLength(trimmed.length);
  expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
  expect(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toEqual(trimmed);
});

it("leaves an output alone when another extension edits it in the same turn", async () => {
  let edited: string | undefined;
  const { manager, branch, compaction, after } = await run(true, "threshold", { other: pi => {
    pi.on("turn_end", (event, ctx) => {
      const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
      if (edited || !last) return;
      edited = (last.details as SmartCompactDetails).keptTrim!.references[1];
      return { entries: [...event.entries, { type: "context_edit", targetId: edited, replacement: { content: "Edited elsewhere" } }] };
    });
  } });
  const trimmed = compaction.details!.keptTrim!.references;
  expect(branch.filter(entry => entry.type === "context_edit" && entry.targetId === edited)).toHaveLength(1);
  expect(JSON.stringify(after[1])).toContain("Edited elsewhere");
  expect(JSON.stringify(after[1]).match(/Archived codemode output/g)).toHaveLength(trimmed.length - 1);
  const stored = manager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "smart-compact-context");
  // The record names what the request carried, so measured size stays explainable.
  expect(stored).toMatchObject({ data: { references: trimmed } });
});

it("records only what was sent when another extension changes an output in every request", async () => {
  let changed: string | undefined;
  const { manager, branch, compaction, after: [first, second] } = await run(true, "threshold", { other: pi => {
    pi.on("context", (event, ctx) => {
      const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
      if (!last) return;
      changed = (last.details as SmartCompactDetails).keptTrim!.references[0];
      const source = ctx.sessionManager.getEntry(changed);
      const id = source?.type === "message" && source.message.role === "toolResult" ? source.message.toolCallId : undefined;
      return { messages: event.messages.map(message => message.role === "toolResult" && message.toolCallId === id
        ? { ...message, content: [{ type: "text" as const, text: "Pruned elsewhere" }] } : message) };
    });
  } });
  const sent = compaction.details!.keptTrim!.references.filter(id => id !== changed);
  expect(JSON.stringify(first)).toContain("Pruned elsewhere");
  expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
  expect(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toEqual(sent);
  const stored = manager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "smart-compact-context");
  expect(stored).toMatchObject({ data: { references: sent } });
});

it("keeps more requests than without cleanup and changes nothing when cleanup is off", async () => {
  const requests = (sent: Message[]) => JSON.stringify(sent).match(/"Request \d"/g)?.length ?? 0;
  const off = await run(false);
  expect(off.compaction.details!.keptTrim).toBeUndefined();
  expect(off.branch.some(entry => entry.type === "context_edit")).toBe(false);
  const plain = requests(off.after[0]);
  session!.dispose();
  const on = await run(true);
  expect(requests(on.after[0])).toBeGreaterThan(plain);
});
