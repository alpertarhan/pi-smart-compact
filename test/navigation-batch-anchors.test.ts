import { expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { offlineModel, offlineTurn } from "../packages/compact/test/offline-pi.ts";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import { anchorFromEntry, getAnchors, resolveAnchorTarget } from "../packages/shared/src/app/navigation-data.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";

const anchorCall = (name: string, submittedName = name): ToolCall => ({ type: "toolCall", id: "call-" + name, name: "smart_navigation",
  arguments: { action: "anchor", name: submittedName, summary: "summary-" + name } });
const readCall: ToolCall = { type: "toolCall", id: "call-read", name: "search_graph", arguments: {} };

it.each([
  ["two anchors", [anchorCall("A"), anchorCall("B")]],
  ["second name needs trimming", [anchorCall("A"), anchorCall("B", " B ")]],
  ["read then anchor", [readCall, anchorCall("B")]],
])("real Pi batch (%s): view and pivot land on the named anchor", async (_label, batch) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psc-nav-batch-"));
  let session: AgentSession | undefined;
  try {
    const { model, runtime } = await offlineModel(root);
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
    session.agent.streamFunction = () => offlineTurn(model, turns.shift() ?? "end");
    await session.prompt("Test");
    const b = getAnchors(manager).find(a => a.data.name === "B")!;
    const shown = JSON.stringify(manager.getEntries().find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "see-B"));
    expect(shown).toContain(b.id);
    expect(shown).toContain("summary-B");
    expect(shown).toContain('\\"newer_events_available\\":false');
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
