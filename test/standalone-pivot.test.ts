import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import smartCompactExtension from "../src/index.ts";
import sessionExtension from "../packages/session/src/extension.ts";

const root = smartCompactExtension as ExtensionFactory;
const session = sessionExtension as ExtensionFactory;

it.each([
  ["session only", [session]],
  ["session then root", [session, root]],
  ["root then session", [root, session]],
] as Array<[string, ExtensionFactory[]]>)("applies an agent pivot once and never sends the internal command to the model (%s)", async (_name, factories) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "psc-standalone-pivot-"));
  let active: AgentSession | undefined;
  try {
    const authPath = path.join(dir, "auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(dir, "models.json"),
      modelsStorePath: path.join(dir, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
    const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1" };
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(dir);
    const targetId = manager.appendMessage({ role: "user", content: "Work before the pivot.", timestamp: 1 });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done." }], api: model.api, provider: model.provider,
      model: model.id, stopReason: "stop", timestamp: 2,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: factories });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session: active } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime: runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    const session = active;
    const errors: unknown[] = [];
    const navigated: string[] = [];
    await session.bindExtensions({ onError: error => errors.push(error), commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      navigateTree: (target, options) => { navigated.push(target); return session.navigateTree(target, options); },
      newSession: async () => ({ cancelled: true }), fork: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }), reload: () => session.reload() } });
    const requests: Message[][] = [];
    session.agent.streamFunction = (_model, context) => {
      const first = requests.length === 0;
      requests.push(structuredClone(context.messages));
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: first
          ? [{ type: "toolCall", id: "pivot-1", name: "smart_navigation", arguments: { action: "pivot", target: targetId, carryover: "Carry on." } }]
          : [{ type: "text", text: "Unexpected extra turn." }],
        stopReason: first ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
      stream.end();
      return stream;
    };
    await session.prompt("Pivot back to the start.");
    // The apply command is dispatched on a timer after the agent settles.
    for (let i = 0; i < 50 && !navigated.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    await session.waitForIdle();
    expect(errors).toEqual([]);
    expect(navigated).toEqual([targetId]);
    expect(JSON.stringify(requests)).not.toContain("--apply=");
    expect(requests).toHaveLength(1);
  } finally {
    active?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
