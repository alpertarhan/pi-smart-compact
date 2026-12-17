import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type CompactionEntry,
} from "@earendil-works/pi-coding-agent";
import { offlineModel, offlineTurn } from "./offline-pi.ts";
import { makeAssistantMessage } from "./fixtures.ts";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { inspectContext } from "../src/app/context-operations.ts";
import { registerSmartContextTool } from "../src/app/register-smart-context-tool.ts";
import { registerCompact } from "../src/index.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { __resetProcessCalibrationForTests } from "../src/infra/services.ts";

it("delivers the checkpoint prefix plus one research report to the next real Pi request below pressure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-research-rewind-"));
  let session: AgentSession | undefined;
  try {
    const { model, runtime } = await offlineModel(root);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    const errors: unknown[] = [];
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        registerSmartContextTool(pi, { config: () => ({ ...DEFAULT_CONFIG, autoTrigger: false, contextHygieneEnabled: false }) });
        pi.registerTool({ name: "search_graph", label: "Offline research", description: "Read-only offline fixture",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "DISPOSABLE_RESEARCH_PAYLOAD" }], details: undefined }) });
      }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    await session.bindExtensions({ onError: error => errors.push(error) });
    const report = "src/auth.ts:12 needs <=. Preserve the async API. Next: implement and test.";
    const calls: Array<Pick<ToolCall, "name" | "arguments">> = [
      { name: "smart_context", arguments: { action: "checkpoint", label: "Investigate auth" } },
      { name: "search_graph", arguments: {} },
      { name: "smart_context", arguments: { action: "rewind", report } },
    ];
    const requests: Message[][] = [];
    session.agent.streamFunction = (_model, context) => {
      const call = calls[requests.length];
      requests.push(structuredClone(context.messages));
      return offlineTurn(model, call ? [{ type: "toolCall", id: "offline-" + requests.length, ...call }] : "Continue from the research findings.");
    };
    await session.prompt("Research auth expiry, then resume the original task with concise findings. Do not edit files yet.");
    expect(requests).toHaveLength(4);
    const checkpointPrefix = requests[1]; // checkpoint committed; research has not run
    expect(JSON.stringify(requests[2])).toContain("DISPOSABLE_RESEARCH_PAYLOAD");
    expect(requests[3].slice(0, checkpointPrefix.length)).toEqual(checkpointPrefix);
    expect(requests[3]).toHaveLength(checkpointPrefix.length + 1);
    expect(JSON.stringify(requests[3])).not.toContain("DISPOSABLE_RESEARCH_PAYLOAD");
    expect(JSON.stringify(requests[3]).split(report)).toHaveLength(2);
    expect(inspectContext(manager.getBranch(), manager.getSessionId()).checkpoint).toBeNull();
    expect(JSON.stringify(manager.getBranch())).toContain("DISPOSABLE_RESEARCH_PAYLOAD");
    expect(errors).toEqual([]);
  } finally {
    session?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["llm", "fallback"])("real Pi hands the next request a bounded interrupted-research notice at the native threshold (%s summary)", async variant => {
  const TOPIC = "Verify-cache-routing";
  const RAW_MARKER = "RAWDATA_EXAMPLE";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-research-jump-"));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session: AgentSession | undefined;
  try {
    fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ smartCompact: {
      autoTrigger: true, autoTriggerStrategy: "native-hook", minContextPercent: 60,
      contextHygieneEnabled: false, backupEnabled: false, mode: "fast", showStatus: false,
    } }));
    resetConfigCache();
    __resetProcessCalibrationForTests();
    const host = await offlineModel(root, 128_000);
    const model = { ...host.model, maxTokens: 16_384 }; // keeps Pi's reserve inside the window
    const settings = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 8_000 }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    const errors: unknown[] = [];
    setLlmClient({ complete: async (_model, body) => {
      if (variant === "fallback") throw new Error("Offline fallback");
      const input = Math.ceil(JSON.stringify(body).length / 4);
      return makeAssistantMessage(JSON.stringify({ goal: { text: "Check archived data" }, ops: [], done: [], inFlight: [], next: [] }),
        { stopReason: "stop", usage: { input, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: input + 100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    } });
    // Seeded history plus declared usage carries the research result over Pi's native threshold.
    for (let i = 0; i < 55; i++) manager.appendMessage({ role: "user", content: `History ${i} ` + "Prior observation. ".repeat(400), timestamp: 100 + i });
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        registerCompact(pi);
        pi.registerTool({ name: "search_graph", label: "Offline research", description: "Read-only offline fixture",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: RAW_MARKER + "x".repeat(25_000) }], details: undefined }) });
      }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: host.runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    await session.bindExtensions({ onError: error => errors.push(error) });
    const requests: Message[][] = [];
    const checkpointValid: boolean[] = [];
    session.agent.streamFunction = (_model, context) => {
      const n = requests.length;
      requests.push(structuredClone(context.messages));
      checkpointValid.push(!!inspectContext(manager.getBranch(), manager.getSessionId()).checkpoint);
      return offlineTurn(model,
        n === 0 ? [{ type: "toolCall", id: "c1", name: "smart_context", arguments: { action: "checkpoint", label: TOPIC } }]
        : n === 1 ? [{ type: "toolCall", id: "r1", name: "search_graph", arguments: {} }]
        : "Finished",
        [98_000, 108_000, 11_000][n]);
    };
    await session.prompt("Synthetic research");
    expect(errors).toEqual([]);
    expect(requests).toHaveLength(3); // the compaction adds no extra turn
    expect(checkpointValid).toEqual([false, true, false]);
    const entries = manager.getBranch();
    const compaction = entries.find((entry): entry is CompactionEntry<SmartCompactDetails> => entry.type === "compaction");
    expect(compaction?.details?.summarySource).toBe(variant);
    expect(compaction?.details?.runId).toBeTruthy();
    expect(compaction?.details?.engine).toBeTruthy();
    const summary = compaction?.summary ?? "";
    expect(summary).toMatch(/do not retry rewind/i);
    expect(summary).not.toContain(RAW_MARKER);
    // The notice is one bounded line carrying the topic, never the raw output.
    const notice = summary.split("\n").find(line => line.includes("Interrupted research")) ?? "";
    expect(notice).toContain(TOPIC);
    expect(notice).not.toContain(RAW_MARKER);
    // The next request sees the notice; the retained tail may still hold the raw output.
    const nextRequest = JSON.stringify(requests[2]);
    expect(nextRequest).toContain("Interrupted research");
    expect(nextRequest).toContain(TOPIC);
    const state = inspectContext(entries, manager.getSessionId());
    expect(state.checkpoint).toBeNull();
    expect(state.invalidReason).toMatch(/compaction/i);
  } finally {
    session?.dispose();
    resetLlmClient();
    __resetProcessCalibrationForTests();
    resetConfigCache();
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
