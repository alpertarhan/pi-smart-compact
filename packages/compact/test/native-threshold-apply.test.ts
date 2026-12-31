import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type CompactionEntry,
} from "@earendil-works/pi-coding-agent";
import { offlineModel, offlineTurn } from "./offline-pi.ts";
import { makeAssistantMessage } from "./fixtures.ts";
import type { SmartCompactDetails } from "../../shared/src/types.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { registerCompact } from "../src/index.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { __resetProcessCalibrationForTests } from "../src/infra/services.ts";

// At its own threshold Pi compacts with or without us. Declining there makes the main model write the
// summary: minutes instead of seconds, at the main model's price.
it.each([
  ["usage far above the message estimate", 16_384, 25],
  ["an output limit as large as the window", 128_000, 55],
])("Pi's threshold compaction applies the Smart Compact summary with %s", async (_case, maxTokens, history) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-native-apply-"));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let session: AgentSession | undefined;
  try {
    fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ smartCompact: {
      autoTrigger: true, minContextPercent: 60, contextHygieneEnabled: false, backupEnabled: false, showStatus: false,
    } }));
    resetConfigCache();
    __resetProcessCalibrationForTests();
    const host = await offlineModel(root, 128_000);
    const model = { ...host.model, maxTokens };
    const settings = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 8_000 }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    setLlmClient({ complete: async () => makeAssistantMessage(
      JSON.stringify({ goal: { text: "Check archived data" }, ops: [], done: [], inFlight: [], next: [] }), { stopReason: "stop" }) });
    for (let i = 0; i < history; i++) manager.appendMessage({ role: "user", content: `History ${i} ` + "Prior observation. ".repeat(400), timestamp: 100 + i });
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        registerCompact(pi);
        pi.registerTool({ name: "read_page", label: "Offline page", description: "Read-only offline fixture",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "x".repeat(4_000) }], details: undefined }) });
      }],
    });
    await loader.reload();
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: host.runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    await session.bindExtensions({});
    let turn = 0;
    const call: ToolCall = { type: "toolCall", id: "r1", name: "read_page", arguments: {} };
    session.agent.streamFunction = () => turn++ === 0 ? offlineTurn(model, [call], 113_000) : offlineTurn(model, "Finished", 20_000);
    await session.prompt("Synthetic work");
    const compaction = manager.getBranch().find((entry): entry is CompactionEntry<SmartCompactDetails> => entry.type === "compaction");
    expect(compaction?.fromHook).toBe(true);
    expect(compaction?.details?.runId).toBeTruthy();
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
