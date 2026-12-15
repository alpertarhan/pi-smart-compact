import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { createSessionRunLock } from "../../shared/src/app/session-run-lock.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { REDUCER_PROMPT } from "../src/engine/reduce.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";

// Pi replaces a session by disposing it, which invalidates its extension context. A manual run still
// waiting on the model must then neither call the model again, stage a candidate, nor keep its lock.
it("a manual run in a session Pi replaced makes no further model calls and leaves nothing behind", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-replaced-"));
  const home = process.env.HOME;
  process.env.HOME = root;
  resetConfigCache();
  try {
    fs.mkdirSync(path.join(root, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(root, ".pi", "agent", "settings.json"),
      JSON.stringify({ smartCompact: { requireApproval: false, backupEnabled: false } }));
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(root, "models.json"),
      modelsStorePath: path.join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
    const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1", contextWindow: 100_000 };
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    for (let i = 0; i < 12; i++) {
      manager.appendMessage({ role: "user", content: "Preserve evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], stopReason: "stop", timestamp: i * 2 + 1,
        usage: { input: 75_000, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 75_005,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      manager.appendMessage(message);
    }
    const pendingRef = createPendingSlot({ ttlMs: 60_000 });
    const runLock = createSessionRunLock();
    const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => registerSmartCompactCommand(pi, { pendingRef, runLock, onNativeApplyError: () => false,
        policy: {} as never })] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" });
    await session.bindExtensions({});
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    let callsAfterReplacement = 0;
    let replaced = false;
    const reply = (reducer: boolean) => JSON.stringify(reducer
      ? { ops: [], done: [{ t: "The evidence is preserved", s: "observed" }], inFlight: [], next: [] }
      : { done: [], decided: [], fixes: [], files: [], lits: [] });
    setLlmClient({ complete: async (_model, body) => {
      const first = (body as { messages: { content: { text?: string }[] }[] }).messages[0]!.content;
      const reducer = first.map(block => block.text ?? "").join("").startsWith(REDUCER_PROMPT);
      calls++;
      if (replaced) callsAfterReplacement++;
      if (calls === 1) { entered.resolve(); await release.promise; }
      return { role: "assistant", stopReason: "stop", content: [{ type: "text",
        text: reply(reducer) }] } as never;
    } });
    let nativeCompactions = 0;
    const nativeCompact = session.compact.bind(session);
    session.compact = (...args) => { nativeCompactions++; return nativeCompact(...args); };
    const id = manager.getSessionId();
    const command = session.prompt("/smart-compact fast").catch((error: Error) => error);
    await entered.promise;
    session.dispose();
    replaced = true;
    release.resolve();
    await command;
    expect(callsAfterReplacement).toBe(0);
    expect(nativeCompactions).toBe(0);
    expect(pendingRef.isPresent(id)).toBe(false);
    expect(runLock.isSessionActive(id)).toBe(false);
  } finally {
    resetLlmClient();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    resetConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
