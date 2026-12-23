import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { offlineModel } from "./offline-pi.ts";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { createSessionRunLock } from "../../shared/src/app/session-run-lock.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { REDUCER_PROMPT } from "../src/engine/reduce.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { getProviderCaps } from "../../shared/src/utils/provider-caps.ts";

it.each([
  [100_000, Array(20).fill(12_000)],
  [30_000, [120_000, 32_000, 8_000]],
] as const)("skips provider work when Pi's effective keep range of %i leaves no manual prefix", async (keepRecentTokens, lengths) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-native-prefix-"));
  const home = process.env.HOME;
  process.env.HOME = root;
  resetConfigCache();
  try {
    const { model, runtime } = await offlineModel(root, 100_000);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 2_000,
      modelOverrides: { [model.provider + "/" + model.id]: { keepRecentTokens } } }, retry: { enabled: false } });
    const manager = SessionManager.inMemory(root);
    for (const [i, length] of lengths.entries()) manager.appendMessage({
      role: "user", content: "Keep the checks. ".padEnd(length, "Review the latest evidence. "), timestamp: i,
    });
    const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => registerSmartCompactCommand(pi, {
        pendingRef: createPendingSlot({ ttlMs: 60_000 }), runLock: createSessionRunLock(), onNativeApplyError: () => false, policy: {} as never,
      })] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
      settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" });
    try {
      await session.bindExtensions({});
      await expect(session.compact()).rejects.toThrow("Nothing to compact");
      let calls = 0;
      setLlmClient({ complete: async () => {
        calls++;
        return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ next: ["Continue"] }) }] } as never;
      } });
      await session.prompt("/smart-compact fast");
      expect(calls).toBe(0);
      await session.prompt("/smart-compact fast dry-run");
      expect(calls).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  } finally {
    resetLlmClient();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    resetConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Pi invalidates the old extension context when it disposes a replaced session.
it.each(["reducer", "approval", "maps"])("stops manual compaction when Pi replaces the session during %s", async phase => {
  const maps = phase === "maps";
  const approval = phase === "approval";
  const wave = maps ? getProviderCaps("anthropic").concurrencyLimit : 1;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-replaced-"));
  const home = process.env.HOME;
  process.env.HOME = root;
  resetConfigCache();
  try {
    fs.mkdirSync(path.join(root, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(root, ".pi", "agent", "settings.json"),
      JSON.stringify({ smartCompact: { requireApproval: approval, backupEnabled: false,
        profiles: maps ? { aggressive: { batchMaxTokens: 5_000 } } : undefined } }));
    const { model, runtime } = await offlineModel(root, 100_000);
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    for (let i = 0; i < (maps ? 60 : 12); i++) {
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
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let approvals = 0;
    const ui = {
      notify() {}, setWidget() {},
      async custom() { approvals++; entered.resolve(); await release.promise; return "apply"; },
    };
    await session.bindExtensions(approval ? { uiContext: ui as never, mode: "tui" } : {});
    const calls: string[] = [];
    const reply = (reducer: boolean) => JSON.stringify(reducer
      ? { ops: [], done: [{ t: "The evidence is preserved", s: "observed" }], inFlight: [], next: [] }
      : { done: [], decided: [], fixes: [], files: [], lits: [] });
    setLlmClient({ complete: async (_model, body) => {
      const first = (body as { messages: { content: { text?: string }[] }[] }).messages[0]!.content;
      const reducer = first.map(block => block.text ?? "").join("").startsWith(REDUCER_PROMPT);
      calls.push(reducer ? "reducer" : "map");
      if (!approval && calls.length === wave) entered.resolve();
      if (!approval) await release.promise;
      return { role: "assistant", stopReason: "stop", content: [{ type: "text",
        text: reply(reducer) }] } as never;
    } });
    let nativeCompactions = 0;
    const nativeCompact = session.compact.bind(session);
    session.compact = (...args) => { nativeCompactions++; return nativeCompact(...args); };
    const id = manager.getSessionId();
    const command = session.prompt(maps ? "/smart-compact fast --max-calls=12" : "/smart-compact fast").catch((error: Error) => error);
    await entered.promise;
    const before = [...calls];
    session.dispose();
    release.resolve();
    await command;
    expect(approvals).toBe(approval ? 1 : 0);
    expect(before).toEqual(Array(wave).fill(maps ? "map" : "reducer"));
    expect(calls).toEqual(before);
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
