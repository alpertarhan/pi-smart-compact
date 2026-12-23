import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import { NAVIGATION_TOOL_NAME, anchorFromEntry } from "../packages/shared/src/app/navigation-data.ts";
import { addAnchor, anchorCall } from "../packages/compact/test/navigation-fixture.ts";
import { captureContextTool, fakePi } from "./helpers/fake-pi.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";
import { buildSummaryAnchor } from "../packages/compact/src/app/summary-anchor.ts";
import { emptyBlock } from "../packages/compact/src/engine/block.ts";
import { RECEIPT_ENTRY } from "../packages/compact/src/ui/receipts.ts";
import { extensionLinks } from "../packages/shared/src/app/extensions.ts";
import sessionExtension from "../packages/session/src/extension.ts";
import compactExtension from "../src/index.ts";

it("resolves view aliases on the current branch even when newer branches hide its compactions", async () => {
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
  const compact = (summary: string) => {
    const entry = buildSummaryAnchor(sm, { summary })!;
    return sm.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details);
  };
  compact("first");
  const latestCompaction = compact("second");
  const latest = addAnchor(sm, "reviewed", "manual").result;
  sm.branch(root);
  compact("elsewhere");
  compact("also elsewhere");
  sm.branch(latest);

  const { pi, tools } = fakePi({ active: [NAVIGATION_TOOL_NAME] });
  registerNavigation(pi, { config: () => ({ ...DEFAULT_CONFIG }) });
  const tool = captureContextTool(tools, NAVIGATION_TOOL_NAME);
  const ctx = { sessionManager: sm, hasPendingMessages: () => false };
  const view = (target: string) => tool.execute("view", { action: "view", target }, undefined, undefined, ctx);
  for (const target of ["latest", "latest-compaction", "compaction"]) {
    const result = await view(target);
    expect(result.content[0]!.text).toContain(target === "latest" ? latest : latestCompaction);
    await expect(tool.execute("pivot", { action: "pivot", target, carryover: "keep" }, undefined, undefined, ctx))
      .rejects.toThrow("Pivot target not found");
  }
  await expect(view("Latest")).rejects.toThrow("Anchor not found");
  sm.branch(root);
  await expect(view("latest")).rejects.toThrow("Anchor not found");
  await expect(view("compaction")).rejects.toThrow("Anchor not found");
});

it.each(["codemode", "inspect"])("does not count the %s call viewing an anchor as a later event", async name => {
  const sm = SessionManager.inMemory();
  const { result } = addAnchor(sm, "only", "no changes");
  const { pi, tools } = fakePi({ active: [NAVIGATION_TOOL_NAME] });
  registerNavigation(pi, { config: () => ({ ...DEFAULT_CONFIG }) });
  const tool = captureContextTool(tools, NAVIGATION_TOOL_NAME);
  sm.appendMessage(anchorCall("outer", "inspect", name));
  const view = (id: string) => tool.execute(id, { action: "view", target: result }, undefined, undefined, { sessionManager: sm });
  expect((await view("outer/1")).content[0]!.text).toContain('"newer_events_available":false');
  expect((await view("another/1")).content[0]!.text).toContain('"newer_events_available":true');
});

it.each(["standalone", "session-first", "compact-first", "delayed"])("reports historical view metadata and only linked block transitions (%s)", async order => {
  const { pi, tools } = fakePi({ active: [NAVIGATION_TOOL_NAME] });
  if (order === "compact-first") compactExtension(pi);
  sessionExtension(pi);
  if (order === "session-first" || order === "delayed") compactExtension(pi);
  extensionLinks(pi).hooks.config = () => ({ ...DEFAULT_CONFIG });
  const tool = captureContextTool(tools, NAVIGATION_TOOL_NAME);
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
  const rule = { kind: "constraint", text: "private rule", origin: "user", status: "open", gen: 1, born: 1, ev: [root] };
  const block = { ...emptyBlock(), gen: 1, seq: 5, entries: [
    { ...rule, id: "c1" }, { ...rule, id: "c2" }, { ...rule, kind: "issue", id: "i3" },
    { ...rule, kind: "decision", id: "d4" },
  ] };
  const first = sm.appendCompaction("first", root, 1_000, { engine: "block/1", block });
  if (order === "session-first") {
    sm.appendCustomEntry(RECEIPT_ENTRY, { version: 1, kind: "applied" });
    sm.appendCustomEntry(RECEIPT_ENTRY, { version: 1, kind: "summary-fallback" });
  }
  const entry = buildSummaryAnchor(sm, { summary: "first" })!;
  if (order === "delayed") sm.appendMessage({ ...anchorCall("retry", "retry"), content: [{ type: "text", text: "retried" }] });
  const anchor = sm.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details);
  const view = async (target: string, include_delta = true) => {
    const result = await tool.execute("inspect", { action: "view", target, include_delta }, undefined, undefined, { sessionManager: sm });
    const text = result.content[0]!.text;
    expect(text).not.toContain("private rule");
    return JSON.parse(text.slice(text.indexOf("\n") + 1));
  };
  expect(await view("latest")).toMatchObject({ id: anchor, historical: true, newer_events_available: false, delta: "unknown" });
  expect(await view(anchor, false)).not.toHaveProperty("delta");
  const next = { ...block, gen: 2, seq: 6, entries: [
    { ...block.entries[0], gen: 2, status: "superseded", closedGen: 2, by: "c5" },
    { ...block.entries[1], gen: 2, text: "private rule updated" },
    { ...block.entries[2], gen: 2, status: "closed", closedGen: 2 },
    { ...rule, id: "c5", gen: 2, born: 2 },
  ] };
  const second = sm.appendCompaction("second", root, 1_000, { engine: "block/1", blockBaseEntryId: first, block: next });
  const third = { ...next, gen: 3, entries: [next.entries[1], { ...block.entries[2], gen: 3 }, next.entries[3]] };
  sm.appendCompaction("third", root, 1_000, { engine: "block/1", blockBaseEntryId: second, block: third });
  expect(await view(anchor)).toMatchObject({ historical: true, newer_events_available: true,
    delta: order === "standalone" ? "unknown" : {
      fromGeneration: 1, toGeneration: 3, added: 1, updated: 1, reopened: 1, closed: 1, superseded: 1, missing: 1,
    } });
  const manual = addAnchor(sm, "manual", "nothing changed").result;
  expect((await view(manual)).delta).toBe("unknown");
  for (const details of [undefined, { engine: "block/1", block: next },
    { engine: "block/1", block: next, blockBaseEntryId: "sibling" },
    { engine: "block/1", block: third, blockBaseEntryId: first },
    { engine: "block/1", block: { ...next, entries: [null] }, blockBaseEntryId: first }]) {
    sm.branch(anchor);
    sm.appendCompaction("not comparable", root, 1_000, details);
    expect((await view(anchor)).delta).toBe("unknown");
  }
  sm.branch(first);
  const wrong = buildSummaryAnchor(sm, { summary: "unrelated" })!;
  const mismatched = sm.appendCustomMessageEntry(wrong.customType, wrong.content, wrong.display, wrong.details);
  sm.appendCompaction("second", root, 1_000, { engine: "block/1", blockBaseEntryId: first, block: next });
  expect((await view(mismatched)).delta).toBe("unknown");
  sm.branch(root);
  expect(await view(anchor)).toMatchObject({ onBranch: false, newer_events_available: "unknown", delta: "unknown" });
});

it("keeps a human anchor and its summary when native Pi returns to it, even with agent tools off", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "human-anchor-"));
  let session: AgentSession | undefined;
  try {
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(root, "models.json"), modelsStorePath: path.join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
    // Any accidental summarizer request fails locally, never at a provider.
    const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1" };
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    manager.appendMessage({ role: "user", content: "Completed work before the anchor.", timestamp: 1 });
    let anchorId: string | undefined;
    let failure: unknown;
    const errors: unknown[] = [];
    const edits: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        const navigation = registerNavigation(pi, { config: () => ({ ...DEFAULT_CONFIG, toolLoading: "off" }), onContextEdit: (_ctx, kind) => { edits.push(kind); } });
        pi.registerCommand("exercise-human-anchor", {
          handler: async (_args, ctx) => {
            try {
              const panel = navigation.panel(ctx);
              await panel.create("reviewed", "ANCHOR_FACT_913\nNext validate flags.");
              // An anchor appends history; it does not edit the prompt prefix.
              expect(edits).toEqual([]);
              anchorId = manager.getEntries().find(entry => anchorFromEntry(entry)?.name === "reviewed")?.id;
              pi.sendMessage({ customType: "later-fixture", content: "LATER_FACT_824", display: false }, { triggerTurn: false });
              const result = await panel.pivot("reviewed", "Keep LATER_FACT_824.");
              expect(result.ok).toBe(true);
              expect(edits).toEqual(["navigation"]);
              // The footer reads this for one turn: "‹ returned · reviewed".
              expect(navigation.signal(ctx)?.kind).toBe("rewound");
            } catch (error) { failure = error; }
          }
        });
      }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime, settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    const active = session;
    await active.bindExtensions({
      onError: error => errors.push(error), commandContextActions: {
        waitForIdle: () => active.waitForIdle(),
        navigateTree: (target, options) => active.navigateTree(target, options),
        newSession: async () => ({ cancelled: true }), fork: async () => ({ cancelled: true }), switchSession: async () => ({ cancelled: true }), reload: () => active.reload(),
      }
    });
    await active.prompt("/exercise-human-anchor");
    if (failure) throw failure;
    expect(errors).toEqual([]);
    const branch = manager.getBranch();
    const kept = branch.find(entry => entry.id === anchorId);
    expect(kept?.type).toBe("custom_message");
    expect(kept && anchorFromEntry(kept)?.summary).toBe("ANCHOR_FACT_913\nNext validate flags.");
    expect(branch.find(entry => entry.type === "branch_summary")?.summary).toContain("LATER_FACT_824");
  } finally { session?.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});

it("pivots to a compaction summary anchor posted without a label", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "summary-anchor-"));
  let session: AgentSession | undefined;
  try {
    const authPath = path.join(root, "auth.json");
    fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(root, "models.json"), modelsStorePath: path.join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
    const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1" };
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const manager = SessionManager.inMemory(root);
    manager.appendMessage({ role: "user", content: "Completed work before the anchor.", timestamp: 1 });
    let failure: unknown;
    const errors: unknown[] = [];
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        const navigation = registerNavigation(pi, { config: () => ({ ...DEFAULT_CONFIG, toolLoading: "off" }), onContextEdit: () => {} });
        pi.registerCommand("exercise-summary-anchor", {
          handler: async (_args, ctx) => {
            try {
              const entry = buildSummaryAnchor(manager, { summary: "Parser work done." })!;
              pi.sendMessage({ customType: entry.customType, content: entry.content, display: entry.display, details: entry.details }, { triggerTurn: false });
              pi.sendMessage({ customType: "later-fixture", content: "LATER_FACT_824", display: false }, { triggerTurn: false });
              const result = await navigation.panel(ctx).pivot(entry.details.anchor.name, "Keep LATER_FACT_824.");
              expect(result.ok).toBe(true);
            } catch (error) { failure = error; }
          }
        });
      }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime, settingsManager: settings, resourceLoader: loader, sessionManager: manager, thinkingLevel: "off" }));
    const active = session;
    await active.bindExtensions({
      onError: error => errors.push(error), commandContextActions: {
        waitForIdle: () => active.waitForIdle(),
        navigateTree: (target, options) => active.navigateTree(target, options),
        newSession: async () => ({ cancelled: true }), fork: async () => ({ cancelled: true }), switchSession: async () => ({ cancelled: true }), reload: () => active.reload(),
      }
    });
    await active.prompt("/exercise-summary-anchor");
    if (failure) throw failure;
    expect(errors).toEqual([]);
  } finally { session?.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});
