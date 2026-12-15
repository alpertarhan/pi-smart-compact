import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import { anchorFromEntry, getAnchors, resolveAnchorTarget } from "../packages/shared/src/app/navigation-data.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";

const anchorCall = (name: string): ToolCall => ({ type: "toolCall", id: "call-" + name, name: "smart_navigation",
  arguments: { action: "anchor", name, summary: "summary-" + name } });
const readCall: ToolCall = { type: "toolCall", id: "call-read", name: "search_graph", arguments: {} };

it.each([
  ["two anchors", [anchorCall("A"), anchorCall("B")]],
  ["read then anchor", [readCall, anchorCall("B")]],
])("real Pi batch (%s): view and pivot land on the named anchor", async (_label, batch) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-nav-batch-"));
  let session: AgentSession | undefined;
  try {
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(root, "models.json"),
      modelsStorePath: path.join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
    const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1", contextWindow: 200_000 };
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    const cfg = { ...DEFAULT_CONFIG, autoTrigger: false, contextHygieneEnabled: false, requireApproval: false, contextNavigationEnabled: true };
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        registerNavigation(pi, { config: () => cfg });
        pi.registerTool({ name: "search_graph", label: "Offline", description: "Offline", parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "OK" }], details: undefined }) });
      }],
    });
    await loader.reload();
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    const errors: unknown[] = [];
    await session.bindExtensions({ onError: error => errors.push(error) });
    const turns: ToolCall[][] = [batch, [{ type: "toolCall", id: "see-B", name: "smart_navigation", arguments: { action: "view", target: "B" } }]];
    session.agent.streamFunction = () => {
      const call = turns.shift();
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: call ?? [{ type: "text", text: "end" }], stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 500, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 505,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
      stream.end();
      return stream;
    };
    await session.prompt("Test");
    const b = getAnchors(manager).find(a => a.data.name === "B")!;
    const shown = JSON.stringify(manager.getEntries().find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "see-B"));
    expect(shown).toContain(b.id);
    expect(shown).toContain("summary-B");
    expect(resolveAnchorTarget(manager, "B")).toBe(b.id);
    expect(resolveAnchorTarget(manager, b.id)).toBe(b.id);
    await session.navigateTree(resolveAnchorTarget(manager, "B")!, { summarize: false });
    expect(manager.getBranch().map(e => anchorFromEntry(e)?.name).filter(Boolean)).toContain("B");
    expect(errors).toEqual([]);
  } finally {
    session?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
